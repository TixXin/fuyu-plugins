import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { reasonsAgainst } from "../../scripts/v3/approve.mjs";
import { actionFiles, assembleActions, rawUrl, sameIdProblems, sha256Text } from "../../scripts/v3/lib/actions.mjs";
import { revokedChangeProblems } from "../../scripts/v3/lib/documents.mjs";
import { indexProblems } from "../../scripts/v3/lib/index-guard.mjs";
import { assembleIndex } from "../../scripts/v3/lib/market-index.mjs";
import { planPublish, planPullRequest } from "../../scripts/v3/plan.mjs";
import { releaseAll } from "../../scripts/v3/release.mjs";
import { buildReport } from "../../scripts/v3/report.mjs";
import { authorKey, commitAll, initRepo, market, run, tempDir } from "./helpers.mjs";

const FILE = "actions/someone/search-github.fuyu-action.json";
const ID = "@someone/search-github";
const REPO = "TixXin/fuyu-plugins";
const TOOLS = "0".repeat(40);

const action = (over = {}) => ({
  format: 1,
  id: ID,
  version: "1.0.0",
  title: { "zh-CN": "在 GitHub 搜索", en: "Search GitHub" },
  description: { "zh-CN": "用选中的文字在 GitHub 搜索", en: "Search GitHub for the selected text" },
  icon: "search",
  engines: { fuyu: ">=0.8.0" },
  accepts: { input: "text" },
  surfaces: ["selection", "clipboard"],
  steps: [{ type: "openUrl", url: "https://github.com/search?q={{input|url}}" }],
  ...over,
});
const text = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
const runStep = (id) => action({ id, accepts: { input: "none" }, surfaces: ["island"], steps: [{ type: "run", program: "git", args: ["pull"] }] });
const openDomain = (id) => action({ id, steps: [{ type: "openUrl", url: "https://{{input}}/x" }] });

function write(root, file, value) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

const header = (serial = 1) => ({ format: 3, serial, generatedAt: "2026-11-10T00:00:00Z", expires: "2026-11-17T00:00:00Z" });
const listedEntry = (doc, commit, over = {}) => ({
  version: doc.version,
  url: rawUrl(REPO, commit, FILE),
  sha256: sha256Text(text(doc)),
  size: Buffer.byteLength(text(doc)),
  engines: doc.engines,
  risk: "low",
  title: doc.title,
  description: doc.description,
  icon: doc.icon,
  publishedAt: "2026-11-10T08:00:00Z",
  reviewedAt: "2026-11-10T08:00:00Z",
  ...over,
});
const listedIndex = (entries) => ({
  ...header(),
  plugins: [],
  actions: [{ id: ID, publisher: { github: "someone", official: false }, firstPublishedAt: "2026-11-10T08:00:00Z", versions: entries }],
});

/** A market whose main lists 1.0.0 of @someone/search-github; HEAD is on a pull request branch. */
function listedMarket() {
  const root = initRepo(tempDir());
  write(root, FILE, text(action()));
  const first = commitAll(root, "1.0.0", "2026-11-10T08:00:00Z");
  write(root, "index.v3.json", listedIndex([listedEntry(action(), first)]));
  const base = commitAll(root, "index", "2026-11-10T09:00:00Z");
  run("git", ["switch", "-q", "-c", "pr"], root);
  return { root, base, first };
}

const noApi = async (url) => {
  throw new Error(`unexpected request ${url}`);
};

test("three samples: a low-risk update with nothing new is green, a run step and an unwritten domain are red", async () => {
  const { root, base } = listedMarket();
  write(root, FILE, text(action({ version: "1.1.0", keywords: ["github"] })));
  write(root, "actions/someone/pull.fuyu-action.json", text(runStep("@someone/pull")));
  write(root, "actions/someone/anywhere.fuyu-action.json", text(openDomain("@someone/anywhere")));
  commitAll(root, "three actions");
  const plan = await planPullRequest(root, { base, author: "someone", association: "NONE", request: noApi });
  assert.deepEqual(plan.errors, []);
  const tiers = Object.fromEntries(plan.actions.map((item) => [item.id, item.tier]));
  assert.deepEqual(tiers, { "@someone/anywhere": "red", "@someone/pull": "red", [ID]: "green" });
  const green = plan.actions.find((item) => item.id === ID);
  assert.equal(green.previous.version, "1.0.0");
  assert.deepEqual(green.reasons, []);
  assert.equal(green.summary.risk, "low");
  assert.deepEqual(green.summary.domains, ["github.com"]);
  assert.ok(plan.actions.find((item) => item.id === "@someone/pull").reasons.some((reason) => reason.code === "run"));
  assert.ok(plan.actions.find((item) => item.id === "@someone/anywhere").errors.some((error) => error.path === "steps[0].url"));

  const report = buildReport({ plan: { ...plan, tools: TOOLS }, buildsDir: tempDir(), root });
  assert.equal(report.ok, false);
  assert.match(report.body, /🟢 动作 \/ Action `@someone\/search-github` 1\.1\.0/);
  assert.match(report.body, /🔴 动作 \/ Action `@someone\/pull`/);
  assert.match(report.body, /运行 \/ Runs: `git pull`/);
  assert.match(report.body, /连接 \/ Connects to: `github\.com`/);
  assert.match(report.body, /入口 \/ Shows up in: `selection`, `clipboard`/);
  assert.match(report.body, /`steps\[0\]\.url`/);
});

