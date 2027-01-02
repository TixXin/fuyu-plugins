import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { plainFiles } from "./build.mjs";
import { INDEX_FILE, REVOKED_FILE, compareVersions, fileFor, ownerOf } from "./lib/submission.mjs";
import { ROOT, loadTool } from "./lib/tools.mjs";

export const KEY_ENV = "FUYU_INDEX_V3_SIGNING_KEY";
const KEPT = 5;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const tagOf = (entry) => `v4.${entry.name.slice(1).replace("/", ".")}.${entry.version}`;

async function tools() {
  const market = await loadTool("scripts/next/market.mjs");
  const keys = await loadTool("packages/plugin-market/src/keys.mjs");
  const toml = await loadTool("scripts/check/toml.mjs");
  return { ...market, ...keys, ...toml };
}

function checkBuilt(entry, folder, parseToml) {
  const files = plainFiles(folder);
  if (!files.includes("plugin.toml")) throw new Error("the build has no plugin.toml.");
  const manifest = parseToml(readFileSync(path.join(folder, "plugin.toml"), "utf8"));
  const expected = [
    ["id", manifest.id, entry.name],
    ["version", manifest.version, entry.version],
    ["runtime", manifest.runtime ?? "rust", entry.runtime],
  ];
  for (const [field, got, want] of expected) {
    if (got !== want) throw new Error(`the built ${field} is ${JSON.stringify(got)}, but the submission says ${JSON.stringify(want)}.`);
  }
  return manifest;
}

export async function assemble({ plan, builds, old, revoked, indexKey, repo, out, now = Date.now() }) {
  const { packed, releaseOf, indexAfter, parseToml } = await tools();
  let plugins = old.plugins;
  const packages = [];
  const failed = [];
  for (const entry of plan.builds) {
    try {
      const dir = path.join(builds, `v4-build-${entry.id}`, entry.id);
      const status = readJson(path.join(dir, "status.json"));
      if (!status.ok || status.commit !== entry.commit) throw new Error(status.error ?? "the build is not of this commit.");
      const folder = path.join(dir, "package");
      const manifest = checkBuilt(entry, folder, parseToml);
      const one = packed(folder, indexKey);
      const tag = tagOf(entry);
      const words = entry.urgent?.reason ?? entry.notes;
      const release = {
        ...releaseOf(one, {
          packagesUrl: `https://github.com/${repo}/releases/download/${tag}`,
          commit: entry.commit,
          now,
          about: { systems: manifest.systems ?? [], urgent: Boolean(entry.urgent), ...(words ? { notes: { zh: words["zh-CN"], en: words.en } } : {}) },
        }),
        repository: entry.repository,
        ...(entry.official ? {} : { authorSignature: entry.authorSignature }),
      };
      const mine = plugins.find((plugin) => plugin.id === entry.name);
      if (mine?.versions.some((version) => version.version === entry.version)) continue;
      const versions = [release, ...(mine?.versions ?? [])].sort((left, right) => compareVersions(right.version, left.version)).slice(0, KEPT);
      const publisher = { github: ownerOf(entry.repository), official: Boolean(entry.official) };
      const listing = { id: entry.name, publisher, ...(entry.official ? {} : { authorKeys: entry.authorKeys }), versions };
      plugins = [...plugins.filter((plugin) => plugin.id !== entry.name), listing].sort((left, right) => (left.id < right.id ? -1 : 1));
      mkdirSync(path.join(out, "packages", tag), { recursive: true });
      const keep = ({ url, sha256 }, bytes) => {
        const file = path.basename(new URL(url).pathname);
        writeFileSync(path.join(out, "packages", tag, file), bytes);
        packages.push({ tag, file, sha256, title: `${entry.name} ${entry.version}` });
      };
      keep(release, one.bytes);
      (release.pictures ?? []).forEach((picture, at) => keep(picture, one.pictures[at].data));
    } catch (error) {
      failed.push(`${entry.name} ${entry.version}: ${error.message}`);
    }
  }
  return { index: indexAfter(old, { now, revokedSerial: revoked.serial, plugins }), packages, failed };
}

