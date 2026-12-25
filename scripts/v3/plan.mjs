// Decides which plugin versions to build, and checks everything that needs no
// build: submission files, author signatures, who may change what, official
// commits, bundles, revoked.v3.json and the trust root. Actions
// (actions/<user>/<name>.fuyu-action.json) need no build: they are reviewed
// here and listed in the plan's "actions".
//
//   node scripts/v3/plan.mjs --mode pr --out <dir>       a pull request (BASE_SHA, PR_AUTHOR, AUTHOR_ASSOCIATION)
//   node scripts/v3/plan.mjs --mode publish --out <dir>  the branch as it is: versions not yet in index.v3.json
//
// Maintainers are the repository's owner and market/v3/maintainers.json as it is
// on main (see lib/maintainers.mjs); other collaborators are authors like anyone
// else. A pull request's checks run its own scripts, so publishing asks again,
// from GitHub's record of the pull requests (lib/confirm.mjs):
//   - a third-party version signed by a key that does not carry on from the
//     listed version's keys, or moved to another repository, is held back until
//     a maintainer let it in
//   - so is a first listing, unless the owner of its repository submitted it
//   - a listed maintainer counts only once the repository's owner let them in
// "urgent", removed versions, bundles, the curation and the tools pin are checked
// in the pull request alone, so they rest on the main ruleset asking for a
// maintainer's review.
//
// Writes <dir>/plan.json and, under Actions, the outputs "ids" (JSON list) and "count".
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { api } from "../lib/github.mjs";
import { pendingActions, planActionChanges } from "./lib/actions.mjs";
import { BUNDLES_DIR, BUNDLE_FILE_PATTERN, listedBundles } from "./lib/bundles.mjs";
import { CURATION_FILE, listedCuration } from "./lib/curation.mjs";
import { INDEX_FILE, REVOKED_FILE, TRUST_FILE, parseTrust, revokedChangeProblems, signatureFile, trustProblems } from "./lib/documents.mjs";
import { changedFiles, fileAt, firstAddedAt } from "./lib/git.mjs";
import { checkToolsPin } from "./check-tools.mjs";
import { confirmedMaintainers, maintainerConfirmed, ownerSubmitted } from "./lib/confirm.mjs";
import { MAINTAINERS_FILE, isMaintainer, maintainersNow, maintainersOf, parseMaintainers } from "./lib/maintainers.mjs";
import { onProtectedMain } from "./lib/official.mjs";
import { FILE_PATTERN, V3_DIR, compareSubmissions, isOfficialName, keyContinues, latestOf, ownerOf, previousOf, signerOf, submissionFiles, submissionProblems } from "./lib/submission.mjs";
import { ROOT, TOOLS_FILE, toolsPin } from "./lib/tools.mjs";

const MARKET_SETTINGS = "market/";

function readMaintainers(read, errors) {
  try {
    return read();
  } catch (error) {
    errors.push(error.message);
    return new Set();
  }
}

/** True when `user` owns the GitHub repository at `repository`, or is a public member of the organization that does. */
export async function ownsRepository(user, repository, request = api) {
  const owner = ownerOf(repository);
  if (!owner || !user) return false;
  if (owner.toLowerCase() === user.toLowerCase()) return true;
  const { status } = await request(`/orgs/${owner}/public_members/${user}`);
  return status === 204;
}

function parse(text, file, errors) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    errors.push(`${file}: not valid JSON.`);
    return undefined;
  }
}

const buildEntry = (submission, line, previous, extra = {}) => ({
  name: submission.name,
  version: line.version,
  repository: line.repository,
  commit: line.commit,
  path: submission.path ?? "",
  official: isOfficialName(submission.name),
  ...(line.authorSignature ? { authorSignature: line.authorSignature } : {}),
  ...(line.urgent ? { urgent: line.urgent } : {}),
  previous: previous ? { version: previous.version, repository: previous.repository, commit: previous.commit, path: previous.path ?? submission.path ?? "" } : null,
  ...extra,
});

async function checkOfficial(submission, lines, errors, file, request) {
  for (const line of lines) {
    const result = await onProtectedMain(line.commit, line.repository, { request });
    if (!result.ok) errors.push(`${file}: version ${line.version}: ${result.reason}`);
  }
}