test("a green or yellow action passes the report, which rehearses the index with it", async () => {
  const { root, base } = listedMarket();
  write(root, FILE, text(action({ version: "1.1.0" })));
  write(root, "actions/someone/summary.fuyu-action.json", text(action({ id: "@someone/summary", steps: [{ type: "ai", task: "summarize", text: "{{input}}" }, { type: "copy", text: "{{prev}}" }] })));
  commitAll(root, "two actions");
  const plan = await planPullRequest(root, { base, author: "someone", association: "NONE", request: noApi });
  assert.deepEqual(plan.actions.map((item) => [item.id, item.tier]), [
    [ID, "green"],
    ["@someone/summary", "yellow"],
  ]);
  const report = buildReport({ plan: { ...plan, tools: TOOLS }, buildsDir: tempDir(), root });
  assert.equal(report.ok, true, report.body);
  assert.match(report.body, /0 个插件、0 个版本、2 个动作/);
  assert.match(report.body, /AI: 用 \/ yes/);
  assert.match(report.body, /第一次上架 \/ First listing/);
});

test("anyone changes only their own folder; official actions, removals and other folders are for maintainers", async () => {
  const { root, base } = listedMarket();
  write(root, FILE, text(action({ version: "1.1.0" })));
  write(root, "actions/fuyu/json-format.fuyu-action.json", text(action({ id: "@fuyu/json-format" })));
  write(root, "actions/mallory/stray.json", "{}");
  commitAll(root, "changes");
  const mallory = await planPullRequest(root, { base, author: "mallory", association: "NONE", request: noApi });
  const errors = mallory.errors.join("\n");
  assert.match(errors, /search-github\.fuyu-action\.json: @mallory may only change actions\/mallory\//);
  assert.match(errors, /fuyu\/json-format\.fuyu-action\.json: only maintainers may change official actions/);
  assert.match(errors, /actions\/mallory\/stray\.json: actions go in actions\/<GitHub user>\/<name>\.fuyu-action\.json/);

  const owner = await planPullRequest(root, { base, author: "SomeOne", association: "NONE", request: noApi });
  assert.doesNotMatch(owner.errors.join("\n"), /search-github/);
  assert.match(owner.errors.join("\n"), /only maintainers may change official actions/);

  rmSync(path.join(root, "actions/mallory"), { recursive: true });
  commitAll(root, "drop the stray file");
  const maintainer = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.deepEqual(maintainer.errors, []);
  assert.deepEqual(maintainer.actions.map((item) => [item.id, item.official]), [
    ["@fuyu/json-format", true],
    [ID, false],
  ]);

  rmSync(path.join(root, FILE));
  commitAll(root, "remove");
  const removal = await planPullRequest(root, { base, author: "someone", association: "NONE", request: noApi });
  assert.match(removal.errors.join("\n"), /only maintainers may remove an action/);
  const removedByMaintainer = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.match(JSON.stringify(removedByMaintainer.notes), /removed from the market/);
});

test("files are found under actions/, and the same id in two folders is refused", () => {
  const root = tempDir();
  write(root, FILE, text(action()));
  write(root, "actions/README.md", "x");
  const found = actionFiles(root);
  assert.deepEqual(found.files.map((item) => [item.file, item.id]), [[FILE, ID]]);
  assert.match(found.problems.join(), /actions\/README\.md: actions go in/);
  const twins = sameIdProblems([{ file: FILE, id: ID }, { file: "actions/SomeOne/search-github.fuyu-action.json", id: ID }]);
  assert.deepEqual(twins, [`actions/SomeOne/search-github.fuyu-action.json: ${ID} is already ${FILE}.`]);
});

test("publishing lists the new version at the commit that brought it to main, and carries the listed ones over", async () => {
  const root = initRepo(tempDir());
  write(root, FILE, text(action()));
  const first = commitAll(root, "1.0.0", "2026-11-10T08:00:00Z");
  const old = listedEntry(action(), first);
  write(root, "index.v3.json", listedIndex([old]));
  commitAll(root, "index", "2026-11-10T09:00:00Z");
  write(root, FILE, text(action({ version: "1.1.0", platforms: ["windows"] })));
  write(root, "actions/someone/pull.fuyu-action.json", text(runStep("@someone/pull")));
  const second = commitAll(root, "1.1.0", "2026-11-12T09:30:00Z");
  write(root, "keys/trusted.v3.json", { index: [], revocation: [] });
  commitAll(root, "keys", "2026-11-12T10:00:00Z");

  const plan = await planPublish(root, { request: noApi, now: Date.parse("2026-11-13T00:00:00Z") });
  assert.match(plan.errors.join("\n"), /pull\.fuyu-action\.json: 1\.0\.0 is reviewed red/);
  assert.equal(plan.actions.length, 1);
  const [planned] = plan.actions;
  assert.equal(planned.tier, "green");
  assert.equal(planned.entry.url, `https://raw.githubusercontent.com/${REPO}/${second}/${FILE}`);
  assert.equal(planned.entry.publishedAt, "2026-11-12T09:30:00Z");
  assert.equal(planned.entry.reviewedAt, "2026-11-12T09:30:00Z");
  assert.equal(planned.entry.sha256, sha256Text(text(action({ version: "1.1.0", platforms: ["windows"] }))));
  assert.deepEqual(planned.entry.platforms, ["windows"]);
  assert.equal(planned.entry.keywords, undefined);
  assert.equal(planned.entry.risk, "low");

  const result = await releaseAll({ plan: { builds: [], actions: plan.actions }, packDir: tempDir(), reviewsDir: tempDir(), packListings: {}, repo: REPO, target: second, runId: "1", root, now: Date.parse("2026-11-13T00:00:00Z"), countDownloads: () => new Map() });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(market.validateIndex(result.doc), []);
  const [listed] = result.doc.actions;
  assert.equal(listed.id, ID);
  assert.equal(listed.firstPublishedAt, "2026-11-10T08:00:00Z");
  assert.deepEqual(listed.versions.map((entry) => entry.version), ["1.1.0", "1.0.0"]);
  assert.deepEqual(listed.versions[1], old);

  const onMain = JSON.parse(readFileSync(path.join(root, "index.v3.json"), "utf8"));
  const guard = (doc) => indexProblems({ doc, previous: onMain, submissions: [], repo: REPO, root }).join("\n");
  assert.equal(guard(result.doc), "");
  const swapped = structuredClone(result.doc);
  swapped.actions[0].versions[0].sha256 = "0".repeat(64);
  assert.match(guard(swapped), /action @someone\/search-github@1\.1\.0 is new but is not the action file on main/);
  const rewritten = structuredClone(result.doc);
  rewritten.actions[0].versions[1].url = rawUrl("someone/elsewhere", first, FILE);
  assert.match(guard(rewritten), /action @someone\/search-github@1\.0\.0 changed from what the index on main lists/);

  const backdated = structuredClone(result.doc);
  backdated.actions[0].versions[0].publishedAt = "2026-11-01T00:00:00Z";
  assert.match(guard(backdated), /action @someone\/search-github@1\.1\.0 is new but is not the action file on main/);
  const harmless = structuredClone(result.doc);
  harmless.actions[0].versions[0].risk = "medium";
  assert.match(guard(harmless), /action @someone\/search-github@1\.1\.0 is new but is not the action file on main/);
  const claimed = structuredClone(result.doc);
  claimed.actions[0].publisher.github = "someone-else";
  assert.match(guard(claimed), /action @someone\/search-github: the publisher or first publish time is not/);
  const aged = structuredClone(result.doc);
  aged.actions[0].firstPublishedAt = "2026-10-01T00:00:00Z";
  assert.match(guard(aged), /action @someone\/search-github: the publisher or first publish time is not/);

  const again = await planPublish(root, { request: noApi });
  assert.equal(again.actions.length, 1);
  write(root, "index.v3.json", result.doc);
  commitAll(root, "index");
  const settled = await planPublish(root, { request: noApi });
  assert.deepEqual(settled.actions, []);
  assert.deepEqual(settled.errors.filter((error) => error.includes("search-github")), []);

  write(root, FILE, text(action({ version: "1.1.0", platforms: ["macos"] })));
  commitAll(root, "rewrite a listed version");
  assert.match((await planPublish(root, { request: noApi })).errors.join(), /1\.1\.0 is already listed with other content/);
});

test("the index keeps every listed version of an action and drops an action whose file is gone", () => {
  const entry = (version, publishedAt) => listedEntry(action({ version }), "a".repeat(40), { publishedAt, reviewedAt: publishedAt });
  const previous = listedIndex([entry("1.0.0", "2026-11-10T08:00:00Z")]);
  const released = [{ id: ID, publisher: { github: "someone", official: false }, entry: entry("1.2.0", "2026-11-12T08:00:00Z") }];
  const actions = assembleActions({ files: [{ file: FILE, id: ID }], previous, released });
  assert.deepEqual(actions[0].versions.map((item) => item.version), ["1.2.0", "1.0.0"]);
  assert.deepEqual(assembleActions({ files: [], previous, released }), []);
  const fresh = assembleActions({ files: [{ file: "actions/fuyu/json-format.fuyu-action.json", id: "@fuyu/json-format" }], released: [{ id: "@fuyu/json-format", entry: entry("1.0.0", "2026-11-11T00:00:00Z") }] });
  assert.deepEqual(fresh[0].publisher, { github: "TixXin", official: true });
  assert.equal(fresh[0].firstPublishedAt, "2026-11-11T00:00:00Z");

  const { doc } = assembleIndex({ submissions: [], previous, actions: { files: [{ file: FILE, id: ID }], released }, now: Date.parse("2026-11-13T00:00:00Z") });
  assert.equal(doc.actions.length, 1);
  assert.equal(assembleIndex({ submissions: [], previous, now: Date.parse("2026-11-13T00:00:00Z") }).doc.actions, undefined);
});

const HEAD = "h".repeat(40);
const pull = (extra = {}) => ({
  state: "open",
  draft: false,
  user: { login: "Someone" },
  author_association: "COLLABORATOR",
  base: { ref: "main", repo: { default_branch: "main" } },
  head: { sha: HEAD },
  ...extra,
});
const planned = (extra = {}) => ({ id: ID, file: FILE, official: false, version: "1.1.0", previous: { version: "1.0.0", url: "x" }, tier: "green", reasons: [], errors: [], ...extra });
const approval = (extra = {}) => ({
  pull: pull(),
  headSha: HEAD,
  files: [{ filename: FILE, status: "modified" }],
  plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned()] },
  statuses: {},
  ...extra,
});

