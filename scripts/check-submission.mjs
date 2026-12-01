// Checks a pull request (runs without secrets, on `pull_request`):
// - authors who are not maintainers may only add or change plugins/<id>.json and
//   themes/<id>.json (a theme only under their own login, scripts/lib/themes.mjs);
// - each changed submission is well formed, its id is free and not easy to
//   confuse with another, and the author owns the repository it points to;
// - its newest package is found, downloaded and validated like the index build
//   does, and what it asks for is listed for the reviewer;
// - revoked.json keeps its format.
//
// Environment: BASE_SHA, PR_AUTHOR, AUTHOR_ASSOCIATION (from the workflow),
// GITHUB_TOKEN (optional, for the API rate limit), GITHUB_STEP_SUMMARY.
import { checkSource } from "./lib/source.mjs";
import { loadThemes, THEME_FILE } from "./lib/themes.mjs";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { api } from "./lib/github.mjs";
import { fetchAndInspect, indexEntry, locatePackage, readAuthorSignature } from "./lib/packages.mjs";
import { PLUGINS_DIR, idKey, loadSubmissions, ownerOf, submissionErrors } from "./lib/submissions.mjs";
import { checkPublisher } from "./lib/publishers.mjs";
import { keyChangeNotes } from "./lib/signing.mjs";
import { revokedErrors } from "./sign.mjs";

const MAINTAINERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SUBMISSION_FILE = /^plugins\/[^/]+\.json$/;
/** v3 submissions (plugins/v3/<scope>/<name>.json) and actions (actions/<user>/<name>.fuyu-action.json) are checked by scripts/v3/plan.mjs. */
const V3_SUBMISSION = /^(plugins\/v3|actions)\//;

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

/** [{ status, file }] changed between the base and HEAD. */
function changedFiles(base) {
  return git(["diff", "--name-status", "--no-renames", `${base}...HEAD`])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, file] = line.split("\t");
      return { status, file };
    });
}

/** True when `user` is the owner of `repo`, or a public member of the organization that owns it. */
export async function ownsRepo(user, repo) {
  const owner = ownerOf(repo);
  if (owner.toLowerCase() === user.toLowerCase()) return true;
  const { status } = await api(`/orgs/${owner}/public_members/${user}`);
  return status === 204;
}

function describe(entry, warnings) {
  const lines = [
    `#### ${entry.id} ${entry.version}`,
    `- Publisher: ${entry.publisher} · repository: https://github.com/${entry.repo}`,
    `- Runtime: ${entry.runtime}${entry.webview ? " · **has pages with its own HTML (webview)**" : ""}`,
    `- Permissions: ${entry.permissions.length > 0 ? entry.permissions.map((name) => `\`${name}\``).join(", ") : "none"}`,
    `- Package: ${entry.download.url} (${entry.download.size} bytes, sha256 \`${entry.download.sha256}\`)`,
  ];
  for (const warning of warnings) lines.push(`- ⚠️ ${warning}`);
  lines.push("", "Before merging, read the plugin's source at that release.");
  return lines;
}

