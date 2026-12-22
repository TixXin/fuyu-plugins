// Builds one planned version the market's way and reviews it against the last
// listed version. Runs in a job with no secrets and a read-only token: it reads
// the author's source and installs its dependencies, and the review dry-runs the
// build, so it is treated as running hostile code (see lib/source.mjs).
//
//   node scripts/v3/build.mjs --plan <plan.json> --id <id> --out <dir> [--work <dir>]
//
// Writes <out>/<id>/: status.json always; report.md, report.json and
// dry-run.json when the review ran; listing.json, the .fuyu, the icon, screenshots
// and the try package (when the plugin has an island part and shots/sample.ts)
// when the version may be listed. Exits 1 when it may not (build error, red review, leaked secret).
//
// Publishing does not take this job's files: they come from scripts/v3/pack.mjs,
// which builds the same commit without running it (packVersion below), and only
// this job's verdict is read. status.json carries the sha256 and digest of the
// package that was reviewed, which must match the packed one.
//
// The dry run needs a Node whose permission model blocks the network and records
// files and programs (MIN_DRY_RUN_NODE); FUYU_DRY_RUN_NODE points at it and the
// workflows install it with .github/actions/dry-run-node. An older Node fails the
// review instead of quietly running the plugin with the network open.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { scanFolder } from "../lib/secrets.mjs";
import { docHashes, extractAssets, extractTry, fileBase, manifestSummary, platformsOf } from "./lib/listing.mjs";
import { prepareSource } from "./lib/source.mjs";
import { buildConfig, loadCli, loadDryRun, toolsPin } from "./lib/tools.mjs";

export const MIN_DRY_RUN_NODE = "25.8.0";

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const versionParts = (text) => String(text).replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);

/** Whether Node `version` is at least `minimum` (both "x.y.z"). */
export function nodeAtLeast(version, minimum = MIN_DRY_RUN_NODE) {
  const have = versionParts(version);
  const need = versionParts(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((have[index] ?? 0) !== need[index]) return (have[index] ?? 0) > need[index];
  }
  return true;
}

