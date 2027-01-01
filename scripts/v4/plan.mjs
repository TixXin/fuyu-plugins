import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { api } from "../lib/github.mjs";
import { confirmedMaintainers, maintainerConfirmed, ownerSubmitted } from "../v3/lib/confirm.mjs";
import { changedFiles, fileAt } from "../v3/lib/git.mjs";
import { isMaintainer, maintainersNow, maintainersOf } from "../v3/lib/maintainers.mjs";
import { onProtectedMain } from "../v3/lib/official.mjs";
import { FILE_PATTERN, INDEX_FILE, REVOKED_FILE, V4_DIR, compareSubmissions, isOfficial, latestOf, ownerOf, signerOf, submissionFiles, submissionProblems } from "./lib/submission.mjs";
import { ROOT, TOOLS_FILE, checkToolsPin, toolsPin } from "./lib/tools.mjs";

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

const buildEntry = (submission, line, previous) => ({
  name: submission.name,
  version: line.version,
  runtime: line.runtime,
  repository: line.repository,
  commit: line.commit,
  path: submission.path ?? "",
  ...(isOfficial(submission.name) ? { official: true, notes: line.notes } : { authorKeys: submission.authorKeys, authorSignature: line.authorSignature }),
  ...(line.urgent ? { urgent: line.urgent } : {}),
  previous: previous ? { version: previous.version, repository: previous.repository, commit: previous.commit, path: submission.path ?? "" } : null,
});

async function unvouched(line, request) {
  const onMain = await onProtectedMain(line.commit, line.repository, { request });
  return onMain.ok ? [] : [`version ${line.version}: ${onMain.reason}`];
}

const before = (version, lines) => latestOf(lines.filter((line) => line.version !== version));

export async function planPullRequest(root, { base, author, association, request = api, maintainers = null }) {
  const errors = [];
  const notes = [];
  const builds = [];
  const maintainer = isMaintainer(author, { maintainers: maintainers ?? maintainersNow(base, root), association });
  const changes = changedFiles(base, root);
  for (const { file } of changes) {
    if (file.startsWith(`${V4_DIR}/`) && file !== `${V4_DIR}/README.md` && !FILE_PATTERN.test(file)) errors.push(`${file}: submissions go in ${V4_DIR}/<scope>/<name>.json.`);
    if ((file.startsWith("market/v4/") || file.startsWith("scripts/v4/")) && !maintainer) errors.push(`${file}: only maintainers may change the market.`);
  }
  if (changes.some(({ file }) => file === TOOLS_FILE)) {
    const checked = await checkToolsPin({ root, text: fileAt("HEAD", TOOLS_FILE, root), request });
    if (!checked.ok) errors.push(checked.reason);
  }
  for (const { status, file } of changes.filter((change) => FILE_PATTERN.test(change.file))) {
    const old = parse(fileAt(base, file, root), file, errors);
    const now = status === "D" ? null : parse(readFileSync(path.join(root, file), "utf8"), file, errors);
    if (old === undefined || now === undefined) continue;
    const own = now ? submissionProblems(now, file) : [];
    if (own.length === 0) {
      const compared = compareSubmissions(old, now, { maintainer });
      own.push(...compared.errors);
      notes.push({ name: (now ?? old)?.name ?? file, lines: compared.notes });
      const official = isOfficial((now ?? old)?.name);
      if (official && !maintainer) own.push("only maintainers may submit official plugins.");
      else if (now && official) {
        for (const line of compared.added) own.push(...(await unvouched(line, request)));
      } else if (now && !maintainer) {
        for (const repository of new Set(compared.added.map((line) => line.repository))) {
          if (!(await ownsRepository(author, repository, request))) own.push(`@${author} must own ${repository}.`);
        }
      }
      if (now && own.length === 0) for (const line of compared.added) builds.push(buildEntry(now, line, before(line.version, now.versions)));
    }
    errors.push(...own.map((problem) => `${file}: ${problem}`));
  }
  return { mode: "pr", errors, notes: notes.filter((note) => note.lines.length > 0), builds };
}

