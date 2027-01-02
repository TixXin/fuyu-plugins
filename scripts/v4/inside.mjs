import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const [phase, runtime, plugin] = process.argv.slice(2);
const sdk = process.env.FUYU_SDK ?? "/opt/fuyu/src/fuyu";
const work = process.env.FUYU_WORK ?? "/work";
const cli = process.env.FUYU_CLI ?? "fuyu";

function run(command, args, env = {}) {
  const done = spawnSync(command, args, { cwd: work, stdio: "inherit", env: { ...process.env, ...env } });
  if (done.status !== 0) {
    console.error(`${command} ${args.join(" ")} failed`);
    process.exit(1);
  }
}

function crates(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !["target", "node_modules", "examples"].includes(entry.name)) found.push(...crates(path.join(dir, entry.name)));
    if (entry.name !== "Cargo.toml") continue;
    const name = /^\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(readFileSync(path.join(dir, entry.name), "utf8"))?.[1];
    if (name?.startsWith("fuyu-")) found.push({ name, dir });
  }
  return found;
}

function patchSdk() {
  const lines = crates(path.join(sdk, "sdk")).map(({ name, dir }) => `${name} = { path = ${JSON.stringify(dir)} }`);
  const tables = ["[patch.crates-io]", '[patch."https://github.com/TixXin/fuyu"]'].map((head) => [head, ...lines].join("\n"));
  mkdirSync(process.env.CARGO_HOME, { recursive: true });
  writeFileSync(path.join(process.env.CARGO_HOME, "config.toml"), `${tables.join("\n\n")}\n`);
}

if (phase === "fetch" && runtime === "rust") {
  if (process.env.FUYU_OFFICIAL) mkdirSync(process.env.CARGO_HOME, { recursive: true });
  else patchSdk();
  run("cargo", ["fetch", ...(process.env.FUYU_OFFICIAL ? ["--locked"] : []), "--manifest-path", path.join(plugin, "Cargo.toml")]);
} else if (phase === "fetch") {
  run("npm", ["ci", "--prefix", plugin, "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"]);
  const installed = path.join(plugin, "node_modules", "@fuyu-app", "plugin");
  rmSync(installed, { recursive: true, force: true });
  cpSync(path.join(sdk, "sdk", "node"), installed, { recursive: true });
} else if (phase === "build") {
  const folder = path.join(work, "out", "package");
  run(cli, ["plugin", "build", plugin, "--target-dir", path.join(work, "target"), "--out", folder], { CARGO_NET_OFFLINE: "true" });
  if (!process.env.FUYU_OFFICIAL) run(cli, ["plugin", "pack", folder, "--out", path.join(work, "out", "check.fuyu")]);
} else {
  console.error("Usage: node inside.mjs fetch|build rust|node <plugin folder>");
  process.exit(2);
}