export const stillSubmitted = (root, plugins) => plugins.filter((plugin) => existsSync(path.join(root, fileFor(plugin.id))));

export async function signAll({ root = ROOT, plan, builds, out, repo, ephemeral = false, now = Date.now() }) {
  const { signText, verifyText, publicKeyOf } = await tools();
  const oldFile = path.join(root, INDEX_FILE);
  const trust = readJson(path.join(root, "keys", "trusted.v3.json"));
  const read = (name) => {
    const text = readFileSync(path.join(root, name), "utf8");
    const keys = name === REVOKED_FILE ? trust.revocation : trust.index;
    if (!verifyText(text, readJson(path.join(root, `${name}.sig`)), keys)) throw new Error(`${name} on this branch is not signed by a trusted key.`);
    return JSON.parse(text);
  };
  const starting = ephemeral || existsSync(path.join(root, REVOKED_FILE));
  const old = existsSync(oldFile) ? read(INDEX_FILE) : starting ? { plugins: [] } : null;
  if (!old) throw new Error(`there is neither ${INDEX_FILE} nor ${REVOKED_FILE} yet.`);
  const revoked = existsSync(path.join(root, REVOKED_FILE)) ? read(REVOKED_FILE) : { serial: 1 };
  let indexKey = process.env[KEY_ENV];
  if (ephemeral) indexKey = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
  if (!indexKey?.trim()) throw new Error(`${KEY_ENV} is not set.`);
  const keys = ephemeral ? [publicKeyOf(indexKey)] : trust.index;
  mkdirSync(out, { recursive: true });
  const kept = { ...old, plugins: stillSubmitted(root, old.plugins) };
  const made = await assemble({ plan, builds, old: kept, revoked, indexKey, repo, out, now });
  const text = `${JSON.stringify(made.index, null, 2)}\n`;
  const signature = signText(text, indexKey);
  if (!verifyText(text, signature, keys)) throw new Error("the signing key is not one the islands trust.");
  writeFileSync(path.join(out, INDEX_FILE), text);
  writeFileSync(path.join(out, `${INDEX_FILE}.sig`), `${JSON.stringify(signature, null, 2)}\n`);
  writeFileSync(path.join(out, "packages.json"), `${JSON.stringify({ packages: made.packages, failed: [...(plan.errors ?? []), ...made.failed] }, null, 2)}\n`);
  return made;
}

function gh(args) {
  return spawnSync("gh", args, { stdio: "inherit" }).status === 0;
}

export function upload({ out, repo, target }) {
  for (const { tag, file, title } of readJson(path.join(out, "packages.json")).packages) {
    const asset = path.join(out, "packages", tag, file);
    const exists = spawnSync("gh", ["release", "view", tag, "--repo", repo]).status === 0;
    const done = exists
      ? gh(["release", "upload", tag, asset, "--clobber", "--repo", repo])
      : gh(["release", "create", tag, asset, "--repo", repo, "--target", target, "--title", title, "--notes", title, "--latest=false"]);
    if (!done) throw new Error(`publishing the release ${tag} failed.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { plan: { type: "string" }, builds: { type: "string" }, out: { type: "string" }, target: { type: "string" }, ephemeral: { type: "boolean" } },
  });
  const repo = process.env.GITHUB_REPOSITORY;
  if (positionals[0] === "sign" && values.plan && values.builds && values.out && repo) {
    const made = await signAll({ plan: readJson(values.plan), builds: values.builds, out: values.out, repo, ephemeral: values.ephemeral });
    for (const item of made.packages) console.log(`listed ${item.title}: ${item.file}`);
    for (const line of made.failed) console.error(`not listed: ${line}`);
    console.log(`index ${made.index.serial}, expires ${made.index.expires}`);
  } else if (positionals[0] === "upload" && values.out && values.target && repo) {
    upload({ out: values.out, repo, target: values.target });
  } else {
    console.error("Usage: node scripts/v4/publish.mjs sign --plan <plan.json> --builds <dir> --out <dir> [--ephemeral] | upload --out <dir> --target <sha>");
    process.exit(2);
  }
}
