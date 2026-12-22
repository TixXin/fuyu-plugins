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
//   - the publisher follows the name and the newest version's repository; author
//     keys are the submission's
//   - a new version is published when the index is made ("generatedAt", which is
//     not ahead of this job's clock nor before the index on main), so nobody can
//     shorten the cooldown, and reviewed when it reached main
//   - listed action versions stay as they were; a new one is the file on main,
//     reviewed again here, published when it reached main
//   - curation, bundles and "revokedSerial" are what the files on main give
// The times come from the history, so the checkout must hold all of it. Install
// counts ("stats") are not checked: they come from GitHub and decide nothing.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { actionFiles, actionVersionEntry, arrivalOf, publisherOf, reviewed } from "./actions.mjs";
import { bundleFiles, listedBundles } from "./bundles.mjs";
import { curationText, listedCuration } from "./curation.mjs";
import { REVOKED_FILE, currentRevoked, readTrust } from "./documents.mjs";
import { firstAddedAt, git } from "./git.mjs";
import { sha256File } from "./listing.mjs";
import { releaseTag, versionEntry } from "./market-index.mjs";
import { OFFICIAL_REPOSITORY, fileFor, isOfficialName, latestOf, ownerOf } from "./submission.mjs";

const CLOCK_SKEW_MS = 5 * 60 * 1000;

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

/** What is wrong with when `doc` says it was made. */
function timeProblems(doc, previous, now) {
  const made = Date.parse(doc.generatedAt);
  if (Number.isNaN(made)) return ['"generatedAt" is not a time.'];
  if (made > now + CLOCK_SKEW_MS) return ['"generatedAt" is ahead of the clock.'];
  if (previous?.generatedAt && made < Date.parse(previous.generatedAt)) return ['"generatedAt" is before the index on main.'];
  return [];
}

/** The serial of the revoked.v3.json of `root`, or null when there is none. */
const revokedSerialOf = (root) => (existsSync(path.join(root, REVOKED_FILE)) ? currentRevoked(root, readTrust(root)).serial : null);

/** Problems that keep `doc` from being signed; an empty list means it may be. Throws when `root` is a shallow checkout. */
export function indexProblems({ doc, previous, submissions, listings = new Map(), repo, root, tagPrefix = "v3", now = Date.now() }) {
  if (git(["rev-parse", "--is-shallow-repository"], { cwd: root, allowFailure: true })?.trim() === "true") {
    throw new Error("the checkout is shallow: its history does not show when a version reached main.");
  }
  const problems = timeProblems(doc, previous, now);
  const { curation } = listedCuration(curationText(root), new Set(submissions.map((submission) => submission.name)));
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
    const publisher = { github: ownerOf(official ? OFFICIAL_REPOSITORY : latestOf(plugin.versions ?? [])?.repository), official };
    if (!same(plugin.publisher ?? null, publisher)) problems.push(`${plugin.name}: the publisher is not the owner of its newest version's repository.`);
    if (!same(plugin.curation ?? null, curation.get(plugin.name) ?? null)) problems.push(`${plugin.name}: the curation is not the one on main.`);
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
      if (entry.publishedAt !== doc.generatedAt) problems.push(`${key} is new but "publishedAt" is not when the index was made.`);
      const reviewedAt = firstAddedAt(line.commit, fileFor(plugin.name), { cwd: root }) ?? entry.reviewedAt;
      const expected = versionEntry({ ...listing, reviewedAt }, { repo, tag: releaseTag(plugin.name, entry.version, tagPrefix), publishedAt: entry.publishedAt });
      if (!same(withoutUrgent(entry), withoutUrgent(expected))) problems.push(`${key} is not what its packed listing gives.`);
    }
  }
  for (const key of before.keys()) {
    if (kept.has(key)) continue;
    const at = key.lastIndexOf("@");
    const line = submitted.get(key.slice(0, at))?.versions?.find((item) => item.version === key.slice(at + 1));
    if (line) problems.push(`${key} is submitted and listed on main but missing from the new index.`);
  }

  const { bundles } = listedBundles(bundleFiles(root), new Set((doc.plugins ?? []).map((plugin) => plugin.name)));
  if (!same(doc.bundles ?? [], bundles)) problems.push("the bundles are not the ones on main.");
  if ((doc.revokedSerial ?? null) !== revokedSerialOf(root)) problems.push(`"revokedSerial" is not the serial of ${REVOKED_FILE} on main.`);

  const listedActions = new Map((previous?.actions ?? []).map((action) => [action.id, action]));
  const beforeActions = new Map((previous?.actions ?? []).flatMap((action) => action.versions.map((entry) => [`${action.id}@${entry.version}`, entry])));
  const files = new Map(actionFiles(root).files.map((item) => [item.id, item]));
  for (const action of doc.actions ?? []) {
    const listed = listedActions.get(action.id);
    const file = files.get(action.id)?.file;
    const publisher = listed?.publisher ?? (file ? publisherOf(file) : null);
    const first = listed?.firstPublishedAt ?? (action.versions ?? []).map((entry) => entry.publishedAt).sort()[0];
    if (!same(action.publisher ?? null, publisher) || action.firstPublishedAt !== first) {
      problems.push(`action ${action.id}: the publisher or first publish time is not what its folder and versions give.`);
    }
    for (const entry of action.versions ?? []) {
      const key = `${action.id}@${entry.version}`;
      const old = beforeActions.get(key);
      if (old) {
        if (!same(entry, old)) problems.push(`action ${key} changed from what the index on main lists.`);
        continue;
      }
      const item = files.get(action.id);
      let expected = null;
      try {
        const arrival = item && arrivalOf(item.file, { cwd: root });
        if (arrival) {
          const { risk } = reviewed({ file: item.file, id: item.id, text: item.text, previous: null, previousText: null }).summary;
          expected = actionVersionEntry({ text: item.text, file: item.file, commit: arrival.commit, publishedAt: arrival.at, risk, repo });
        }
      } catch {
        expected = null;
      }
      if (!expected || !same(entry, expected)) problems.push(`action ${key} is new but is not the action file on main.`);
    }
  }
  return problems;
}
