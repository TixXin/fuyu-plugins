import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkToolsPin } from "../../scripts/v3/check-tools.mjs";
import { onProtectedMain } from "../../scripts/v3/lib/official.mjs";
import { toolsPin } from "../../scripts/v3/lib/tools.mjs";
import { authorChange, planPublish, planPullRequest } from "../../scripts/v3/plan.mjs";
import { DEMO, DEMO_FILE, DEMO_REPO, authorKey, commitAll, initRepo, market, run, tempDir, versionLine } from "./helpers.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const { privateKey, key } = authorKey();
const submission = (versions) => ({ name: DEMO, authorKeys: [key], versions });

function write(root, file, value) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

/** A market checkout whose main holds `before`; returns { root, base } with HEAD on a branch. */
function market_(before = {}) {
  const root = initRepo(tempDir());
  write(root, "README.md", "market\n");
  for (const [file, value] of Object.entries(before)) write(root, file, value);
  const base = commitAll(root, "base");
  run("git", ["switch", "-q", "-c", "pr"], root);
  return { root, base };
}

const noApi = async (url) => {
  throw new Error(`unexpected request ${url}`);
};

test("a new version in a pull request is planned against the last listed one", async () => {
  const { root, base } = market_({ [DEMO_FILE]: submission([versionLine(privateKey, { version: "1.0.0", commit: A })]) });
  write(root, DEMO_FILE, submission([versionLine(privateKey, { version: "1.0.0", commit: A }), versionLine(privateKey, { version: "1.1.0", commit: B })]));
  commitAll(root, "1.1.0");
  const plan = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.builds.length, 1);
  assert.equal(plan.builds[0].version, "1.1.0");
  assert.equal(plan.builds[0].previous.commit, A);
});

test("versions added together are each compared with the one before, as islands would update", async () => {
  const { root, base } = market_();
  write(root, DEMO_FILE, submission([versionLine(privateKey, { version: "1.0.0", commit: A }), versionLine(privateKey, { version: "1.1.0", commit: B })]));
  commitAll(root, "two versions");
  const plan = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.deepEqual(
    plan.builds.map((build) => [build.version, build.previous?.version ?? null]),
    [
      ["1.0.0", null],
      ["1.1.0", "1.0.0"],
    ],
  );
});

test("someone who does not own the repository cannot submit it, nor put a file elsewhere", async () => {
  const { root, base } = market_();
  write(root, DEMO_FILE, submission([versionLine(privateKey, { version: "1.0.0", commit: A })]));
  write(root, "plugins/v3/stray.json", "{}");
  commitAll(root, "submit");
  const request = async (url) => (url === "/orgs/TixXin/public_members/mallory" ? { status: 404, body: null } : noApi(url));
  const plan = await planPullRequest(root, { base, author: "mallory", association: "NONE", request });
  assert.match(plan.errors.join("\n"), /@mallory must own https:\/\/github\.com\/TixXin\/fuyu-plugins/);
  assert.match(plan.errors.join("\n"), /plugins\/v3\/stray\.json: submissions go in/);
  assert.equal(plan.builds.length, 0);
});

test("an official version must be on TixXin/fuyu's protected main, and only maintainers submit one", async () => {
  const official = { name: "@fuyu/clock", versions: [{ version: "1.0.0", repository: "https://github.com/TixXin/fuyu", commit: C }] };
  const { root, base } = market_();
  write(root, "plugins/v3/fuyu/clock.json", official);
  commitAll(root, "official");
  const rules = { status: 200, body: [{ type: "pull_request" }, { type: "non_fast_forward" }] };
  const onMain = async (url) => (url.includes("/rules/") ? rules : { status: 200, body: { status: "ahead" } });
  const offMain = async (url) => (url.includes("/rules/") ? rules : { status: 200, body: { status: "diverged" } });
  assert.deepEqual((await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: onMain })).errors, []);
  assert.match((await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: offMain })).errors.join(), /not in the history/);
  assert.match((await planPullRequest(root, { base, author: "someone", association: "NONE", request: onMain })).errors.join(), /only maintainers may submit official/);
});

