// Actions: actions/<GitHub user>/<name>.fuyu-action.json, the no-code step files
// of the island (format: docs/architecture/plugins/actions.md in TixXin/fuyu).
// They need no build and no commit id: the file in this repository is the
// action. Each change is reviewed by the pinned @fuyu/plugin-market's
// reviewActionText against the newest listed version: green, yellow or red,
// and red is never listed. Once a version reaches main the index lists it at
// that commit's raw.githubusercontent.com address, so a listed version never
// changes; the 3-day cooldown counts from the time it reached main.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileAt, git } from "./git.mjs";
import { OFFICIAL_REPOSITORY, OFFICIAL_SCOPE, compareVersions, ownerOf } from "./submission.mjs";
import { loadMarket } from "./tools.mjs";

const market = await loadMarket();

export const ACTIONS_DIR = "actions";
export const ACTION_SUFFIX = market.ACTION_SUFFIX;
export const MARKET_REPO = "TixXin/fuyu-plugins";
const RAW = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([0-9a-f]{40})\/(.+)$/;

export const actionIdOfPath = (file) => market.actionIdOfPath(file);
export const isActionPath = (file) => file.startsWith(`${ACTIONS_DIR}/`);
export const githubOf = (file) => file.split("/")[1];
export const isOfficialAction = (id) => market.parseName(id)?.scope === OFFICIAL_SCOPE;
export const sha256Text = (text) => createHash("sha256").update(text, "utf8").digest("hex");
export const rawUrl = (repo, commit, file) => `https://raw.githubusercontent.com/${repo}/${commit}/${file}`;

/** The index's "publisher" of an action in `file`: the folder's GitHub user, or TixXin for @fuyu/*. */
export function publisherOf(file) {
  const id = actionIdOfPath(file);
  const official = isOfficialAction(id);
  return { github: official ? ownerOf(OFFICIAL_REPOSITORY) : githubOf(file), official };
}

/** Every file under actions/ of `root` that is in the right place, as { file, id, text }, sorted; and what is wrong with the rest. */
export function actionFiles(root) {
  const dir = path.join(root, ACTIONS_DIR);
  const files = [];
  const problems = [];
  if (!existsSync(dir)) return { files, problems };
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/");
    const id = actionIdOfPath(file);
    if (!id) problems.push(`${file}: actions go in ${ACTIONS_DIR}/<GitHub user>/<name>${ACTION_SUFFIX}.`);
    else files.push({ file, id, text: readFileSync(path.join(root, file), "utf8") });
  }
  files.sort((left, right) => left.file.localeCompare(right.file));
  return { files, problems: [...problems, ...sameIdProblems(files)] };
}

/** Two files whose folders differ only in case give the same id: every one after the first is a problem. */
export function sameIdProblems(files) {
  const seen = new Map();
  const problems = [];
  for (const item of files) {
    if (seen.has(item.id)) problems.push(`${item.file}: ${item.id} is already ${seen.get(item.id)}.`);
    else seen.set(item.id, item.file);
  }
  return problems;
}

/** The newest listed version of `id` in an index document, or null. */
export function latestListed(index, id) {
  const action = (index?.actions ?? []).find((item) => item.id === id);
  return [...(action?.versions ?? [])].sort((left, right) => compareVersions(right.version, left.version))[0] ?? null;
}

/** The text of a listed version, read from the commit its address pins and checked against its hash; null when it cannot be read. */
export function listedText(entry, root) {
  const match = RAW.exec(entry?.url ?? "");
  if (!match) return null;
  const text = fileAt(match[1], match[2], root);
  return text != null && sha256Text(text) === entry.sha256 ? text : null;
}

/** What the plan keeps of one review: enough for the report and the approval, nothing the island needs. */
export function reviewed({ file, id, text, previous, previousText }) {
  const review = market.reviewActionText(text, { previousText, expectedId: id });
  const summary = review.summary;
  return {
    id,
    file,
    official: isOfficialAction(id),
    version: review.doc?.version ?? null,
    previous: previous ? { version: previous.version, url: previous.url } : null,
    tier: review.tier,
    reasons: review.reasons,
    errors: review.check.errors,
    warnings: review.check.warnings,
    summary: summary
      ? {
          risk: summary.risk,
          input: summary.input,
          surfaces: summary.surfaces,
          domains: summary.domains,
          plugins: summary.plugins,
          ai: summary.ai,
          commands: summary.commands.map((command) => command.line),
          secrets: summary.secrets,
          sentences: summary.sentences,
        }
      : null,
    title: review.doc?.title ?? null,
  };
}

