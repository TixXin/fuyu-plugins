import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { scanFolder } from "../lib/secrets.mjs";
import { fetchCommit, lockfilePlan } from "../v3/lib/source.mjs";
import { ROOT, toolsDir, toolsPin } from "./lib/tools.mjs";

const IMAGE = "fuyu-market-v4";
const SDK = "@fuyu-app/plugin";
const MINUTES = 30;

function docker(args, what) {
  const done = spawnSync("docker", args, { stdio: "inherit", timeout: MINUTES * 60 * 1000 });
  if (done.status !== 0) throw new Error(`${what} failed; the log of this job has the details.`);
}

export function buildImage() {
  const pin = toolsPin();
  docker(["build", "--build-arg", `RUST=${pin.rust}`, "--build-arg", `NODE=${pin.node}`, "-f", path.join(ROOT, "market/v4/Dockerfile"), "-t", IMAGE, toolsDir()], "building the market image");
}

function inContainer(work, phase, entry, folder) {
  const user = typeof process.getuid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  docker(
    [
      "run", "--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096", "--memory", "6g",
      ...(phase === "build" ? ["--network", "none"] : []),
      ...user,
      ...(entry.official ? ["-e", "FUYU_OFFICIAL=1"] : []),
      "-e", "HOME=/work/home", "-e", "CARGO_HOME=/work/cargo",
      "-v", `${work}:/work`, "-v", `${path.join(ROOT, "scripts/v4/inside.mjs")}:/inside.mjs:ro`, "-w", "/work",
      IMAGE, "node", "/inside.mjs", phase, entry.runtime, path.posix.join("/work/src", folder),
    ],
    `${phase === "fetch" ? "fetching the dependencies" : "building the plugin"}`,
  );
}

export function dropSdk(dir) {
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  const rewrite = (file, change) => {
    if (!existsSync(file)) return;
    const value = JSON.parse(readFileSync(file, "utf8"));
    change(value);
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  const forget = (pkg) => fields.forEach((field) => pkg?.[field] && delete pkg[field][SDK]);
  rewrite(path.join(dir, "package.json"), forget);
  rewrite(path.join(dir, "package-lock.json"), (lock) => {
    const link = lock.packages?.[`node_modules/${SDK}`];
    if (link?.link) delete lock.packages[link.resolved];
    delete lock.packages?.[`node_modules/${SDK}`];
    forget(lock.packages?.[""]);
  });
}

function hasCargoLock(checkout, dir) {
  for (let at = dir; at.startsWith(checkout); at = path.dirname(at)) {
    if (existsSync(path.join(at, "Cargo.lock"))) return true;
  }
  return false;
}

export function prepare(entry, checkout) {
  fetchCommit(entry.repository, entry.commit, checkout);
  const dir = path.resolve(checkout, entry.path || ".");
  const manifest = entry.runtime === "rust" ? "Cargo.toml" : "package.json";
  if (!existsSync(path.join(dir, manifest))) throw new Error(`there is no ${manifest} in "${entry.path || "."}" at that commit.`);
  if (entry.runtime === "rust") {
    if (!hasCargoLock(checkout, dir)) throw new Error("commit Cargo.lock: the market builds the locked dependencies.");
    return dir;
  }
  for (const file of [".npmrc", ".yarnrc", ".pnpmfile.cjs"]) rmSync(path.join(dir, file), { force: true });
  dropSdk(dir);
  const plan = lockfilePlan(dir);
  if (plan.problems.length > 0) throw new Error(plan.problems.join("\n"));
  if (!plan.install) throw new Error("commit package-lock.json with typescript and esbuild in devDependencies.");
  return dir;
}

export function plainFiles(dir, base = dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const info = lstatSync(full);
    if (info.isDirectory()) files.push(...plainFiles(full, base));
    else if (info.isFile()) files.push(path.relative(base, full));
    else throw new Error(`${path.relative(base, full)} is not a plain file.`);
  }
  return files;
}

export function buildVersion(entry, { out, work }) {
  const dir = path.join(out, entry.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const status = { id: entry.id, name: entry.name, version: entry.version, commit: entry.commit, ok: false, error: null };
  try {
    for (const part of ["home", "cargo", "target", "out"]) mkdirSync(path.join(work, part), { recursive: true });
    const folder = prepare(entry, path.join(work, "src"));
    const inside = path.relative(path.join(work, "src"), folder).split(path.sep).join("/");
    inContainer(work, "fetch", entry, inside);
    inContainer(work, "build", entry, inside);
    const built = path.join(work, "out", "package");
    plainFiles(built);
    const secrets = scanFolder(built);
    if (secrets.length > 0) throw new Error(`the package holds what looks like credentials: ${secrets.map((hit) => `${hit.file}:${hit.line} ${hit.kind}`).join(", ")}`);
    const copied = spawnSync("cp", ["-R", built, path.join(dir, "package")]);
    if (copied.status !== 0) throw new Error("the built plugin could not be kept.");
    status.ok = true;
  } catch (error) {
    status.error = error.message;
  }
  writeFileSync(path.join(dir, "status.json"), `${JSON.stringify(status, null, 2)}\n`);
  return status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { plan: { type: "string" }, id: { type: "string" }, out: { type: "string" }, work: { type: "string" } } });
  if (!values.plan || !values.id || !values.out || !values.work) {
    console.error("Usage: node scripts/v4/build.mjs --plan <plan.json> --id <id> --out <dir> --work <dir>");
    process.exit(2);
  }
  const entry = JSON.parse(readFileSync(values.plan, "utf8")).builds.find((build) => build.id === values.id);
  if (!entry) {
    console.error(`${values.id} is not in ${values.plan}.`);
    process.exit(2);
  }
  buildImage();
  const status = buildVersion(entry, { out: path.resolve(values.out), work: path.resolve(values.work) });
  console.log(`${entry.name} ${entry.version}: ${status.ok ? "built" : `not listable\n${status.error}`}`);
  if (!status.ok) process.exitCode = 1;
}
