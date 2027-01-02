import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dropSdk } from "../../scripts/v4/build.mjs";
import { parseCargoLock, risksOf } from "../../scripts/v4/lib/risks.mjs";
import { riskLines } from "../../scripts/v4/report.mjs";

const byName = (packages) => new Set([...packages.values()].map(({ name }) => name));
const tools = {
  scanCode: (text) => ({ sensitive: text.includes("child_process") ? [{ kind: "child-process", line: 1 }] : [], obfuscation: [] }),
  parsePackageLock: () => new Map(),
  diffLockfiles: (before, after) => ({
    added: [...after.values()].filter(({ name }) => !byName(before).has(name)).map(({ name, version }) => ({ name, versions: [version] })),
    changed: [],
    tampered: [],
    installScripts: [],
  }),
  executableKind: (bytes) => (bytes.subarray(0, 2).toString("latin1") === "MZ" ? "PE" : null),
};

function folder(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "fuyu-v4-risks-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const CRATES = "registry+https://github.com/rust-lang/crates.io-index";
const lock = (...packages) => packages.map(([name, source]) => `[[package]]\nname = "${name}"\nversion = "1.0.0"\n${source ? `source = "${source}"\n` : ""}`).join("\n");

test("the report names what a new version adds, and nothing that was there before", () => {
  const before = folder({ "src/index.ts": 'fetch("https://api.old.net/x")', "Cargo.lock": lock(["serde", CRATES], ["mine"]) });
  const after = folder({
    "src/index.ts": 'import "node:child_process"; fetch("https://api.old.net/x"); fetch("https://api.new.net/x")',
    "Cargo.lock": lock(["serde", CRATES], ["mine"], ["fuyu-plugin", "git+https://github.com/TixXin/fuyu#a"], ["odd", "git+https://github.com/someone/odd#b"]),
  });
  const risks = risksOf(before, after, tools);
  assert.deepEqual(risks.hosts, ["api.new.net"]);
  assert.deepEqual(risks.added.map(({ name }) => name), ["odd"]);
  assert.deepEqual(risks.elsewhere, ["odd@1.0.0"]);
  assert.deepEqual(risks.calls, [{ file: "src/index.ts", kind: "child-process", lines: [1] }]);
  assert.deepEqual(risks.refused, []);
  assert.match(riskLines(risks).join("\n"), /api\.new\.net[\s\S]*child-process src\/index\.ts:1/);
  assert.equal(riskLines(risksOf(after, after, tools)).length, 1);
});

test("a program or a credential in the source is refused", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const risks = risksOf(folder({}), folder({ "tools/run.dat": "MZ123", "src/key.rs": `const KEY: &str = "${token}";` }), tools);
  assert.equal(risks.refused.length, 2);
});

test("a Cargo.lock lists the packages that come from somewhere", () => {
  assert.deepEqual([...parseCargoLock(lock(["serde", CRATES], ["mine"])).keys()], ["serde@1.0.0"]);
});

test("the Node SDK is dropped under the name it has on npm", () => {
  const sdk = "@fuyu-app/plugin";
  const dir = folder({
    "package.json": JSON.stringify({ devDependencies: { [sdk]: "0.1.0", esbuild: "0.28.1" } }),
    "package-lock.json": JSON.stringify({ packages: { "": { devDependencies: { [sdk]: "0.1.0" } }, [`node_modules/${sdk}`]: { version: "0.1.0" } } }),
  });
  dropSdk(dir);
  for (const file of ["package.json", "package-lock.json"]) assert.ok(!readFileSync(path.join(dir, file), "utf8").includes(sdk), file);
  assert.ok(readFileSync(new URL("../../scripts/v4/inside.mjs", import.meta.url), "utf8").includes('"@fuyu-app", "plugin"'));
});
