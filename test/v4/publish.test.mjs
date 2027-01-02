import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stillSubmitted } from "../../scripts/v4/publish.mjs";

test("a plugin leaves the index once its submission is removed", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "fuyu-v4-publish-"));
  mkdirSync(path.join(root, "plugins/v4/someone"), { recursive: true });
  writeFileSync(path.join(root, "plugins/v4/someone/stays.json"), "{}");
  const plugins = [{ id: "@someone/stays" }, { id: "@someone/gone" }];
  assert.deepEqual(stillSubmitted(root, plugins), [plugins[0]]);
});

test("every plugin in this repository's index has a submission", () => {
  const { plugins } = JSON.parse(readFileSync("index.v4.json", "utf8"));
  assert.equal(stillSubmitted(process.cwd(), plugins).length, plugins.length);
});