test("the protected-main check needs both the rules and the history", async () => {
  const ok = { status: 200, body: { status: "identical" } };
  const unprotected = async (url) => (url.includes("/rules/") ? { status: 200, body: [{ type: "deletion" }] } : ok);
  assert.match((await onProtectedMain(A, "https://github.com/TixXin/fuyu", { request: unprotected })).reason, /not protected/);
  const missing = async (url) => (url.includes("/rules/") ? { status: 200, body: [{ type: "pull_request" }, { type: "non_fast_forward" }] } : { status: 404, body: null });
  assert.match((await onProtectedMain(A, "https://github.com/TixXin/fuyu", { request: missing })).reason, /not a commit/);
});

test("publishing plans what the index lacks, with the time the version reached main as its review time", async () => {
  const root = initRepo(tempDir());
  write(root, DEMO_FILE, submission([versionLine(privateKey, { version: "1.0.0", commit: A })]));
  commitAll(root, "1.0.0", "2026-11-10T08:00:00Z");
  write(root, DEMO_FILE, submission([versionLine(privateKey, { version: "1.0.0", commit: A }), versionLine(privateKey, { version: "1.1.0", commit: B })]));
  commitAll(root, "1.1.0", "2026-11-12T09:30:00Z");
  const repo = "TixXin/fuyu-plugins";
  const ownerPull = { number: 5, merged_at: "2026-11-12T09:30:00Z", user: { login: "TixXin" }, head: { sha: C, ref: "publish/demo", repo: { full_name: repo } }, commits: 1, changed_files: 1 };
  const request = async (url) => {
    if (/\/commits\/[0-9a-f]{40}\/pulls$/.test(url)) return { status: 200, body: [ownerPull] };
    if (url === `/repos/${repo}/pulls/5`) return { status: 200, body: ownerPull };
    if (url.includes("/pulls/5/files")) return { status: 200, body: [{ filename: DEMO_FILE }] };
    if (url.includes("/pulls/5/commits")) return { status: 200, body: [{ sha: C, author: { login: "TixXin" }, committer: { login: "TixXin" } }] };
    if (url.includes("/activity?")) return { status: 200, body: [{ after: C, actor: { login: "TixXin" } }] };
    return noApi(url);
  };
  const plan = await planPublish(root, { request, repo, now: Date.parse("2026-11-15T00:00:00Z") });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(
    plan.builds.map((build) => [build.version, build.reviewedAt, build.previous?.version ?? null]),
    [
      ["1.0.0", "2026-11-10T08:00:00Z", null],
      ["1.1.0", "2026-11-12T09:30:00Z", null],
    ],
  );
  assert.equal(market.FORMAT, 3);
});

const D = "d".repeat(40);
const TOOLS_PIN = (over = {}) => ({ repository: "https://github.com/TixXin/fuyu", commit: D, pnpm: "11.9.0", ...over });
const RULES = { status: 200, body: [{ type: "pull_request" }, { type: "non_fast_forward" }] };
const github = (status) => async (url) => (url.includes("/rules/") ? RULES : { status: 200, body: { status } });

test("collaborators are not maintainers: only the owner and market/v3/maintainers.json on the base are", async () => {
  const mallory = authorKey();
  const listed = submission([versionLine(privateKey, { version: "1.0.0", commit: A })]);
  const { root, base } = market_({ [DEMO_FILE]: listed, "market/v3/maintainers.json": { maintainers: ["helper"] } });
  write(root, DEMO_FILE, { ...listed, authorKeys: [key, mallory.key] });
  write(root, "market/v3/maintainers.json", { maintainers: ["helper", "mallory"] });
  commitAll(root, "a key for someone else's plugin");
  const request = async (url) => (url === "/orgs/TixXin/public_members/mallory" ? { status: 404, body: null } : noApi(url));
  const collaborator = await planPullRequest(root, { base, author: "mallory", association: "COLLABORATOR", request });
  assert.match(collaborator.errors.join("\n"), /@mallory must own https:\/\/github\.com\/TixXin\/fuyu-plugins/);
  assert.match(collaborator.errors.join("\n"), /market\/v3\/maintainers\.json: only maintainers may change the market's settings/);

  const helper = await planPullRequest(root, { base, author: "Helper", association: "COLLABORATOR", request: noApi });
  assert.deepEqual(helper.errors, []);
  const owner = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: noApi });
  assert.deepEqual(owner.errors, []);
});