export async function planPublish(root, { request = api, repo = process.env.GITHUB_REPOSITORY, maintainers = null } = {}) {
  const errors = [];
  const notes = [];
  const builds = [];
  const indexPath = path.join(root, INDEX_FILE);
  if (!existsSync(indexPath) && !existsSync(path.join(root, REVOKED_FILE))) {
    notes.push({ name: INDEX_FILE, lines: [`The v4 market is not online yet: it starts once a maintainer adds a signed ${REVOKED_FILE}.`] });
    return { mode: "publish", online: false, errors, notes, builds };
  }
  let confirmers = maintainers;
  if (!confirmers) {
    const confirmed = await confirmedMaintainers({ root, listed: maintainersOf(root), repo, request });
    confirmers = confirmed.maintainers;
    errors.push(...confirmed.problems);
  }
  const plugins = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")).plugins : [];
  const listed = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  for (const { file, text } of submissionFiles(root)) {
    const submission = parse(text, file, errors);
    if (!submission) continue;
    const problems = submissionProblems(submission, file);
    if (problems.length > 0) {
      errors.push(...problems.map((problem) => `${file}: ${problem}`));
      continue;
    }
    const plugin = listed.get(submission.name);
    const known = new Map((plugin?.versions ?? []).map((entry) => [entry.version, entry]));
    for (const line of submission.versions) {
      const entry = known.get(line.version);
      if (entry) {
        if (entry.commit !== line.commit || entry.repository !== line.repository) errors.push(`${file}: version ${line.version} is listed from ${entry.repository}@${entry.commit}.`);
        continue;
      }
      if (isOfficial(submission.name)) {
        const problems = await unvouched(line, request);
        if (problems.length > 0) errors.push(...problems.map((problem) => `${file}: ${problem}`));
        else builds.push(buildEntry(submission, line, before(line.version, submission.versions)));
        continue;
      }
      const last = latestOf(plugin?.versions ?? []);
      const ownsEntry = (login) => ownsRepository(login, (last ?? line).repository, request);
      const asked = { root, file, text: line.commit, repo, request };
      const reasons = [];
      if (!plugin) {
        const submitted = await ownerSubmitted({ ...asked, owns: ownsEntry });
        if (!submitted.ok) reasons.push(`it is a first listing not shown to come from the owner of ${line.repository}`);
      } else {
        const signer = signerOf(submission.name, line, submission.authorKeys);
        if (!(plugin.authorKeys ?? []).some((key) => key.keyId === signer)) reasons.push(`it is signed by a new key ${signer}`);
        if (last && last.repository !== line.repository) reasons.push(`it comes from ${line.repository}, not ${last.repository}`);
      }
      if (reasons.length > 0) {
        const confirmed = await maintainerConfirmed({ ...asked, maintainers: confirmers, ownsEntry });
        if (!confirmed.ok) {
          errors.push(`${file}: version ${line.version} is held back: ${reasons.join(" and ")}, and ${confirmed.reason}`);
          continue;
        }
        notes.push({ name: submission.name, lines: [`${line.version}: ${reasons.join(" and ")}; let through by ${confirmed.by}.`] });
      }
      builds.push(buildEntry(submission, line, before(line.version, submission.versions)));
    }
  }
  return { mode: "publish", online: true, errors, notes, builds };
}

export function writePlan(plan, out) {
  const withIds = { ...plan, builds: plan.builds.map((build, index) => ({ id: `b${index}`, ...build })) };
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "plan.json"), `${JSON.stringify(withIds, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    const lines = [`ids=${JSON.stringify(withIds.builds.map((build) => build.id))}`, `count=${withIds.builds.length}`, `online=${withIds.online !== false}`];
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  return withIds;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { mode: { type: "string" }, out: { type: "string" } } });
  if (!["pr", "publish"].includes(values.mode) || !values.out) {
    console.error("Usage: node scripts/v4/plan.mjs --mode pr|publish --out <dir>");
    process.exit(2);
  }
  const plan =
    values.mode === "pr"
      ? await planPullRequest(ROOT, { base: process.env.BASE_SHA, author: process.env.PR_AUTHOR ?? "", association: process.env.AUTHOR_ASSOCIATION ?? "NONE" })
      : await planPublish(ROOT);
  if (plan.builds.length > 0) toolsPin();
  const written = writePlan(plan, path.resolve(values.out));
  for (const error of written.errors) console.error(`error: ${error}`);
  for (const note of written.notes) console.log(`${note.name}: ${note.lines.join(" ")}`);
  for (const build of written.builds) console.log(`build ${build.id}: ${build.name} ${build.version} (${build.commit})`);
  if (written.builds.length === 0) console.log("Nothing to build.");
}
