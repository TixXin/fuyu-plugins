import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { CURATION_FILE, entryProblems, listedCuration } from "../../scripts/v3/lib/curation.mjs";
import { AUTOMATED_DOWNLOADS, installsOf, releaseDownloads } from "../../scripts/v3/lib/install-stats.mjs";
import { assembleIndex, ephemeralTrust, indexText, signIndex } from "../../scripts/v3/lib/market-index.mjs";
import { planPullRequest } from "../../scripts/v3/plan.mjs";
import { commitAll, initRepo, run, tempDir } from "./helpers.mjs";

const REPO = "https://github.com/TixXin/fuyu";
const THIRD = "https://github.com/someone/clock";
const NOW = Date.parse("2026-12-12T00:00:00Z");
const text = (zh, en) => ({ "zh-CN": zh, en });
const url = (name, version) => `https://github.com/TixXin/fuyu-plugins/releases/download/v3.${name.slice(1).replace("/", ".")}@${version}/x-${version}.fuyu`;
const KEY = { keyId: "76518d5ea6606a4f", publicKey: "rCzYzTjbFSUI8ZIGqwbsWbt2m8C4y6g58+vGTugDO5w=" };
const SIGNATURE = { keyId: KEY.keyId, signature: "yoSpNfc+0jbqQuNgBa66E/EqnW7F6QSRju5g4saFf6i3SI1sBUZ92alkcIgXegeC3J4/MlFYWmmrscgPyah9AA==" };
const recommended = { tier: "recommended", reviewedBy: "TixXin", reviewedAt: "2026-12-11T00:00:00Z", note: text("好用", "Handy") };

function entry(name, version, repository) {
  return {
    version,
    repository,
    commit: "a".repeat(40),
    engines: { fuyu: ">=0.4.0" },
    platforms: ["windows", "macos"],
    url: url(name, version),
    sha256: "1".repeat(64),
    size: 10,
    publishedAt: "2026-11-01T00:00:00Z",
    reviewedAt: "2026-11-01T00:00:00Z",
    manifest: { displayName: text("演示", "Demo"), description: text("演示", "Demo"), license: "MIT", nodeApis: [], network: [], inject: { required: [], optional: [] }, provides: [], replaces: [], slots: [], commands: [] },
    icon: { url: url(name, version).replace(".fuyu", ".svg"), sha256: "2".repeat(64) },
    ...(name.startsWith("@fuyu/") ? {} : { authorSignature: SIGNATURE }),
  };
}


/** Submissions and the index that already lists them: @fuyu/pomodoro (two versions) and @someone/clock. */
function listed(stats = {}) {
  const repo = (name) => (name.startsWith("@fuyu/") ? REPO : THIRD);
  const plugins = [
    ["@fuyu/pomodoro", ["1.0.0", "1.1.0"]],
    ["@someone/clock", ["1.0.0"]],
  ];
  const submissions = plugins.map(([name, versions]) => ({
    name,
    authorKeys: name.startsWith("@fuyu/") ? [] : [KEY],
    versions: versions.map((version) => ({ version, repository: repo(name), commit: "a".repeat(40) })),
  }));
  const previous = {
    format: 3,
    serial: 100,
    generatedAt: "2026-12-01T00:00:00Z",
    expires: "2026-12-08T00:00:00Z",
    plugins: plugins.map(([name, versions]) => ({
      name,
      publisher: name.startsWith("@fuyu/") ? { github: "TixXin", official: true } : { github: "someone", official: false },
      authorKeys: name.startsWith("@fuyu/") ? [] : [KEY],
      ...(stats[name] ? { stats: { installs: stats[name] } } : {}),
      versions: versions.map((version) => entry(name, version, repo(name))).reverse(),
    })),
  };
  return { submissions, previous };
}

test("a curation entry is checked by the island's rules and its own fields", () => {
  assert.deepEqual(entryProblems("@someone/clock", recommended), []);
  assert.deepEqual(entryProblems("@fuyu/pomodoro", { tier: "official" }), []);
  assert.match(entryProblems("@someone/clock", { tier: "official" }).join("\n"), /official tier is only allowed for official plugins/);
  assert.match(entryProblems("@someone/clock", { tier: "great" }).join("\n"), /tier must be one of/);
  assert.match(entryProblems("@someone/clock", { tier: "verified", note: { en: "x" } }).join("\n"), /note needs zh-CN and en/);
  assert.match(entryProblems("@someone/clock", { tier: "verified", reviewedAt: "yesterday" }).join("\n"), /reviewedAt must be an ISO 8601 time/);
  assert.match(entryProblems("@someone/clock", { tier: "verified", why: "x" }).join("\n"), /"why" is not a curation field/);
});

