// What the signing job checks before it signs, without trusting any job before
// it. It compares the assembled index with the index on main and the
// submissions on main (both from its own checkout), and with the packed listings
// whose sha256 the pack job gave as its output:
//   - every version the index on main lists is still there exactly as it was
//     (only "urgent" may change) unless its submission dropped it
//   - every other version is a version the submissions on main list, with the
//     same repository and commit, and its entry is exactly what its packed
//     listing gives: the release address of this repository, the hashes, the
//     manifest summary
//   - "official" and the publisher follow the name; author keys are the submission's
//   - listed action versions stay as they were; a new one is the file on main
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { actionFiles, actionVersionEntry } from "./actions.mjs";
import { sha256File } from "./listing.mjs";
import { releaseTag, versionEntry } from "./market-index.mjs";
import { OFFICIAL_REPOSITORY, isOfficialName, ownerOf } from "./submission.mjs";

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const withoutUrgent = ({ urgent, ...rest }) => rest;
const same = (left, right) => stable(left) === stable(right);

/** The packed listings by "name@version", each checked against the sha256 the pack job gave ({ "<id>": "<sha256>" }). */
export function packedListings(packDir, hashes) {
  const listings = new Map();
  for (const [id, sha256] of Object.entries(hashes ?? {})) {
    const file = path.join(packDir, id, "listing.json");
    if (!/^b\d+$/.test(id) || !existsSync(file) || sha256File(file) !== sha256) throw new Error(`the packed listing of ${id} is not the one the pack job made.`);
    const listing = JSON.parse(readFileSync(file, "utf8"));
    listings.set(`${listing.name}@${listing.version}`, listing);
  }
  return listings;
}

/** Problems that keep `doc` from being signed; an empty list means it may be. */
export function indexProblems({ doc, previous, submissions, listings = new Map(), repo, root, tagPrefix = "v3" }) {
  const problems = [];
  const before = new Map((previous?.plugins ?? []).flatMap((plugin) => plugin.versions.map((entry) => [`${plugin.name}@${entry.version}`, entry])));
  const submitted = new Map(submissions.map((submission) => [submission.name, submission]));
  const kept = new Set();

  for (const plugin of doc.plugins ?? []) {
    const submission = submitted.get(plugin.name);
    const official = isOfficialName(plugin.name);
    if (!submission) {
      problems.push(`${plugin.name} has no submission on main.`);
      continue;
    }
    if (plugin.publisher?.official !== official) problems.push(`${plugin.name}: "official" does not follow its name.`);
    if (official && plugin.publisher?.github !== ownerOf(OFFICIAL_REPOSITORY)) problems.push(`${plugin.name}: an official plugin is published by ${ownerOf(OFFICIAL_REPOSITORY)}.`);
    if (!same(plugin.authorKeys ?? [], official ? [] : (submission.authorKeys ?? []))) problems.push(`${plugin.name}: the author keys are not the submission's.`);
    for (const entry of plugin.versions ?? []) {
      const key = `${plugin.name}@${entry.version}`;
      const line = (submission.versions ?? []).find((item) => item.version === entry.version);
      if (!line) {
        problems.push(`${key} is not in its submission on main.`);
        continue;
      }
      if (entry.repository !== line.repository || entry.commit !== line.commit) problems.push(`${key} is not from the submitted ${line.repository}@${line.commit}.`);
      if (official && entry.repository !== OFFICIAL_REPOSITORY) problems.push(`${key}: official versions come from ${OFFICIAL_REPOSITORY}.`);
      if (!same(entry.urgent ?? null, line.urgent ?? null)) problems.push(`${key}: "urgent" is not the submission's.`);
      const old = before.get(key);
      if (old) {
        kept.add(key);
        if (!same(withoutUrgent(entry), withoutUrgent(old))) problems.push(`${key} changed from what the index on main lists.`);
        continue;
      }
      const listing = listings.get(key);
      if (!listing) {
        problems.push(`${key} is new but was not packed in this run.`);
        continue;
      }
      const expected = versionEntry({ ...listing, reviewedAt: entry.reviewedAt }, { repo, tag: releaseTag(plugin.name, entry.version, tagPrefix), publishedAt: entry.publishedAt });
      if (!same(withoutUrgent(entry), withoutUrgent(expected))) problems.push(`${key} is not what its packed listing gives.`);
    }
  }
  for (const key of before.keys()) {
    if (kept.has(key)) continue;
    const at = key.lastIndexOf("@");
    const line = submitted.get(key.slice(0, at))?.versions?.find((item) => item.version === key.slice(at + 1));
    if (line) problems.push(`${key} is submitted and listed on main but missing from the new index.`);
  }

  const beforeActions = new Map((previous?.actions ?? []).flatMap((action) => action.versions.map((entry) => [`${action.id}@${entry.version}`, entry])));
  const files = new Map(actionFiles(root).files.map((item) => [item.id, item]));
  for (const action of doc.actions ?? []) {
    for (const entry of action.versions ?? []) {
      const key = `${action.id}@${entry.version}`;
      const old = beforeActions.get(key);
      if (old) {
        if (!same(entry, old)) problems.push(`action ${key} changed from what the index on main lists.`);
        continue;
      }
      const item = files.get(action.id);
      const commit = /\/([0-9a-f]{40})\//.exec(entry.url ?? "")?.[1];
      let expected = null;
      try {
        if (item && commit) expected = actionVersionEntry({ text: item.text, file: item.file, commit, publishedAt: entry.publishedAt, reviewedAt: entry.reviewedAt, risk: entry.risk, repo });
      } catch {
        expected = null;
      }
      if (!expected || !same(entry, expected)) problems.push(`action ${key} is new but is not the action file on main.`);
    }
  }
  return problems;
}