/** The version of the Node at `node`, or throws when it is too old to keep a dry run off the network. */
export function checkDryRunNode(node) {
  const result = spawnSync(node, ["-p", "process.versions.node"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  const version = result.status === 0 ? result.stdout.trim() : null;
  if (!version) throw new Error(`the dry-run Node (${node}) did not start.`);
  if (!nodeAtLeast(version)) {
    throw new Error(`the dry run needs Node ${MIN_DRY_RUN_NODE} or later, whose permission model blocks the network; ${node} is ${version}. Set FUYU_DRY_RUN_NODE (the workflows use .github/actions/dry-run-node).`);
  }
  return version;
}

function describeError(error) {
  const issues = (error?.issues ?? []).map((issue) => `${issue.file ?? issue.path ?? ""}${issue.line ? `:${issue.line}` : ""} ${issue.message}`.trim());
  return [error instanceof Error ? error.message : String(error), ...issues].join("\n");
}

function checkPackageJson(dir, entry, cli) {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const problems = [];
  if (pkg.name !== entry.name) problems.push(`package.json at that commit names ${JSON.stringify(pkg.name)}, not ${entry.name}.`);
  if (pkg.version !== entry.version) problems.push(`package.json at that commit is version ${JSON.stringify(pkg.version)}, not ${entry.version}.`);
  const repository = cli.githubUrl(pkg.repository);
  if (repository !== entry.repository) problems.push(`package.json's repository is ${repository ?? "missing"}, not ${entry.repository}.`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

/** The previous version's folder and build, or a note on why it is compared as missing. */
async function previousSide(entry, work, cli, config) {
  if (!entry.previous) return { dir: null, built: null, note: null };
  let dir = null;
  try {
    dir = prepareSource(entry.previous, path.join(work, "old"));
  } catch (error) {
    return { dir: null, built: null, note: `The listed version ${entry.previous.version} could not be fetched (${describeError(error)}); this version is reviewed as a first release.` };
  }
  try {
    const result = await cli.build(dir, { ...config, official: entry.official, outDir: path.join(work, "old-built") });
    return { dir, built: result.outDir, note: null };
  } catch (error) {
    return { dir, built: null, note: `The listed version ${entry.previous.version} does not build with these tools (${describeError(error).split("\n")[0]}); only its source is compared.` };
  }
}

/**
 * Runs both builds once under Node's --permission (no network, no programs,
 * no files outside the plugin) and keeps what they touched for the review.
 * FUYU_DRY_RUN_NODE picks the Node that runs them: the permission channels
 * that record files and programs need Node 24.20 / 25.8 or later, and the
 * network is blocked only from Node 25 on, so an older Node fails the check.
 * A dry run that cannot start only adds a note.
 */
async function dryRuns(previousBuilt, newBuilt, dir, status) {
  const tools = await loadDryRun();
  if (!tools) {
    status.notes.push("The pinned tools have no dry run yet, so the review does not include one.");
    return { old: null, new: null };
  }
  const node = process.env.FUYU_DRY_RUN_NODE || process.execPath;
  checkDryRunNode(node);
  const run = async (built, label) => {
    try {
      return await tools.dryRun(built, { node });
    } catch (error) {
      status.notes.push(`The dry run of the ${label} version did not run (${describeError(error).split("\n")[0]}).`);
      return null;
    }
  };
  const result = { old: previousBuilt ? await run(previousBuilt, "listed") : null, new: await run(newBuilt, "new") };
  writeFileSync(path.join(dir, "dry-run.json"), json(result));
  return result;
}

/** Packs the version from its commit; runs none of its code. */
async function packSource(entry, { dir, work, cli, config }) {
  const newDir = prepareSource(entry, path.join(work, "new"));
  checkPackageJson(newDir, entry, cli);
  const packed = await cli.pack(newDir, {
    ...config,
    official: entry.official,
    allowExperimental: false,
    outDir: path.join(work, "new-built"),
    file: path.join(dir, `${fileBase(entry.name, entry.version)}.fuyu`),
  });
  return { newDir, packed, warnings: packed.warnings.map((issue) => `${issue.code ? `${issue.code}: ` : ""}${issue.message}`) };
}

function refuseSecrets(packed) {
  const secrets = scanFolder(packed.outDir);
  if (secrets.length > 0) {
    throw new Error(`the package holds what looks like credentials (revoke them, then publish a version without them):\n${secrets.map((hit) => `${hit.file}:${hit.line} ${hit.kind}`).join("\n")}`);
  }
}

/** The release files next to the .fuyu and the listing that names them; runs none of the plugin's code. */
async function listingOf(entry, { cli, newDir, packed, dir, work, status }) {
  const base = fileBase(entry.name, entry.version);
  const built = JSON.parse(readFileSync(path.join(packed.outDir, "package.json"), "utf8"));
  const assets = extractAssets(packed.outDir, built, dir, base);
  const tried = await extractTry(cli, newDir, built, dir, base, work);
  if (tried?.note) status.notes.push(tried.note);
  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    repository: entry.repository,
    commit: entry.commit,
    official: entry.official,
    ...(entry.authorSignature ? { authorSignature: entry.authorSignature } : {}),
    ...(entry.urgent ? { urgent: entry.urgent } : {}),
    ...(entry.reviewedAt ? { reviewedAt: entry.reviewedAt } : {}),
    file: path.basename(packed.file),
    sha256: packed.sha256,
    size: packed.size,
    digest: packed.digest,
    engines: { fuyu: built.engines.fuyu },
    platforms: platformsOf(built),
    manifest: manifestSummary(built),
    icon: assets.icon,
    screenshots: assets.screenshots,
    docs: docHashes(packed.outDir),
    ...(tried?.files ? { try: tried.files } : {}),
    builtWith: built.fuyu?.builtWith ?? null,
    tools: toolsPin().commit,
  };
}

function startStatus(entry, out) {
  const dir = path.join(out, entry.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return { dir, status: { id: entry.id, name: entry.name, version: entry.version, commit: entry.commit, ok: false, tier: null, sha256: null, digest: null, notes: [], warnings: [], error: null } };
}

function finish(dir, entry, status, error) {
  if (error) {
    status.error = describeError(error);
    rmSync(path.join(dir, `${fileBase(entry.name, entry.version)}.fuyu`), { force: true });
  }
  writeFileSync(path.join(dir, "status.json"), json(status));
  return status;
}

/** Builds and reviews one version (the review runs its code): the pull request check, and the verdict when publishing. */
export async function buildVersion(entry, { out, work, config = buildConfig() }) {
  const cli = await loadCli();
  const { dir, status } = startStatus(entry, out);
  try {
    const { newDir, packed, warnings } = await packSource(entry, { dir, work, cli, config });
    status.warnings = warnings;
    status.sha256 = packed.sha256;
    status.digest = packed.digest;
    const previous = await previousSide(entry, work, cli, config);
    if (previous.note) status.notes.push(previous.note);
    const runs = await dryRuns(previous.built, packed.outDir, dir, status);
    const { report, markdown } = cli.reviewSources({ oldSpec: previous.dir ?? "-", newSpec: newDir, oldBuilt: previous.built, newBuilt: packed.outDir, oldDryRun: runs.old, newDryRun: runs.new });
    writeFileSync(path.join(dir, "report.json"), json(report));
    writeFileSync(path.join(dir, "report.md"), markdown);
    status.tier = report.tier;
    refuseSecrets(packed);
    if (report.tier === "red") throw new Error("the review is red: the market does not list this version.");
    const listing = { ...(await listingOf(entry, { cli, newDir, packed, dir, work, status })), tier: report.tier };
    writeFileSync(path.join(dir, "listing.json"), json(listing));
    status.ok = true;
    return finish(dir, entry, status, null);
  } catch (error) {
    return finish(dir, entry, status, error);
  }
}

/**
 * Builds one version for publishing without running any of its code: no dry run,
 * no review, dependencies without install scripts, esbuild only. Writes the same
 * files as buildVersion, with a listing that has no "tier" (the review job gives it).
 */
export async function packVersion(entry, { out, work, config = buildConfig() }) {
  const cli = await loadCli();
  const { dir, status } = startStatus(entry, out);
  try {
    const { newDir, packed, warnings } = await packSource(entry, { dir, work, cli, config });
    status.warnings = warnings;
    status.sha256 = packed.sha256;
    status.digest = packed.digest;
    refuseSecrets(packed);
    const listing = await listingOf(entry, { cli, newDir, packed, dir, work, status });
    writeFileSync(path.join(dir, "listing.json"), json(listing));
    status.ok = true;
    return finish(dir, entry, status, null);
  } catch (error) {
    return finish(dir, entry, status, error);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { plan: { type: "string" }, id: { type: "string" }, out: { type: "string" }, work: { type: "string" } } });
  if (!values.plan || !values.id || !values.out) {
    console.error("Usage: node scripts/v3/build.mjs --plan <plan.json> --id <id> --out <dir> [--work <dir>]");
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(values.plan, "utf8"));
  const entry = plan.builds.find((build) => build.id === values.id);
  if (!entry) {
    console.error(`${values.id} is not in ${values.plan}.`);
    process.exit(2);
  }
  const work = values.work ? path.resolve(values.work) : mkdtempSync(path.join(os.tmpdir(), "fuyu-market-build-"));
  if (!existsSync(work)) mkdirSync(work, { recursive: true });
  const status = await buildVersion(entry, { out: path.resolve(values.out), work });
  console.log(`${entry.name} ${entry.version}: ${status.ok ? `built, review ${status.tier}` : `not listable\n${status.error}`}`);
  for (const note of [...status.notes, ...status.warnings]) console.log(`  ${note}`);
  if (!status.ok) process.exitCode = 1;
}
