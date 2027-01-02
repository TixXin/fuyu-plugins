import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { scanFolder } from "../../lib/secrets.mjs";
import { plainFiles } from "../build.mjs";

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const SDK = /^(fuyu-|@fuyu-app\/)/;
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const READ = /\.(?:[cm]?[jt]s|[jt]sx|rs|toml|json|html|css)$/;
const LOCKS = new Set(["Cargo.lock", "package-lock.json"]);
const URL_HOST = /\b(?:https?|wss?):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;
const NOT_CALLED = new Set(["www.w3.org"]);

export function parseCargoLock(text) {
  const packages = new Map();
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (name) => new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(block)?.[1];
    const [name, version, source] = [field("name"), field("version"), field("source")];
    if (name && version && source) packages.set(`${name}@${version}`, { name, version, resolved: source });
  }
  return packages;
}

function read(dir, { executableKind, parsePackageLock, scanCode }) {
  const found = { hosts: new Set(), calls: new Map(), odd: new Map(), programs: [], packages: new Map() };
  if (!existsSync(dir)) return found;
  for (const file of plainFiles(dir)) {
    const bytes = readFileSync(path.join(dir, file));
    const kind = executableKind(bytes) ?? (file.endsWith(".node") ? ".node" : null);
    if (kind) found.programs.push(`${file} (${kind})`);
    const name = path.basename(file);
    if (LOCKS.has(name)) {
      const parse = name === "Cargo.lock" ? parseCargoLock : parsePackageLock;
      for (const [key, value] of parse(bytes.toString("utf8"))) if (!SDK.test(value.name)) found.packages.set(key, value);
      continue;
    }
    if (!READ.test(file)) continue;
    const text = bytes.toString("utf8");
    for (const [, host] of text.matchAll(URL_HOST)) if (!NOT_CALLED.has(host.toLowerCase())) found.hosts.add(host.toLowerCase());
    if (!SCRIPT.test(file)) continue;
    const scanned = scanCode(text);
    for (const one of scanned.sensitive) found.calls.set(`${file}\n${one.kind}`, [...(found.calls.get(`${file}\n${one.kind}`) ?? []), one.line]);
    for (const one of scanned.obfuscation) found.odd.set(`${file}\n${one.kind}`, [...(found.odd.get(`${file}\n${one.kind}`) ?? []), one.line]);
  }
  return found;
}

const more = (before, after) => [...after].filter(([key, lines]) => lines.length > (before.get(key)?.length ?? 0)).map(([key, lines]) => ({ file: key.split("\n")[0], kind: key.split("\n")[1], lines }));

export function risksOf(oldDir, newDir, tools) {
  const before = read(oldDir, tools);
  const after = read(newDir, tools);
  const { added, changed, tampered, installScripts } = tools.diffLockfiles(before.packages, after.packages);
  return {
    added,
    changed,
    tampered,
    installScripts,
    elsewhere: [...after.packages].filter(([key, one]) => /^(registry|git|sparse)\+/.test(one.resolved ?? "") && one.resolved !== CRATES_IO && !before.packages.has(key)).map(([key]) => key),
    hosts: [...after.hosts].filter((host) => !before.hosts.has(host)).sort(),
    calls: more(before.calls, after.calls),
    odd: more(before.odd, after.odd),
    refused: [
      ...after.programs.map((program) => `源码里有程序文件 / a program file in the source: ${program}`),
      ...scanFolder(newDir).map((hit) => `源码里像是有密钥 / what looks like a credential: ${hit.file}:${hit.line} ${hit.kind}`),
    ],
  };
}