/** A pull request: only the files it changes, checked against who opened it. */
export async function planPullRequest(root, { base, author, association, request = api, now = Date.now(), maintainers = null }) {
  const errors = [];
  const notes = [];
  const builds = [];
  const listedMaintainers = maintainers ?? readMaintainers(() => maintainersNow(base, root), errors);
  const maintainer = isMaintainer(author, { maintainers: listedMaintainers, association });
  const changes = changedFiles(base, root);

  for (const { file } of changes) {
    if (file.startsWith(`${V3_DIR}/`) && !FILE_PATTERN.test(file)) errors.push(`${file}: submissions go in ${V3_DIR}/<scope>/<name>.json.`);
  }
  for (const { status, file } of changes.filter((change) => FILE_PATTERN.test(change.file))) {
    const before = parse(fileAt(base, file, root), file, errors);
    const after = status === "D" ? null : parse(readFileSync(path.join(root, file), "utf8"), file, errors);
    if (before === undefined || after === undefined) continue;
    const own = [];
    if (after) own.push(...submissionProblems(after, file).map((problem) => `${file}: ${problem}`));
    const compared = compareSubmissions(before, after, { maintainer });
    own.push(...compared.errors.map((problem) => `${file}: ${problem}`));
    if (after && own.length === 0) {
      if (isOfficialName(after.name) || isOfficialName(before?.name)) {
        if (!maintainer) own.push(`${file}: only maintainers may submit official plugins or change them.`);
        else await checkOfficial(after, compared.added, own, file, request);
      } else if (!maintainer) {
        const repositories = new Set(compared.added.map((line) => line.repository));
        const last = latestOf(before?.versions ?? []);
        if (last) repositories.add(last.repository);
        for (const repository of repositories) {
          if (!(await ownsRepository(author, repository, request))) own.push(`${file}: @${author} must own ${repository} (be its owner, or a public member of its organization).`);
        }
      }
    }
    errors.push(...own);
    notes.push({ name: (after ?? before)?.name ?? file, lines: compared.notes });
    if (after && own.length === 0) {
      for (const line of compared.added) builds.push(buildEntry(after, line, previousOf(line.version, after.versions), {}));
    }
  }

  const bundleChanges = changes.filter(({ file }) => file.startsWith(`${BUNDLES_DIR}/`));
  if (bundleChanges.length > 0) {
    const listed = new Set((parse(fileAt(base, INDEX_FILE, root), INDEX_FILE, errors)?.plugins ?? []).map((plugin) => plugin.name));
    for (const { status, file } of bundleChanges) {
      if (!BUNDLE_FILE_PATTERN.test(file)) errors.push(`${file}: bundles go in ${BUNDLES_DIR}/<id>.json.`);
      else if (!maintainer) errors.push(`${file}: only maintainers may change bundles.`);
      else if (status === "D") notes.push({ name: file, lines: ["Removed: islands stop offering this bundle; what it installed stays."] });
      else {
        const checked = listedBundles([{ file, text: readFileSync(path.join(root, file), "utf8") }], listed);
        errors.push(...checked.problems);
        const [bundle] = checked.bundles;
        if (bundle) {
          notes.push({
            name: file,
            lines: [`Bundle of ${bundle.plugins.length} listed plugins: ${bundle.plugins.join(", ")}.`, ...(bundle.onboarding ? ["Recommended in the first-run guide."] : [])],
          });
        }
      }
    }
  }

  const curationChange = changes.find(({ file }) => file === CURATION_FILE);
  if (curationChange) {
    if (!maintainer) errors.push(`${CURATION_FILE}: only maintainers may change the curation.`);
    else if (curationChange.status === "D") notes.push({ name: CURATION_FILE, lines: ["Removed: no plugin is curated any more."] });
    else {
      const listed = new Set((parse(fileAt(base, INDEX_FILE, root), INDEX_FILE, errors)?.plugins ?? []).map((plugin) => plugin.name));
      const checked = listedCuration(readFileSync(path.join(root, CURATION_FILE), "utf8"), listed);
      errors.push(...checked.problems);
      const lines = [...checked.curation].map(([name, entry]) => `${name}: ${entry.tier}${entry.note ? ` (${entry.note.en})` : ""}.`);
      notes.push({ name: CURATION_FILE, lines: lines.length > 0 ? lines : ["No plugin is curated."] });
    }
  }

  for (const { status, file } of changes.filter((change) => change.file.startsWith(MARKET_SETTINGS) && change.file !== CURATION_FILE)) {
    if (!maintainer) {
      errors.push(`${file}: only maintainers may change the market's settings.`);
      continue;
    }
    if (status === "D") {
      errors.push(`${file}: the market's settings files are not removed.`);
    } else if (file === MAINTAINERS_FILE) {
      try {
        const next = parseMaintainers(fileAt("HEAD", MAINTAINERS_FILE, root));
        notes.push({ name: MAINTAINERS_FILE, lines: [`Maintainers: ${[...next].map((login) => `@${login}`).join(", ") || "only the repository's owner"}.`] });
      } catch (error) {
        errors.push(error.message);
      }
    } else if (file === TOOLS_FILE) {
      const checked = await checkToolsPin({ text: fileAt("HEAD", TOOLS_FILE, root), request });
      if (checked.ok) notes.push({ name: TOOLS_FILE, lines: [`The market tools move to ${checked.pin.commit}, on the protected main of ${checked.pin.repository}.`] });
      else errors.push(checked.reason);
    }
  }

  if (changes.some(({ file }) => file === TRUST_FILE)) {
    if (!maintainer) errors.push(`${TRUST_FILE}: only maintainers may change the trust root.`);
    const text = fileAt("HEAD", TRUST_FILE, root);
    let trust = null;
    try {
      trust = text == null ? null : JSON.parse(text);
    } catch {
      errors.push(`${TRUST_FILE} is not valid JSON.`);
    }
    if (trust) errors.push(...trustProblems(trust));
    notes.push({ name: TRUST_FILE, lines: ["The trust root changed. The island compiles in the same keys: change both together."] });
  }
  if (changes.some(({ file }) => file === REVOKED_FILE || file === signatureFile(REVOKED_FILE))) {
    const baseTrustText = fileAt(base, TRUST_FILE, root);
    let trust = { index: [], revocation: [] };
    try {
      if (baseTrustText != null) trust = parseTrust(baseTrustText);
    } catch (error) {
      errors.push(error.message);
    }
    const problems = revokedChangeProblems({
      before: fileAt(base, REVOKED_FILE, root),
      beforeSignature: fileAt(base, signatureFile(REVOKED_FILE), root),
      after: fileAt("HEAD", REVOKED_FILE, root),
      afterSignature: fileAt("HEAD", signatureFile(REVOKED_FILE), root),
      trust,
      now,
    });
    errors.push(...problems);
    if (problems.length === 0) notes.push({ name: REVOKED_FILE, lines: ["Signed by a revocation key; entries only grow."] });
  }
  let actions = [];
  if (changes.some(({ file }) => file.startsWith("actions/"))) {
    const index = parse(fileAt(base, INDEX_FILE, root), INDEX_FILE, errors);
    const planned = planActionChanges(root, { base, changes, author, maintainer, index });
    errors.push(...planned.errors);
    notes.push(...planned.notes);
    actions = planned.actions;
  }
  return { mode: "pr", errors, notes: notes.filter((note) => note.lines.length > 0), builds, actions };
}