export async function checkPullRequest(root, { base, author, association }) {
  const errors = [];
  const notes = [];
  const maintainer = MAINTAINERS.has(association);
  const changes = changedFiles(base);

  for (const { status, file } of changes) {
    if (maintainer || V3_SUBMISSION.test(file)) continue;
    if (THEME_FILE.test(file)) {
      if (status === "D") errors.push(`${file}: ask a maintainer to remove a theme (open an issue).`);
      continue;
    }
    if (!SUBMISSION_FILE.test(file)) errors.push(`${file}: only maintainers may change files outside plugins/ and themes/.`);
    else if (status === "D") errors.push(`${file}: ask a maintainer to remove a plugin (open an issue).`);
  }

  // Themes: every one must check out; one changed by someone else must be under their login.
  const { themes, errors: themeProblems } = loadThemes(root);
  errors.push(...themeProblems);
  for (const { status, file } of changes) {
    if (status === "D" || !THEME_FILE.test(file)) continue;
    const theme = themes.find((item) => `themes/${item.id}.json` === file);
    const before = spawnSync("git", ["show", `${base}:${file}`], { encoding: "utf8" });
    let oldAuthor = null;
    try { oldAuthor = before.status === 0 ? JSON.parse(before.stdout).author : null; } catch { oldAuthor = null; }
    const login = String(author).toLowerCase();
    if (theme && !maintainer && theme.author.toLowerCase() !== login) {
      errors.push(`${file}: author must be your GitHub login (@${author}).`);
    }
    if (!maintainer && typeof oldAuthor === "string" && oldAuthor.toLowerCase() !== login) {
      errors.push(`${file}: only @${oldAuthor} may change this theme.`);
    }
    if (theme) notes.push(`### Theme ${theme.id}`, `- ${theme.name["zh-CN"]} / ${theme.name.en}, by @${theme.author}`, "");
  }

  if (changes.some(({ file }) => file === "revoked.json")) {
    const list = JSON.parse(readFileSync(path.join(root, "revoked.json"), "utf8"));
    for (const error of revokedErrors(list)) errors.push(error);
  }

  const all = loadSubmissions(root);
  const changed = changes.filter(({ status, file }) => status !== "D" && SUBMISSION_FILE.test(file)).map(({ file }) => path.basename(file));
  for (const fileName of changed) {
    const { submission } = all.find((item) => item.fileName === fileName) ?? {};
    const shape = submissionErrors(submission, fileName);
    if (shape.length > 0) {
      for (const error of shape) errors.push(`plugins/${fileName}: ${error}`);
      continue;
    }
    const twin = all.find((item) => item.fileName !== fileName && idKey(item.submission.id ?? "") === idKey(submission.id));
    if (twin) errors.push(`plugins/${fileName}: the id is too close to ${twin.submission.id}.`);

    const before = spawnSync("git", ["show", `${base}:${PLUGINS_DIR}/${fileName}`], { encoding: "utf8" });
    const old = before.status === 0 ? JSON.parse(before.stdout) : null;
    notes.push(...keyChangeNotes(submission.id, old?.signingKeys, submission.signingKeys));
    // "domain" must prove itself now, so a typo does not wait for the hourly build.
    const publisher = await checkPublisher(submission.publisher, submission.domain);
    if (publisher.state === "verified") notes.push(`- Verified publisher (${publisher.verified.domain ?? "GitHub organization with a verified domain"}).`);
    else if (submission.domain && publisher.state !== "official") errors.push(`plugins/${fileName}: ${publisher.reason}`);

    if (!maintainer) {
      if (!(await ownsRepo(author, submission.repo))) {
        errors.push(`plugins/${fileName}: @${author} must own ${submission.repo} (be its owner, or a public member of its organization).`);
      }
      if (old && old.repo !== submission.repo && !(await ownsRepo(author, old.repo))) {
        errors.push(`plugins/${fileName}: only the owner of ${old.repo} may move the plugin to another repository.`);
      }
    }

    try {
      const location = await locatePackage(submission);
      if (!location) {
        errors.push(`${submission.id}: no release of ${submission.repo} has a tag like ${submission.tagPrefix ?? ""}v1.2.3 with the asset ${submission.id}-<version>.zip.`);
        continue;
      }
      const result = await fetchAndInspect(submission, location);
      for (const error of result.errors) errors.push(`${submission.id}: ${error}`);
      // signingKeys: the newest release must be signed with one of them, which shows the submitter holds the key.
      if (result.errors.length === 0 && submission.signingKeys) {
        const entry = indexEntry(result.manifest, submission, location.url, result.zip);
        const signed = await readAuthorSignature(submission, location, entry.download.sha256, entry.id, entry.version);
        if (signed.error) errors.push(`${submission.id}: the newest release ${signed.error}.`);
        else notes.push(`- Signed by the author with key ${signed.fields.authorSignature.keyId}.`);
      }
      if (result.errors.length === 0) {
        const source = await checkSource(submission, location, result.zip);
        if (source.match) notes.push(`- The release is what \`fuyu-plugin pack\` makes from the source at ${location.tag}.`);
        else if (source.skipped) notes.push(`- Not compared with the source: ${source.skipped}.`);
        else errors.push(`${submission.id}: the newest release ${source.reason}. Build the release asset with \`fuyu-plugin pack\` from the committed files at that tag.`);
      }
      if (result.errors.length === 0) notes.push(...describe(indexEntry(result.manifest, submission, location.url, result.zip), result.warnings), "");
    } catch (error) {
      errors.push(`${submission.id}: ${error.message}`);
    }
  }
  return { errors, notes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const base = process.env.BASE_SHA;
  if (!base || !existsSync(path.join(root, ".git"))) {
    console.error("Run in a git checkout with BASE_SHA set to the pull request's base commit.");
    process.exit(1);
  }
  const { errors, notes } = await checkPullRequest(root, {
    base,
    author: process.env.PR_AUTHOR ?? "",
    association: process.env.AUTHOR_ASSOCIATION ?? "NONE",
  });
  const summary = [
    errors.length > 0 ? "### ❌ The submission needs changes" : "### ✅ Checks passed",
    ...errors.map((error) => `- ${error}`),
    "",
    ...notes,
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (errors.length > 0) process.exitCode = 1;
}
