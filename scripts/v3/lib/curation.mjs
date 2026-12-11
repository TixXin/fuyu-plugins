// Curation: the listed plugins the maintainers recommend or have checked by hand
// (format: plugins[].curation in docs/architecture/plugins/v3-market.md in
// TixXin/fuyu). One file, market/v3/curation.json, that only maintainers change:
//
//   { "plugins": { "@someone/weather": { "tier": "recommended", "reviewedBy": "…", "reviewedAt": "…", "note": { "zh-CN": "…", "en": "…" } } } }
//
// The index is assembled again on every run, so this file is the only place a
// plugin's curation lives; it is signed with the index like everything else.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isOfficialName, parseName } from "./submission.mjs";
import { loadMarket } from "./tools.mjs";

const market = await loadMarket();

export const CURATION_FILE = "market/v3/curation.json";
const TOP_FIELDS = new Set(["plugins"]);
const FIELDS = new Set(["tier", "reviewedBy", "reviewedAt", "note"]);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** What is wrong with one plugin's curation, by the island's own rules (checked inside a stand-in index by the pinned @fuyu/plugin-market). */
export function entryProblems(name, curation) {
  const official = isOfficialName(name);
  const standIn = {
    format: market.FORMAT,
    serial: 1,
    generatedAt: "2026-01-01T00:00:00Z",
    expires: "2026-01-02T00:00:00Z",
    plugins: [{ name, publisher: { github: "stand-in", official }, curation }],
  };
  const problems = market
    .validateIndex(standIn)
    .filter((item) => item.path.startsWith("plugins[0].curation"))
    .map((item) => `${item.path.replace(/^plugins\[0\]\.curation\.?/, "") || "the entry"} ${item.message}.`);
  if (isObject(curation)) for (const key of Object.keys(curation)) if (!FIELDS.has(key)) problems.push(`"${key}" is not a curation field.`);
  return problems;
}

/**
 * The curation of the listed plugins (Map name → entry) from the text of
 * market/v3/curation.json, and what is wrong as "market/v3/curation.json: …"
 * lines. An entry with a problem, or for a plugin that is not listed, is left
 * out; the index is still made. No file means no curation.
 */
export function listedCuration(text, listed) {
  const curation = new Map();
  const problems = [];
  if (text == null) return { curation, problems };
  const say = (line) => problems.push(`${CURATION_FILE}: ${line}`);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    say("not valid JSON.");
    return { curation, problems };
  }
  if (!isObject(doc) || !isObject(doc.plugins)) {
    say('must be { "plugins": { "<name>": { "tier": … } } }.');
    return { curation, problems };
  }
  for (const key of Object.keys(doc)) if (!TOP_FIELDS.has(key)) say(`"${key}" is not a field of this file.`);
  for (const [name, entry] of Object.entries(doc.plugins)) {
    if (!parseName(name)) {
      say(`${name} is not a plugin name.`);
      continue;
    }
    if (!listed.has(name)) {
      say(`${name} is not listed in the index.`);
      continue;
    }
    const own = entryProblems(name, entry);
    if (own.length > 0) for (const problem of own) say(`${name}: ${problem}`);
    else curation.set(name, entry);
  }
  return { curation, problems };
}

/** The text of market/v3/curation.json in `root`, or null when there is none. */
export function curationText(root) {
  const file = path.join(root, CURATION_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}