/** The branch as it is: every submitted version that index.v3.json does not list yet. */
/**
 * Why `line` needs a maintainer before it is listed, or null: it is signed by a
 * key that does not carry on from the keys `plugin` (its index entry) was listed
 * with, or it comes from another repository than the newest listed version.
 */
export function authorChange(submission, line, plugin) {
  if (!plugin || isOfficialName(submission.name)) return null;
  const reasons = [];
  const signer = signerOf(submission.name, line, submission.authorKeys);
  if (!signer || !keyContinues(submission.name, signer, plugin.authorKeys ?? [], submission.authorKeys ?? [])) {
    reasons.push(`it is signed by key ${signer ?? "(none)"}, which no key of the listed versions vouches for`);
  }
  const last = latestOf(plugin.versions ?? []);
  if (last && last.repository !== line.repository) reasons.push(`it comes from ${line.repository}, not ${last.repository}`);
  return reasons.length > 0 ? reasons.join(" and ") : null;
}

export async function planPublish(root, { request = api, now = Date.now(), repo = process.env.GITHUB_REPOSITORY || undefined, maintainers = null } = {}) {
  const errors = [];
  const notes = [];
  const builds = [];
  let confirmers = maintainers;
  if (!confirmers) {
    const confirmed = await confirmedMaintainers({ root, listed: readMaintainers(() => maintainersOf(root), errors), repo, request });
    confirmers = confirmed.maintainers;
    errors.push(...confirmed.problems);
  }
  const indexPath = path.join(root, INDEX_FILE);
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : null;
  const listed = new Map((index?.plugins ?? []).map((plugin) => [plugin.name, plugin]));
  const nowText = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");

  for (const { file, text } of submissionFiles(root)) {
    const submission = parse(text, file, errors);
    if (!submission) continue;
    const problems = submissionProblems(submission, file);
    if (problems.length > 0) {
      errors.push(...problems.map((problem) => `${file}: ${problem}`));
      continue;
    }
    const plugin = listed.get(submission.name);
    const entries = new Map((plugin?.versions ?? []).map((entry) => [entry.version, entry]));
    const pending = [];
    for (const line of submission.versions) {
      const entry = entries.get(line.version);
      if (!entry) pending.push(line);
      else if (entry.commit !== line.commit || entry.repository !== line.repository) {
        errors.push(`${file}: version ${line.version} is listed from ${entry.repository}@${entry.commit}, but the submission says ${line.repository}@${line.commit}.`);
      }
    }
    if (pending.length === 0) continue;
    const own = [];
    if (isOfficialName(submission.name)) await checkOfficial(submission, pending, own, file, request);
    errors.push(...own);
    if (own.length > 0) continue;
    const listedVersions = [...entries.values()].map((entry) => ({ ...entry, path: submission.path ?? "" }));
    const confirmations = [];
    const planned = [];
    for (const line of pending) {
      const asked = { root, file, text: line.commit, repo, request };
      const last = latestOf(plugin?.versions ?? []);
      const ownsEntry = (login) => ownsRepository(login, (last ?? line).repository, request);
      let change = authorChange(submission, line, plugin);
      if (!plugin && !isOfficialName(submission.name)) {
        const submitted = await ownerSubmitted({ ...asked, owns: ownsEntry });
        if (!submitted.ok) change = `it is a first listing not shown to come from the owner of ${line.repository} (${submitted.reason.replace(/\.$/, "")})`;
      }
      if (change) {
        const confirmed = await maintainerConfirmed({ ...asked, maintainers: confirmers, ownsEntry });
        if (!confirmed.ok) {
          errors.push(`${file}: version ${line.version} is held back: ${change}, and ${confirmed.reason} A maintainer must approve the last commit of the pull request that brings it, or bring it in a pull request of its own.`);
          continue;
        }
        confirmations.push(`${line.version}: ${change}; let through by ${confirmed.by}.`);
      }
      const reviewedAt = firstAddedAt(line.commit, file, { cwd: root }) ?? nowText;
      builds.push(buildEntry(submission, line, previousOf(line.version, listedVersions), { reviewedAt }));
      planned.push(line);
    }
    notes.push({ name: submission.name, lines: [...planned.map((line) => `To list: ${line.version} (${line.commit}).`), ...confirmations] });
  }
  const actions = pendingActions(root, { index, repo });
  errors.push(...actions.errors);
  notes.push(...actions.notes);
  return { mode: "publish", errors, notes, builds, actions: actions.actions };
}

