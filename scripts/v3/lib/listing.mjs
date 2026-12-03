// What the market keeps about one built version: the parts of the built manifest
// the island shows before installing, and the files that go to the release.
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export const PLATFORMS = ["windows", "macos"];
export const MAX_SCREENSHOTS = 6;
export const MAX_KEYWORDS = 32;
export const MAX_DOCS = 16;
export const MAX_TRY_BYTES = 4 * 1024 * 1024;
/** The try package's files as fuyu-plugin's tryPackage() writes them, and the release file name each gets. */
export const TRY_FILES = Object.freeze({ page: ["index.html", "try-page.html"], script: ["try.js", "try.js"], style: ["try.css", "try.css"] });

const DOC_NAME = /^(?:README|CHANGELOG)(?:\.[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)?\.md$/i;

export const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The search keywords of a built package.json: its top-level "keywords", trimmed, without blanks or repeats. */
export function keywordsOf(built) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(built?.keywords) ? built.keywords : []) {
    const word = typeof item === "string" ? item.trim() : "";
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length === MAX_KEYWORDS) break;
  }
  return out;
}

/**
 * SHA-256 of the README and CHANGELOG files at the top of the built package, by
 * file name. The island fetches these files from the source repository at the
 * listed commit (possibly through a mirror) and shows them only when the bytes
 * match, so the hash is of the file exactly as packaged.
 */
export function docHashes(builtDir) {
  const names = readdirSync(builtDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DOC_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const seen = new Set();
  const docs = {};
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key) || seen.size === MAX_DOCS) continue;
    seen.add(key);
    docs[name] = sha256File(path.join(builtDir, name));
  }
  return docs;
}

/** The index's "manifest" summary from a built package.json. */
export function manifestSummary(built, appKey = "fuyu") {
  const app = built[appKey] ?? {};
  const summary = {
    displayName: app.displayName,
    description: app.description,
    license: built.license,
    nodeApis: app.nodeApis ?? [],
    network: app.network ?? [],
    inject: { required: app.inject?.required ?? [], optional: app.inject?.optional ?? [] },
    provides: app.provides ?? [],
    replaces: app.replaces ?? [],
    slots: app.slots ?? [],
    commands: (app.commands ?? []).map(({ id, title, keybinding }) => ({ id, ...(title ? { title } : {}), ...(keybinding ? { keybinding } : {}) })),
  };
  if (app.categories) summary.categories = app.categories;
  const keywords = keywordsOf(built);
  if (keywords.length > 0) summary.keywords = keywords;
  if (typeof app.preview === "boolean") summary.preview = app.preview;
  if (app.requires) summary.requires = app.requires;
  return summary;
}

/** The base of the release file names: "@someone/weather" 1.2.0 → "someone-weather-1.2.0". */
export const fileBase = (name, version) => `${name.replace(/^@/, "").replace(/\//g, "-")}-${version}`;

/**
 * Copies the icon and screenshots out of the build output into `out`, named after
 * the version, and returns { icon: { file, sha256 }, screenshots: [{ file, sha256, caption? }] }.
 */
export function extractAssets(builtDir, built, out, base, appKey = "fuyu") {
  const app = built[appKey] ?? {};
  const copy = (source, name) => {
    const from = path.join(builtDir, source);
    if (!statSync(from).isFile()) throw new Error(`${source} is not a file in the built package.`);
    const target = `${base}.${name}${path.extname(source).toLowerCase()}`;
    copyFileSync(from, path.join(out, target));
    return { file: target, sha256: sha256File(from) };
  };
  const icon = copy(app.icon, "icon");
  const screenshots = (app.screenshots ?? []).slice(0, MAX_SCREENSHOTS).map((shot, index) => ({
    ...copy(shot.path, `screenshot-${index + 1}`),
    ...(shot.caption ? { caption: shot.caption } : {}),
  }));
  return { icon, screenshots };
}

/** The platforms a version runs on: the manifest's, or both. */
export const platformsOf = (built, appKey = "fuyu") => {
  const listed = built[appKey]?.platforms;
  return Array.isArray(listed) && listed.length > 0 ? PLATFORMS.filter((name) => listed.includes(name)) : [...PLATFORMS];
};

/**
 * Builds the version's try package (the island part running on shots/sample.ts, for
 * "try before install") with the tools' tryPackage() and copies its three files next
 * to the build as <base>.try-page.html, <base>.try.js and <base>.try.css. Returns
 * { files: { page, script, style } } with { file, sha256, size } each, { note } when it
 * could not be built (the version is still listed, only without a try), or null when
 * the plugin has no island part or no sample. Bundling does not run the author's code.
 */
export async function extractTry(cli, sourceDir, built, out, base, work, appKey = "fuyu") {
  if (typeof cli.tryPackage !== "function" || typeof built?.[appKey]?.client?.island !== "string") return null;
  if (typeof cli.findSample === "function" && !cli.findSample(sourceDir)) return null;
  let made;
  try {
    made = await cli.tryPackage(sourceDir, { outDir: path.join(work, "try"), appKey });
  } catch (error) {
    return { note: `No try package: ${String(error?.message ?? error).split("\n")[0]}` };
  }
  const files = {};
  for (const [key, [name, suffix]] of Object.entries(TRY_FILES)) {
    const from = path.join(made.outDir, name);
    const size = statSync(from).size;
    if (size === 0 || size > MAX_TRY_BYTES) return { note: `No try package: ${name} is ${size} bytes (at most ${MAX_TRY_BYTES}).` };
    const target = `${base}.${suffix}`;
    copyFileSync(from, path.join(out, target));
    files[key] = { file: target, sha256: sha256File(from), size };
  }
  return { files };
}