test("only maintainers mark a version urgent or touch an official plugin", async () => {
  const urgent = { reason: { "zh-CN": "急", en: "urgent" } };
  const { root, base } = market_({ [DEMO_FILE]: submission([versionLine(privateKey, { version: "1.0.0", commit: A })]), "plugins/v3/fuyu/clock.json": { name: "@fuyu/clock", versions: [{ version: "1.0.0", repository: "https://github.com/TixXin/fuyu", commit: C }] } });
  write(root, DEMO_FILE, submission([{ ...versionLine(privateKey, { version: "1.0.0", commit: A }), urgent }]));
  write(root, "plugins/v3/fuyu/clock.json", { name: "@fuyu/clock", path: "elsewhere", versions: [{ version: "1.0.0", repository: "https://github.com/TixXin/fuyu", commit: C }] });
  commitAll(root, "urgent");
  const errors = (await planPullRequest(root, { base, author: "TixXin", association: "COLLABORATOR", request: noApi, maintainers: new Set() })).errors.join("\n");
  assert.match(errors, /only maintainers may mark a version urgent/);
  assert.match(errors, /clock\.json: only maintainers may submit official plugins or change them/);
  assert.deepEqual((await planPullRequest(root, { base, author: "tixxin", association: "COLLABORATOR", request: noApi, maintainers: new Set(["tixxin"]) })).errors, []);
});

test("the tools pin must name TixXin/fuyu at a commit on its protected main", async () => {
  const { root, base } = market_({ "market/v3/tools.json": TOOLS_PIN() });
  write(root, "market/v3/tools.json", TOOLS_PIN({ commit: C }));
  commitAll(root, "tools");
  const onMain = await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: github("ahead") });
  assert.deepEqual(onMain.errors, []);
  assert.match(JSON.stringify(onMain.notes), /tools move to c{40}/);
  assert.match((await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: github("diverged") })).errors.join(), /not in the history/);
  assert.match((await planPullRequest(root, { base, author: "someone", association: "COLLABORATOR", request: github("ahead") })).errors.join(), /only maintainers may change the market's settings/);
  write(root, "market/v3/tools.json", TOOLS_PIN({ repository: "https://github.com/Mallory/fuyu", commit: C }));
  commitAll(root, "fork");
  assert.match((await planPullRequest(root, { base, author: "TixXin", association: "OWNER", request: github("ahead") })).errors.join(), /"repository" must be https:\/\/github\.com\/TixXin\/fuyu/);

  assert.equal((await checkToolsPin({ text: JSON.stringify(TOOLS_PIN()), request: github("identical") })).ok, true);
  assert.match((await checkToolsPin({ text: JSON.stringify(TOOLS_PIN()), request: github("diverged") })).reason, /not in the history/);
  assert.throws(() => toolsPin(undefined, JSON.stringify(TOOLS_PIN({ repository: "https://github.com/TixXin/fuyu-fork" }))), /must be https:\/\/github\.com\/TixXin\/fuyu/);
});