export function writePlan(plan, out) {
  const withIds = { ...plan, tools: toolsPin().commit, builds: plan.builds.map((build, index) => ({ id: `b${index}`, ...build })) };
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "plan.json"), `${JSON.stringify(withIds, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `ids=${JSON.stringify(withIds.builds.map((build) => build.id))}\ncount=${withIds.builds.length}\n`);
  }
  return withIds;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { mode: { type: "string" }, out: { type: "string" } } });
  if (!["pr", "publish"].includes(values.mode) || !values.out) {
    console.error("Usage: node scripts/v3/plan.mjs --mode pr|publish --out <dir>");
    process.exit(2);
  }
  const plan =
    values.mode === "pr"
      ? await planPullRequest(ROOT, { base: process.env.BASE_SHA, author: process.env.PR_AUTHOR ?? "", association: process.env.AUTHOR_ASSOCIATION ?? "NONE" })
      : await planPublish(ROOT);
  const written = writePlan(plan, path.resolve(values.out));
  for (const error of written.errors) console.error(`error: ${error}`);
  for (const build of written.builds) console.log(`build ${build.id}: ${build.name} ${build.version} (${build.commit})${build.previous ? `, compared with ${build.previous.version}` : ""}`);
  if (written.builds.length === 0) console.log("Nothing to build.");
  for (const action of written.actions ?? []) console.log(`action ${action.id} ${action.version}: ${action.tier}`);
}
