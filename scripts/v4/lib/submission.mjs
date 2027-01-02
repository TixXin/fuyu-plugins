import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const V4_DIR = "plugins/v4";
export const FILE_PATTERN = /^plugins\/v4\/[^/]+\/[^/]+\.json$/;
export const INDEX_FILE = "index.v4.json";
export const REVOKED_FILE = "revoked.v4.json";

const NAME = /^@([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9](?:[a-z0-9-]{0,62}))$/;
const REPOSITORY = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/;
const FOLDER = /^(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const PLUGIN_KEYS = new Set(["name", "path", "authorKeys", "versions"]);
const VERSION_KEYS = new Set(["version", "runtime", "repository", "commit", "authorSignature", "urgent"]);
const OFFICIAL_PLUGIN_KEYS = new Set(["name", "path", "versions"]);
const OFFICIAL_VERSION_KEYS = new Set(["version", "runtime", "repository", "commit", "urgent", "notes"]);
const MOST_KEYS = 5;

export const OFFICIAL_REPOSITORY = "https://github.com/TixXin/fuyu";

export const parseName = (name) => {
  const found = typeof name === "string" ? NAME.exec(name) : null;
  return found ? { scope: found[1], name: found[2] } : null;
};
export const isOfficial = (name) => parseName(name)?.scope === "fuyu";
export const ownerOf = (repository) => REPOSITORY.exec(repository ?? "")?.[1] ?? null;
export const fileFor = (name) => `${V4_DIR}/${parseName(name).scope}/${parseName(name).name}.json`;

export function compareVersions(left, right) {
  const parts = (text) => {
    const [core, ...pre] = text.split("-");
    return { core: core.split(".").map(Number), pre: pre.join("-") };
  };
  const a = parts(left);
  const b = parts(right);
  for (let at = 0; at < 3; at += 1) if (a.core[at] !== b.core[at]) return a.core[at] - b.core[at];
  if (a.pre === b.pre) return 0;
  if (!a.pre || !b.pre) return a.pre ? -1 : 1;
  return a.pre.localeCompare(b.pre, "en", { numeric: true });
}

export const latestOf = (lines) => [...lines].sort((left, right) => compareVersions(right.version, left.version))[0] ?? null;

function rawKey(entry) {
  const raw = Buffer.from(typeof entry?.publicKey === "string" ? entry.publicKey : "", "base64");
  if (raw.length !== 32 || createHash("sha256").update(raw).digest("hex").slice(0, 16) !== entry.keyId) return null;
  return raw;
}

export const commitText = (name, line) =>
  ["fuyu-plugin-commit/2", name, line.version, line.repository, line.commit, line.runtime].join("\n");

export function signerOf(name, line, keys) {
  const signature = line.authorSignature;
  const entry = (keys ?? []).find((key) => key?.keyId === signature?.keyId);
  const raw = entry && rawKey(entry);
  if (!raw || typeof signature.signature !== "string") return null;
  const key = createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" });
  return verify(null, Buffer.from(commitText(name, line)), key, Buffer.from(signature.signature, "base64")) ? entry.keyId : null;
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isWords = (value) => isObject(value) && ["zh-CN", "en"].every((locale) => typeof value[locale] === "string" && value[locale].trim() !== "");

function versionProblems(name, line, keys) {
  if (!isObject(line)) return ['every entry of "versions" must be an object.'];
  const label = `version ${line.version}`;
  const official = isOfficial(name);
  const errors = [];
  for (const field of Object.keys(line)) if (!(official ? OFFICIAL_VERSION_KEYS : VERSION_KEYS).has(field)) errors.push(`${label}: unknown field "${field}".`);
  if (!VERSION.test(line.version ?? "")) errors.push(`${label}: "version" must look like 1.2.0.`);
  if (line.runtime !== "rust" && line.runtime !== "node") errors.push(`${label}: "runtime" must be "rust" or "node".`);
  const owner = ownerOf(line.repository);
  if (official) {
    if (line.repository !== OFFICIAL_REPOSITORY) errors.push(`${label}: official plugins come from ${OFFICIAL_REPOSITORY}.`);
    if (!isWords(line.notes)) errors.push(`${label}: "notes" must be { "zh-CN", "en" }.`);
  } else if (!owner) errors.push(`${label}: "repository" must be https://github.com/<owner>/<repo>.`);
  else if (owner.toLowerCase() !== parseName(name).scope) errors.push(`${label}: ${name} must come from a repository of @${parseName(name).scope}, not @${owner}.`);
  if (!COMMIT.test(line.commit ?? "")) errors.push(`${label}: "commit" must be the full 40-digit commit id in lowercase.`);
  if (line.urgent !== undefined && !(isObject(line.urgent) && isWords(line.urgent.reason))) errors.push(`${label}: "urgent" must be { "reason": { "zh-CN", "en" } }.`);
  if (!official && errors.length === 0 && signerOf(name, line, keys) === null) {
    errors.push(`${label}: "authorSignature" does not sign this id, version, repository, commit and runtime with one of "authorKeys" ("fuyu plugin sign" makes it).`);
  }
  return errors;
}

export function submissionProblems(submission, file) {
  if (!isObject(submission)) return ["must be a JSON object."];
  const errors = [];
  const { name, path: folder, authorKeys, versions } = submission;
  const parsed = parseName(name);
  const official = isOfficial(name);
  for (const field of Object.keys(submission)) if (!(official ? OFFICIAL_PLUGIN_KEYS : PLUGIN_KEYS).has(field)) errors.push(`unknown field "${field}".`);
  if (!parsed) return [...errors, '"name" must be @<scope>/<name> in lowercase, the scope being the GitHub owner of the repository.'];
  if (official && !/^src\/fuyu\/plugins\/[a-z0-9-]+$/.test(folder ?? "")) errors.push('"path" of an official plugin must be src/fuyu/plugins/<name>.');
  if (file !== undefined && file !== fileFor(name)) errors.push(`the file must be ${fileFor(name)}.`);
  if (folder !== undefined && (typeof folder !== "string" || folder.length > 200 || !FOLDER.test(folder))) errors.push('"path" must be a folder inside the repository.');
  if (!official && (!Array.isArray(authorKeys) || authorKeys.length === 0 || authorKeys.length > MOST_KEYS || !authorKeys.every((key) => isObject(key) && rawKey(key)))) {
    errors.push(`"authorKeys" must list 1-${MOST_KEYS} keys as "fuyu plugin keygen" prints them.`);
  }
  if (!Array.isArray(versions) || versions.length === 0) return [...errors, '"versions" must list at least one version.'];
  for (const line of versions) errors.push(...versionProblems(name, line, Array.isArray(authorKeys) ? authorKeys : []));
  if (new Set(versions.map((line) => line?.version)).size !== versions.length) errors.push('"versions" lists a version twice.');
  return errors;
}

const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

export function compareSubmissions(before, after, { maintainer = false } = {}) {
  const errors = [];
  const notes = [];
  if (!after) {
    if (maintainer) notes.push("The submission is removed, so the plugin leaves the market; those who installed it keep it. Revoke it in revoked.v4.json if it is harmful.");
    else errors.push("only maintainers may remove a plugin (open an issue).");
    return { errors, notes, added: [] };
  }
  const old = new Map((before?.versions ?? []).map((line) => [line.version, line]));
  const added = [];
  for (const line of after.versions ?? []) {
    const listed = old.get(line.version);
    if (!listed) added.push(line);
    else if (["runtime", "repository", "commit", "authorSignature", "notes"].some((field) => !same(listed[field], line[field]))) {
      errors.push(`version ${line.version} is already submitted and cannot change; publish a new version.`);
    }
    if (!same(listed?.urgent, line.urgent) && (listed || line.urgent) && !maintainer) errors.push(`version ${line.version}: only maintainers may mark a version urgent.`);
    old.delete(line.version);
  }
  for (const version of old.keys()) {
    if (maintainer) notes.push(`Version ${version} is no longer submitted.`);
    else errors.push(`version ${version}: only maintainers may remove a version.`);
  }
  if (!before) {
    notes.push("First listing: read the whole source.");
    return { errors, notes, added };
  }
  const has = (keys, key) => (keys ?? []).some((other) => other.keyId === key.keyId);
  for (const key of (before.authorKeys ?? []).filter((key) => !has(after.authorKeys, key))) {
    if (maintainer) notes.push(`Author key ${key.keyId} is removed.`);
    else errors.push(`only maintainers may remove author key ${key.keyId}.`);
  }
  for (const key of (after.authorKeys ?? []).filter((key) => !has(before.authorKeys, key))) {
    notes.push(`⚠️ New author key ${key.keyId}: check the author's identity before approving.`);
  }
  const last = latestOf(before.versions ?? []);
  for (const line of added) {
    if (last && line.repository !== last.repository) notes.push(`⚠️ Version ${line.version} comes from ${line.repository}, not ${last.repository}.`);
  }
  return { errors, notes, added };
}

export function submissionFiles(root) {
  const dir = path.join(root, V4_DIR);
  if (!existsSync(dir)) return [];
  const files = [];
  for (const scope of readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const entry of readdirSync(path.join(dir, scope.name), { withFileTypes: true })) {
      const file = `${V4_DIR}/${scope.name}/${entry.name}`;
      if (entry.isFile() && FILE_PATTERN.test(file)) files.push({ file, text: readFileSync(path.join(root, file), "utf8") });
    }
  }
  return files.sort((left, right) => left.file.localeCompare(right.file));
}