/** A main branch whose index lists 1.0.0 signed with `key`, then a merge adding `line`; returns { root, merge }. */
function listedThenAdded(line, keys) {
  const root = initRepo(tempDir());
  const first = versionLine(privateKey, { version: "1.0.0", commit: A });
  write(root, DEMO_FILE, submission([first]));
  write(root, "index.v3.json", { format: 3, serial: 1, plugins: [{ name: DEMO, publisher: { github: "TixXin", official: false }, authorKeys: [key], versions: [{ version: "1.0.0", repository: first.repository, commit: A }] }] });
  commitAll(root, "1.0.0", "2026-11-10T08:00:00Z");
  write(root, DEMO_FILE, { name: DEMO, authorKeys: keys, versions: [first, line] });
  const merge = commitAll(root, "1.1.0", "2026-11-12T09:30:00Z");
  return { root, merge };
}

test("publishing holds back a version signed by a key the listed versions do not vouch for, until a maintainer let it in", async () => {
  const other = authorKey();
  const line = versionLine(other.privateKey, { version: "1.1.0", commit: B });
  const { root, merge } = listedThenAdded(line, [key, other.key]);
  const maintainers = new Set(["tixxin"]);
  const repo = "TixXin/fuyu-plugins";
  const merged = (pull, reviews = []) => async (url) => {
    if (url === `/repos/${repo}/commits/${merge}/pulls`) return { status: 200, body: [{ number: 5, merged_at: "2026-11-12T09:30:00Z" }] };
    if (url === `/repos/${repo}/pulls/5`) return { status: 200, body: { number: 5, head: { sha: "e".repeat(40) }, ...pull } };
    if (url.startsWith(`/repos/${repo}/pulls/5/reviews`)) return { status: 200, body: reviews };
    return noApi(url);
  };
  const plan = (request) => planPublish(root, { request, repo, maintainers, now: Date.parse("2026-11-15T00:00:00Z") });
  const selfMerged = { user: { login: "mallory" }, merged_by: { login: "mallory" } };
  const bot = { user: { login: "github-actions[bot]", type: "Bot" }, state: "APPROVED", commit_id: "e".repeat(40) };
  const collaborator = { user: { login: "helper", type: "User" }, state: "APPROVED", commit_id: "e".repeat(40) };

  const held = await plan(merged(selfMerged, [bot, collaborator]));
  assert.match(held.errors.join(), /version 1\.1\.0 is held back: it is signed by key .*no maintainer opened #5, merged it by hand or approved its last commit/);
  assert.deepEqual(held.builds, []);

  const stale = await plan(merged(selfMerged, [{ ...collaborator, user: { login: "tixxin", type: "User" }, commit_id: "f".repeat(40) }]));
  assert.deepEqual(stale.builds, []);

  const approved = await plan(merged(selfMerged, [{ ...collaborator, user: { login: "TixXin", type: "User" } }]));
  assert.deepEqual(approved.errors, []);
  assert.deepEqual(approved.builds.map((build) => build.version), ["1.1.0"]);
  assert.match(JSON.stringify(approved.notes), /let through by @TixXin \(approved #5\)/);
});

test("a key endorsed by a listed key and the same repository need no maintainer when publishing", async () => {
  const next = authorKey();
  const endorsed = market.endorseKey(DEMO, next.key, privateKey);
  const { root } = listedThenAdded(versionLine(next.privateKey, { version: "1.1.0", commit: B }), [key, endorsed]);
  const plan = await planPublish(root, { request: noApi, repo: "TixXin/fuyu-plugins", maintainers: new Set(), now: Date.parse("2026-11-15T00:00:00Z") });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.builds.map((build) => build.version), ["1.1.0"]);

  const moved = versionLine(privateKey, { version: "1.1.0", repository: "https://github.com/TixXin/elsewhere", commit: B });
  assert.match(authorChange(submission([moved]), moved, { authorKeys: [key], versions: [{ version: "1.0.0", repository: DEMO_REPO }] }), /comes from https:\/\/github\.com\/TixXin\/elsewhere/);
  assert.equal(authorChange(submission([moved]), versionLine(privateKey, { version: "1.1.0", commit: B }), { authorKeys: [key], versions: [{ version: "1.0.0", repository: DEMO_REPO }] }), null);
});