/**
 * The changed action files of a pull request, checked against who opened it:
 * anyone may change actions/<their own login>/, only maintainers change other
 * folders, actions/fuyu/ (the official @fuyu/* actions) or remove an action.
 * `index` is the base's index.v3.json. Returns { errors, notes, actions }.
 */
export function planActionChanges(root, { base, changes, author, maintainer, index }) {
  const errors = [];
  const notes = [];
  const actions = [];
  const login = String(author ?? "").toLowerCase();
  const { files, problems } = actionFiles(root);
  const changed = new Set(changes.filter((change) => isActionPath(change.file)).map((change) => change.file));
  errors.push(...problems.filter((problem) => changed.has(problem.slice(0, problem.indexOf(":")))));
  for (const { status, file } of changes.filter((change) => isActionPath(change.file))) {
    const id = actionIdOfPath(file);
    if (!id) continue;
    const own = [];
    if (!maintainer) {
      if (isOfficialAction(id)) own.push(`${file}: only maintainers may change official actions.`);
      else if (githubOf(file).toLowerCase() !== login) own.push(`${file}: @${author} may only change ${ACTIONS_DIR}/${author}/.`);
    }
    if (status === "D") {
      if (!maintainer) own.push(`${file}: only maintainers may remove an action (open an issue).`);
      else notes.push({ name: id, lines: ["The action is removed from the market; installed copies keep working (revoke them in revoked.v3.json if needed)."] });
      errors.push(...own);
      continue;
    }
    errors.push(...own);
    const current = files.find((item) => item.file === file);
    if (!current) continue;
    const previous = latestListed(index, id);
    const previousText = previous ? listedText(previous, root) : null;
    if (previous && previousText === null) {
      errors.push(`${file}: the listed version ${previous.version} could not be read from ${previous.url}.`);
      continue;
    }
    actions.push(reviewed({ file, id, text: current.text, previous, previousText }));
  }
  return { errors, notes, actions };
}