test("a collaborator's green update of their own action is approved; yellow, red and the rest wait for a person", () => {
  assert.deepEqual(reasonsAgainst(approval()), []);
  const trusted = new Set(["someone"]);
  const cases = {
    yellow: approval({ plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ tier: "yellow" })] } }),
    "yellow, trusted": approval({ trusted, plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ tier: "yellow", previous: null })] } }),
    red: approval({ plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ tier: "red" })] } }),
    "first listing": approval({ files: [{ filename: FILE, status: "added" }], plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ previous: null })] } }),
    "another folder": approval({ files: [{ filename: "actions/other/search-github.fuyu-action.json", status: "modified" }] }),
    "another author's action": approval({ plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ id: "@other/x" })] } }),
    official: approval({ plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [planned({ official: true })] } }),
    "not a collaborator": approval({ pull: pull({ author_association: "NONE" }) }),
    "plan problems": approval({ plan: { mode: "pr", errors: ["bad"], notes: [], builds: [], actions: [planned()] } }),
    "nothing planned": approval({ plan: { mode: "pr", errors: [], notes: [], builds: [], actions: [] } }),
  };
  for (const [label, value] of Object.entries(cases)) assert.notDeepEqual(reasonsAgainst(value), [], label);
});

test("revoked.v3.json may revoke actions, which only grow like entries", () => {
  const revocation = authorKey();
  const trust = { index: [authorKey().key], revocation: [revocation.key] };
  const now = Date.parse("2026-11-15T12:00:00Z");
  const reason = { "zh-CN": "原因", en: "Reason" };
  const signed = (serial, entries, actions) => {
    const body = `${JSON.stringify({ format: 3, serial, generatedAt: "2026-11-15T00:00:00Z", expires: "2026-12-15T00:00:00Z", entries, actions, withdrawn: [] }, null, 2)}\n`;
    return { text: body, signature: JSON.stringify(market.signText(body, revocation.privateKey)) };
  };
  const revoke = (id, level = "disable") => ({ id, name: ID, version: "1.0.0", level, reason });
  const change = (before, after) => revokedChangeProblems({ before: before.text, beforeSignature: before.signature, after: after.text, afterSignature: after.signature, trust, now }).join("\n");
  const first = signed(1, [], [revoke("a1")]);
  assert.deepEqual(revokedChangeProblems({ before: null, after: first.text, afterSignature: first.signature, trust, now }), []);
  assert.equal(change(first, signed(2, [], [revoke("a1"), revoke("a2", "warn")])), "");
  assert.match(change(first, signed(2, [], [])), /entry a1 was dropped/);
  assert.match(change(first, signed(2, [], [revoke("a1", "warn")])), /entry a1 changed/);
  assert.match(change(first, signed(2, [revoke("a1")], [])), /entry a1 changed/);
});
