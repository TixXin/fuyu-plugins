import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OFFICIAL_REPOSITORY, compareSubmissions, fileFor, submissionProblems } from "../../scripts/v4/lib/submission.mjs";
import { submissionAfter } from "../../scripts/v4/official.mjs";
import { planPublish, planPullRequest } from "../../scripts/v4/plan.mjs";
import { commitAll, initRepo } from "../v3/helpers.mjs";

const COMMIT = "a".repeat(40);
const NOTES = { "zh-CN": "第一版", en: "First version" };
const NAME = "@fuyu/agents";
const FILE = "plugins/v4/fuyu/agents.json";
const MAINTAINERS = new Set(["tixxin"]);
const made = (change = {}, line = {}) => ({
  name: NAME,
  path: "src/fuyu/plugins/agents",
  versions: [{ version: "0.1.0", runtime: "rust", repository: OFFICIAL_REPOSITORY, commit: COMMIT, notes: NOTES, ...line }],
  ...change,
});

const github = (status, rules = ["pull_request", "non_fast_forward"]) => async (url) =>
  url.includes("/rules/branches/") ? { status: 200, body: rules.map((type) => ({ type })) } : { status: 200, body: { status } };

const folder = () => mkdtempSync(path.join(os.tmpdir(), "fuyu-v4-official-"));
function put(root, submission, file = FILE) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), JSON.stringify(submission));
}

function market(submission) {
  const root = folder();
  writeFileSync(path.join(root, "index.v4.json"), JSON.stringify({ plugins: [] }));
  put(root, submission);
  return root;
}

function pullRequest(submission) {
  const root = initRepo(folder());
  writeFileSync(path.join(root, "README.md"), "market");
  const base = commitAll(root, "base");
  put(root, submission);
  commitAll(root, "submit");
  return { root, base };
}

test("an official submission needs no signature, only the place it comes from", () => {
  assert.equal(fileFor(NAME), FILE);
  assert.deepEqual(submissionProblems(made(), FILE), []);
  const wrong = [
    made({}, { repository: "https://github.com/someone/fuyu" }),
    made({}, { commit: "main" }),
    made({}, { notes: undefined }),
    made({}, { authorSignature: { keyId: "x", signature: "y" } }),
    made({ authorKeys: [] }),
    made({ path: "src/fuyu/app" }),
    made({ path: undefined }),
  ];
  for (const one of wrong) assert.notDeepEqual(submissionProblems(one, FILE), [], JSON.stringify(one));
});

test("another scope cannot pass for an official one", () => {
  const theirs = { ...made(), name: "@someone/agents" };
  assert.ok(submissionProblems(theirs, fileFor(theirs.name)).some((problem) => problem.includes("authorKeys")));
  assert.ok(submissionProblems(made(), "plugins/v4/someone/agents.json").length > 0);
});

test("a listed official version cannot change", () => {
  const moved = made({}, { commit: "b".repeat(40) });
  assert.equal(compareSubmissions(made(), moved, { maintainer: true }).errors.length, 1);
});

test("only a maintainer may submit one, and its commit must be on the protected main", async () => {
  const { root, base } = pullRequest(made());
  const plan = (author, request) => planPullRequest(root, { base, author, association: "NONE", request, maintainers: MAINTAINERS });
  const good = await plan("TixXin", github("ahead"));
  assert.deepEqual(good.errors, []);
  assert.equal(good.builds.length, 1);
  assert.equal(good.builds[0].official, true);
  assert.equal(good.builds[0].authorKeys, undefined);
  assert.ok((await plan("someone", github("ahead"))).errors.some((error) => error.includes("only maintainers")));
  assert.ok((await plan("TixXin", github("diverged"))).errors.some((error) => error.includes("not in the history")));
  assert.ok((await plan("TixXin", github("ahead", []))).errors.some((error) => error.includes("not protected")));
});

test("publishing asks again whether the commit is on the protected main", async () => {
  const root = market(made());
  const publish = (request) => planPublish(root, { request, repo: "TixXin/fuyu-plugins", maintainers: MAINTAINERS });
  assert.equal((await publish(github("identical"))).builds.length, 1);
  const refused = await publish(github("diverged"));
  assert.equal(refused.builds.length, 0);
  assert.equal(refused.errors.length, 1);
});

test("a new version is added beside the old ones", () => {
  const next = submissionAfter(made(), { name: NAME, folder: "src/fuyu/plugins/agents", version: "0.2.0", runtime: "rust", commit: "c".repeat(40), notes: NOTES });
  assert.deepEqual(next.versions.map((line) => line.version), ["0.1.0", "0.2.0"]);
  assert.deepEqual(submissionProblems(next, FILE), []);
  assert.throws(() => submissionAfter(next, { name: NAME, version: "0.2.0" }), /already submitted/);
});
