// Checks market/v3/tools.json before anything loads the tools it pins: the
// repository must be TixXin/fuyu and the commit must be in the history of its
// protected main. GitHub serves the commits of any fork through the parent's
// address, so a fork's commit would otherwise look like an ordinary tools bump.
// Runs before the tools are fetched in the jobs that plan the publish and sign
// the index, and needs only Node's own modules and the GitHub API.
//
//   node scripts/v3/check-tools.mjs     GITHUB_TOKEN raises the API rate limit
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onProtectedMain } from "./lib/official.mjs";
import { TOOLS_FILE, toolsPin } from "./lib/tools.mjs";
import { api } from "../lib/github.mjs";

/** { ok: true, pin } when the pin may be loaded, else { ok: false, reason }. */
export async function checkToolsPin({ root, text = null, request = api } = {}) {
  let pin;
  try {
    pin = toolsPin(root, text);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
  const onMain = await onProtectedMain(pin.commit, pin.repository, { request });
  if (!onMain.ok) return { ok: false, reason: `${TOOLS_FILE}: ${onMain.reason}` };
  return { ok: true, pin };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = await checkToolsPin();
  if (!result.ok) {
    console.error(result.reason);
    process.exit(1);
  }
  console.log(`${TOOLS_FILE} pins ${result.pin.repository}@${result.pin.commit}, which is on its protected main.`);
}
