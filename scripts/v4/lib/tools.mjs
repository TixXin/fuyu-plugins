import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { onProtectedMain } from "../../v3/lib/official.mjs";
import { fetchCommit } from "../../v3/lib/source.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const TOOLS_FILE = "market/v4/tools.json";
export const TOOLS_REPOSITORY = "https://github.com/TixXin/fuyu";

export const toolsDir = () => path.resolve(process.env.FUYU_V4_TOOLS ?? path.join(ROOT, ".tools", "fuyu-v4"));

export function toolsPin(root = ROOT, text = null) {
  const pin = JSON.parse(text ?? readFileSync(path.join(root, TOOLS_FILE), "utf8"));
  if (pin?.repository !== TOOLS_REPOSITORY) throw new Error(`${TOOLS_FILE}: "repository" must be ${TOOLS_REPOSITORY}.`);
  if (!/^[0-9a-f]{40}$/.test(pin.commit ?? "")) throw new Error(`${TOOLS_FILE}: "commit" must be a full 40-digit commit id.`);
  if (!/^\d+\.\d+\.\d+$/.test(pin.rust ?? "")) throw new Error(`${TOOLS_FILE}: "rust" must be an exact version.`);
  if (!/^\d+(\.\d+)*$/.test(pin.node ?? "")) throw new Error(`${TOOLS_FILE}: "node" must be a version number.`);
  return pin;
}

export async function checkToolsPin({ root = ROOT, text = null, request } = {}) {
  let pin;
  try {
    pin = toolsPin(root, text);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
  const onMain = await onProtectedMain(pin.commit, pin.repository, { request });
  return onMain.ok ? { ok: true, pin } : { ok: false, reason: `${TOOLS_FILE}: ${onMain.reason}` };
}

export async function loadTool(file) {
  const full = path.join(toolsDir(), file);
  if (!existsSync(full)) throw new Error(`${full} is missing: run "node scripts/v4/lib/tools.mjs".`);
  return import(pathToFileURL(full).href);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const checked = await checkToolsPin();
  if (!checked.ok) {
    console.error(checked.reason);
    process.exit(1);
  }
  fetchCommit(checked.pin.repository, checked.pin.commit, toolsDir());
  console.log(`${checked.pin.repository}@${checked.pin.commit} is in ${toolsDir()}.`);
}
