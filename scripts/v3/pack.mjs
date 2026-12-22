// Packs every planned version for publishing, in a job that runs none of the
// plugins' code: each commit is fetched by id, dependencies come from the npm
// registry without install scripts, and the tools only bundle with esbuild. No
// dry run and no review here; the "review" jobs do that on their own runners
// and only their verdict is taken (see release.mjs).
//
//   node scripts/v3/pack.mjs --plan <plan.json> --out <dir> [--work <dir>]
//
// Writes <out>/<id>/ like build.mjs (listing.json without "tier", the .fuyu, the
// icon, screenshots, try package, status.json) and, under Actions, the output
// "listings": { "<id>": "<sha256 of listing.json>" } for the versions that
// packed. Downstream jobs take that output, which no other job can change, as
// the truth about which files are published and signed: the artifact itself
// could be replaced by a job that ran plugin code. Each version is packed in
// the same --work folder the review job uses, emptied first, so both get the
// same bytes and release can check that the review was about this package.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packVersion } from "./build.mjs";
import { sha256File } from "./lib/listing.mjs";

export async function packAll(plan, { out, work }) {
  const listings = {};
  const failed = [];
  for (const entry of plan.builds ?? []) {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    const status = await packVersion(entry, { out, work });
    if (status.ok) listings[entry.id] = sha256File(path.join(out, entry.id, "listing.json"));
    else failed.push(`${entry.name} ${entry.version}: ${status.error}`);
  }
  return { listings, failed };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { plan: { type: "string" }, out: { type: "string" }, work: { type: "string" } } });
  if (!values.plan || !values.out) {
    console.error("Usage: node scripts/v3/pack.mjs --plan <plan.json> --out <dir> [--work <dir>]");
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(values.plan, "utf8"));
  const work = values.work ? path.resolve(values.work) : mkdtempSync(path.join(os.tmpdir(), "fuyu-market-pack-"));
  if (!existsSync(work)) mkdirSync(work, { recursive: true });
  const { listings, failed } = await packAll(plan, { out: path.resolve(values.out), work });
  for (const [id, sha256] of Object.entries(listings)) console.log(`packed ${id}: listing.json ${sha256}`);
  for (const line of failed) console.log(`not packed: ${line}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `listings=${JSON.stringify(listings)}\n`);
}