test("the curation file keeps the good entries of listed plugins and reports the rest", () => {
  const known = new Set(["@someone/clock", "@fuyu/pomodoro"]);
  const file = { plugins: { "@someone/clock": recommended, "@someone/gone": recommended, "@fuyu/pomodoro": { tier: "great" }, Bad: recommended }, extra: 1 };
  const { curation, problems } = listedCuration(JSON.stringify(file), known);
  assert.deepEqual([...curation], [["@someone/clock", recommended]]);
  const all = problems.join("\n");
  assert.match(all, /"extra" is not a field of this file/);
  assert.match(all, /@someone\/gone is not listed in the index/);
  assert.match(all, /@fuyu\/pomodoro: tier must be one of/);
  assert.match(all, /Bad is not a plugin name/);
  assert.ok(problems.every((line) => line.startsWith(`${CURATION_FILE}: `)));
  assert.deepEqual(listedCuration(null, known), { curation: new Map(), problems: [] });
  assert.match(listedCuration("{", known).problems[0], /not valid JSON/);
  assert.match(listedCuration("[]", known).problems[0], /must be \{ "plugins"/);
});

test("installs are the downloads of the listed versions less the automated ones, and never go down", () => {
  const versions = [{ url: "a" }, { url: "b" }, { url: "c" }];
  const downloads = new Map([["a", AUTOMATED_DOWNLOADS + 10], ["b", 1], ["x", 999]]);
  assert.equal(installsOf(versions, downloads), 10);
  assert.equal(installsOf(versions, downloads, 25), 25);
  assert.equal(installsOf(versions, null, 25), 25);
  assert.equal(installsOf(versions, null), null);
  assert.equal(installsOf(versions, new Map([["a", 2]])), null);
});

test("release downloads are read from every page of the releases with gh", () => {
  const calls = [];
  const downloads = releaseDownloads("TixXin/fuyu-plugins", (args) => {
    calls.push(args);
    return "https://github.com/x/releases/download/v3.fuyu.alarm%401.2.2/a.fuyu\t12\nhttps://github.com/x/a.svg\t3\n\nbroken line\n";
  });
  assert.deepEqual([...downloads], [["https://github.com/x/releases/download/v3.fuyu.alarm@1.2.2/a.fuyu", 12], ["https://github.com/x/a.svg", 3]]);
  assert.ok(calls[0].includes("--paginate"));
  assert.ok(calls[0].includes("repos/TixXin/fuyu-plugins/releases?per_page=100"));
});

test("the assembled index carries the curation and the install counts, and the signed result opens as the island opens it", () => {
  const { submissions, previous } = listed({ "@someone/clock": 40 });
  const downloads = new Map([
    [url("@fuyu/pomodoro", "1.0.0"), 13],
    [url("@fuyu/pomodoro", "1.1.0"), 8],
    [url("@someone/clock", "1.0.0"), 20],
  ]);
  const curation = JSON.stringify({ plugins: { "@someone/clock": recommended } });
  const { doc, curationProblems } = assembleIndex({ submissions, previous, now: NOW, curation, downloads });
  assert.deepEqual(curationProblems, []);
  const byName = Object.fromEntries(doc.plugins.map((plugin) => [plugin.name, plugin]));
  assert.deepEqual(byName["@fuyu/pomodoro"].stats, { installs: 15 });
  assert.equal(byName["@fuyu/pomodoro"].curation, undefined);
  assert.deepEqual(byName["@someone/clock"].stats, { installs: 40 });
  assert.deepEqual(byName["@someone/clock"].curation, recommended);
  const { privateKey, trust } = ephemeralTrust();
  const signed = signIndex(indexText(doc), privateKey, trust, { now: NOW });
  assert.deepEqual(signed.doc.plugins.find((plugin) => plugin.name === "@someone/clock").curation, recommended);
});

test("without a curation file or download counts the index stays as it was", () => {
  const { submissions, previous } = listed();
  const { doc, curationProblems } = assembleIndex({ submissions, previous, now: NOW });
  assert.deepEqual(curationProblems, []);
  assert.ok(doc.plugins.every((plugin) => !("curation" in plugin) && !("stats" in plugin)));
});

test("a bad curation entry is left out and reported, and the index is still made", () => {
  const { submissions, previous } = listed();
  const curation = JSON.stringify({ plugins: { "@someone/clock": { tier: "official" } } });
  const { doc, curationProblems } = assembleIndex({ submissions, previous, now: NOW, curation });
  assert.equal(doc.plugins.find((plugin) => plugin.name === "@someone/clock").curation, undefined);
  assert.match(curationProblems.join("\n"), /official tier is only allowed/);
});

function write(root, name, value) {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), `${JSON.stringify(value, null, 2)}\n`);
}

const noApi = async (address) => {
  throw new Error(`unexpected request ${address}`);
};

test("only a maintainer may change the curation, and the pull request lists what it curates", async () => {
  const root = initRepo(tempDir());
  write(root, "index.v3.json", listed().previous);
  const base = commitAll(root, "base");
  run("git", ["switch", "-q", "-c", "pr"], root);
  write(root, CURATION_FILE, { plugins: { "@someone/clock": recommended, "@someone/gone": recommended } });
  commitAll(root, "curate");
  const plan = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.match(plan.errors.join("\n"), /@someone\/gone is not listed in the index/);
  assert.deepEqual(plan.notes, [{ name: CURATION_FILE, lines: ["@someone/clock: recommended (Handy)."] }]);
  const outsider = await planPullRequest(root, { base, author: "someone", association: "NONE", request: noApi });
  assert.match(outsider.errors.join("\n"), /only maintainers may change the curation/);
});