/** When the current content of `file` reached the first-parent history of `rev`: { commit, at }. */
export function arrivalOf(file, { rev = "HEAD", cwd } = {}) {
  const out = git(["log", "--first-parent", "-1", "--format=%H %cI", rev, "--", file], { cwd, allowFailure: true });
  const [commit, at] = (out ?? "").trim().split(" ");
  return commit ? { commit, at: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z") } : null;
}

/** One "versions" entry of the index's "actions", from the file's text and where it reached main. */
export function actionVersionEntry({ text, file, commit, publishedAt, reviewedAt = publishedAt, risk, repo = MARKET_REPO }) {
  const doc = JSON.parse(text);
  return {
    version: doc.version,
    url: rawUrl(repo, commit, file),
    sha256: sha256Text(text),
    size: Buffer.byteLength(text, "utf8"),
    engines: { fuyu: doc.engines.fuyu },
    risk,
    title: doc.title,
    description: doc.description,
    ...(doc.icon !== undefined ? { icon: doc.icon } : {}),
    ...(doc.keywords !== undefined ? { keywords: doc.keywords } : {}),
    ...(doc.platforms !== undefined ? { platforms: doc.platforms } : {}),
    publishedAt,
    reviewedAt,
  };
}

/**
 * The action versions on the branch that index.v3.json does not list yet,
 * reviewed again against the newest listed version; red ones stay out.
 * Returns { errors, notes, actions: [{ id, file, version, publisher, tier, entry }] }.
 */
export function pendingActions(root, { index, repo = MARKET_REPO }) {
  const errors = [];
  const notes = [];
  const actions = [];
  const { files, problems } = actionFiles(root);
  errors.push(...problems);
  const duplicates = new Set(problems.map((problem) => problem.slice(0, problem.indexOf(":"))));
  for (const { file, id, text } of files) {
    if (duplicates.has(file)) continue;
    let version;
    try {
      version = JSON.parse(text)?.version;
    } catch {
      errors.push(`${file}: not valid JSON.`);
      continue;
    }
    const listed = (index?.actions ?? []).find((item) => item.id === id)?.versions.find((entry) => entry.version === version);
    if (listed) {
      if (listed.sha256 !== sha256Text(text)) errors.push(`${file}: version ${version} is already listed with other content; publish a new version instead.`);
      continue;
    }
    const previous = latestListed(index, id);
    const previousText = previous ? listedText(previous, root) : null;
    if (previous && previousText === null) {
      errors.push(`${file}: the listed version ${previous.version} could not be read from ${previous.url}.`);
      continue;
    }
    const review = reviewed({ file, id, text, previous, previousText });
    if (review.tier === "red") {
      errors.push(`${file}: ${version ?? "this version"} is reviewed red: ${review.reasons.map((reason) => reason.en).join("; ")}.`);
      continue;
    }
    const arrival = arrivalOf(file, { cwd: root });
    if (!arrival) {
      errors.push(`${file}: the history does not show when it reached the branch.`);
      continue;
    }
    const entry = actionVersionEntry({ text, file, commit: arrival.commit, publishedAt: arrival.at, risk: review.summary.risk, repo });
    actions.push({ id, file, version, publisher: publisherOf(file), tier: review.tier, entry });
    notes.push({ name: id, lines: [`To list: ${version} (${arrival.commit}), reviewed ${review.tier}.`] });
  }
  return { errors, notes, actions };
}

/**
 * The index's "actions": every action whose file is still in `files`, with the
 * versions the previous index listed (unchanged) and the ones `released` adds
 * ([{ id, publisher, entry }]), newest first. An action whose file is gone is
 * no longer listed.
 */
export function assembleActions({ files = [], previous = null, released = [] }) {
  const before = new Map((previous?.actions ?? []).map((action) => [action.id, action]));
  const out = [];
  for (const { file, id } of [...files].sort((left, right) => left.id.localeCompare(right.id))) {
    if (out.some((action) => action.id === id)) continue;
    const old = before.get(id);
    const versions = new Map((old?.versions ?? []).map((entry) => [entry.version, entry]));
    for (const item of released) if (item.id === id && !versions.has(item.entry.version)) versions.set(item.entry.version, item.entry);
    if (versions.size === 0) continue;
    const list = [...versions.values()].sort((left, right) => compareVersions(right.version, left.version));
    const first = old?.firstPublishedAt ?? [...list].sort((left, right) => left.publishedAt.localeCompare(right.publishedAt))[0].publishedAt;
    out.push({ id, publisher: old?.publisher ?? publisherOf(file), firstPublishedAt: first, versions: list });
  }
  return out;
}

const list = (items) => (items.length > 0 ? items.map((item) => `\`${item}\``).join(", ") : "无 / none");
const TIER = { green: "🟢", yellow: "🟡", red: "🔴" };

/** The report section of one reviewed action. */
export function actionSection(action) {
  const lines = [`### ${TIER[action.tier] ?? ""} 动作 / Action \`${action.id}\` ${action.version ?? ""}`.replace(/\s+$/, ""), ""];
  lines.push(`- 文件 / File: \`${action.file}\``);
  lines.push(action.previous ? `- 对比 / Compared with: ${action.previous.version}` : "- 对比 / Compared with: 无，首次上架 / none, first listing");
  if (action.title) lines.push(`- 标题 / Title: ${action.title["zh-CN"]} / ${action.title.en}`);
  if (action.reasons.length > 0) {
    lines.push("- 档位理由 / Why this tier:");
    for (const reason of action.reasons) lines.push(`  - ${TIER[reason.tier]} ${reason["zh-CN"]} / ${reason.en}`);
  }
  for (const error of action.errors) lines.push(`  - ❌ \`${error.path || "(file)"}\` ${error.message}`);
  const summary = action.summary;
  if (summary) {
    lines.push(`- 风险 / Risk: \`${summary.risk}\``);
    lines.push("- 它会做什么 / What it does:");
    for (const sentence of summary.sentences) lines.push(`  - ${sentence["zh-CN"]} / ${sentence.en}`);
    lines.push(`- 连接 / Connects to: ${list(summary.domains)}`);
    lines.push(`- 调用插件 / Calls plugins: ${list(summary.plugins)}`);
    lines.push(`- AI: ${summary.ai ? "用 / yes" : "不用 / no"}`);
    lines.push(`- 入口 / Shows up in: ${list(summary.surfaces)}`);
    if (summary.commands.length > 0) lines.push(`- 运行 / Runs: ${list(summary.commands)}`);
    if (summary.secrets.length > 0) lines.push(`- 密钥 / Secrets: ${list(summary.secrets)}`);
  }
  for (const warning of action.warnings) lines.push(`- ⚠️ \`${warning.path}\` ${warning.message}`);
  return lines.join("\n");
}
