import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { maintainerConfirmed } from "../../scripts/v3/lib/confirm.mjs";
import { planPublish } from "../../scripts/v3/plan.mjs";
import { DEMO, DEMO_FILE, authorKey, commitAll, initRepo, tempDir, versionLine } from "./helpers.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const HEAD = "e".repeat(40);
const EARLIER = "d".repeat(40);
const REPO = "market/fuyu-plugins";
const NUMBER = 5;
const { privateKey, key } = authorKey();
const other = authorKey();

function write(root, file, value) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), `${JSON.stringify(value, null, 2)}\n`);
}

const by = (login) => (login ? { login } : null);
const commit = (sha, author, committer = author) => ({ sha, author: by(author), committer: by(committer) });
const push = (after, login) => ({ activity_type: "push", after, actor: by(login) });

/** GitHub as it would answer about pull request #5, merged as `merge`. */
function github(merge, { opener = "keeper", mergedBy = "keeper", autoMerge = false, files = [DEMO_FILE], commits = [commit(HEAD, "keeper")], pushes = [push(HEAD, "keeper")], reviews = [], over = {} } = {}) {
  const pull = {
    number: NUMBER,
    user: by(opener),
    merged_by: by(mergedBy),
    auto_merge: autoMerge ? { enabled_by: by(mergedBy) } : null,
    head: { sha: HEAD, ref: "publish/demo", repo: { full_name: REPO } },
    commits: commits.length,
    changed_files: files.length,
    ...over,
  };
  return async (url) => {
    if (url === `/repos/${REPO}/commits/${merge}/pulls`) return { status: 200, body: [{ number: NUMBER, merged_at: "2026-11-12T09:30:00Z" }] };
    if (url === `/repos/${REPO}/pulls/${NUMBER}`) return { status: 200, body: pull };
    if (url.startsWith(`/repos/${REPO}/pulls/${NUMBER}/reviews`)) return { status: 200, body: reviews };
    if (url.startsWith(`/repos/${REPO}/pulls/${NUMBER}/commits`)) return { status: 200, body: commits };
    if (url.startsWith(`/repos/${REPO}/pulls/${NUMBER}/files`)) return { status: 200, body: files.map((filename) => ({ filename })) };
    if (url === `/repos/${REPO}/activity?ref=${encodeURIComponent("refs/heads/publish/demo")}&per_page=100`) return { status: 200, body: pushes };
    if (url.startsWith("/orgs/")) return { status: 404, body: null };
    throw new Error(`unexpected request ${url}`);
  };
}

/** A main branch that lists 1.0.0, then a merge adding 1.1.0 signed by a key nobody vouched for. */
function newKey() {
  const root = initRepo(tempDir());
  const first = versionLine(privateKey, { version: "1.0.0", commit: A });
  write(root, DEMO_FILE, { name: DEMO, authorKeys: [key], versions: [first] });
  write(root, "index.v3.json", { format: 3, serial: 1, plugins: [{ name: DEMO, publisher: { github: "TixXin", official: false }, authorKeys: [key], versions: [{ version: "1.0.0", repository: first.repository, commit: A }] }] });
  commitAll(root, "1.0.0");
  write(root, DEMO_FILE, { name: DEMO, authorKeys: [key, other.key], versions: [first, versionLine(other.privateKey, { version: "1.1.0", commit: B })] });
  return { root, merge: commitAll(root, "1.1.0") };
}

const publish = (root, request) => planPublish(root, { request, repo: REPO, maintainers: new Set(["keeper"]) });
const held = async (fixture, scenario, reason) => {
  const plan = await publish(fixture.root, github(fixture.merge, scenario));
  assert.deepEqual(plan.builds, []);
  assert.match(plan.errors.join("\n"), reason);
};
const listed = async (fixture, scenario) => {
  const plan = await publish(fixture.root, github(fixture.merge, scenario));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.builds.map((build) => build.version), ["1.1.0"]);
};

test("a pull request a maintainer opened confirms only what maintainers committed and pushed to it", async () => {
  const fixture = newKey();
  await listed(fixture, {});
  await listed(fixture, { autoMerge: true });
  await listed(fixture, { commits: [commit(HEAD, "keeper", "web-flow")] });
  await listed(fixture, { commits: [commit(HEAD, null)] });

  await held(fixture, { autoMerge: true, commits: [commit(EARLIER, "keeper"), commit(HEAD, "helper")] }, /e{40} in #5 is by @helper/);
  await held(fixture, { autoMerge: true, commits: [commit(HEAD, "keeper", "helper")] }, /e{40} in #5 is by @helper/);
  await held(fixture, { autoMerge: true, pushes: [push(HEAD, "helper")] }, /@helper pushed e{40} to #5/);
  await held(fixture, { autoMerge: true, commits: [commit(EARLIER, null), commit(HEAD, "keeper")], pushes: [push(HEAD, "keeper"), push(EARLIER, "helper")] }, /@helper pushed d{40} to #5/);
  await held(fixture, { pushes: [] }, /does not show who pushed e{40}/);
  await held(fixture, { over: { commits: 300 } }, /not all commits of #5 could be read/);
  await held(fixture, { over: { head: { sha: HEAD, ref: "gone", repo: null } } }, /does not show who pushed/);
});

test("it confirms only a pull request about that author's submissions", async () => {
  const fixture = newKey();
  await listed(fixture, { files: [DEMO_FILE, "plugins/v3/tixxin/second.json"] });
  await held(fixture, { files: ["plugins/v3/fuyu/clock.json", DEMO_FILE] }, /#5 also changes plugins\/v3\/fuyu\/clock\.json/);
  await held(fixture, { files: ["market/v3/tools.json", DEMO_FILE], autoMerge: true }, /#5 also changes market\/v3\/tools\.json/);
  await held(fixture, { over: { changed_files: 4000 } }, /not all files of #5 could be read/);
});

test("merging by hand confirms the change of the listed repository's owner, not anyone else's", async () => {
  const fixture = newKey();
  const owner = { opener: "TixXin", commits: [commit(HEAD, "TixXin")], pushes: [push(HEAD, "TixXin")] };
  await listed(fixture, owner);
  await held(fixture, { ...owner, autoMerge: true }, /no maintainer opened #5, merged it by hand or approved its last commit/);
  await held(fixture, { ...owner, opener: "helper" }, /@helper opened #5/);
  await held(fixture, { ...owner, pushes: [push(HEAD, "helper")] }, /@helper pushed/);
  await held(fixture, { ...owner, mergedBy: "helper" }, /no maintainer opened #5, merged it by hand/);
});

test("a maintainer's approval of the last commit confirms it whoever wrote it", async () => {
  const fixture = newKey();
  const approval = (login, sha = HEAD, type = "User") => ({ state: "APPROVED", user: { login, type }, commit_id: sha });
  const mixed = { opener: "helper", mergedBy: "helper", files: ["README.md", DEMO_FILE], commits: [commit(HEAD, "helper")], pushes: [push(HEAD, "helper")] };
  await listed(fixture, { ...mixed, reviews: [approval("Keeper")] });
  await held(fixture, { ...mixed, reviews: [approval("keeper", EARLIER)] }, /held back/);
  await held(fixture, { ...mixed, reviews: [approval("helper"), approval("github-actions[bot]", HEAD, "Bot")] }, /held back/);
});

test("the pull request asked about is the one that brought the line as it is now", async () => {
  const { root, merge } = newKey();
  const first = versionLine(privateKey, { version: "1.0.0", commit: A });
  const second = versionLine(other.privateKey, { version: "1.1.0", commit: B });
  write(root, DEMO_FILE, { name: DEMO, authorKeys: [key, other.key], versions: [first] });
  commitAll(root, "remove 1.1.0");
  write(root, DEMO_FILE, { name: DEMO, authorKeys: [key, other.key], versions: [first, second] });
  const again = commitAll(root, "1.1.0 again");
  const asked = [];
  const answer = github(again);
  const request = async (url) => {
    asked.push(url);
    return url.includes(merge) ? github(merge)(url) : answer(url);
  };
  const result = await maintainerConfirmed({ root, file: DEMO_FILE, text: B, repo: REPO, request, maintainers: new Set(["keeper"]) });
  assert.equal(result.ok, true);
  assert.equal(asked.some((url) => url.includes(merge)), false);
});

/** A main branch whose empty index is followed by one merge listing `submission` for the first time. */
function firstListing(file, submission) {
  const root = initRepo(tempDir());
  write(root, "index.v3.json", { format: 3, serial: 1, plugins: [] });
  commitAll(root, "base");
  write(root, file, submission);
  return { root, merge: commitAll(root, "first") };
}

test("a first listing is published when the repository's owner submitted it, else a maintainer must let it in", async () => {
  const line = versionLine(privateKey, { version: "1.1.0", commit: B });
  const fixture = firstListing(DEMO_FILE, { name: DEMO, authorKeys: [key], versions: [line] });
  const owner = { opener: "TixXin", mergedBy: "helper", commits: [commit(HEAD, "TixXin")], pushes: [push(HEAD, "TixXin")] };
  await listed(fixture, owner);
  await listed(fixture, { ...owner, autoMerge: true });
  await listed(fixture, {});
  await held(fixture, { opener: "helper", mergedBy: "helper", commits: [commit(HEAD, "helper")], pushes: [push(HEAD, "helper")] }, /version 1\.1\.0 is held back: it is a first listing not shown to come from the owner of \S+ \(@helper opened #5\)/);
  await held(fixture, { ...owner, pushes: [push(HEAD, "helper")] }, /it is a first listing not shown to come from the owner of \S+ \(@helper pushed/);
});

test("official plugins need no confirmation: their commit is on the protected main", async () => {
  const { root } = firstListing("plugins/v3/fuyu/clock.json", { name: "@fuyu/clock", versions: [{ version: "1.1.0", repository: "https://github.com/TixXin/fuyu", commit: B }] });
  const asked = [];
  const request = async (url) => {
    asked.push(url);
    if (url.includes("/rules/")) return { status: 200, body: [{ type: "pull_request" }, { type: "non_fast_forward" }] };
    if (url.includes("/compare/")) return { status: 200, body: { status: "ahead" } };
    throw new Error(`unexpected request ${url}`);
  };
  const plan = await planPublish(root, { request, repo: REPO });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.builds.map((build) => build.name), ["@fuyu/clock"]);
  assert.equal(asked.every((url) => url.startsWith("/repos/TixXin/fuyu/")), true);
});

test("when publishing, a listed maintainer counts only once the repository's owner let the name in", async () => {
  const { root, merge } = newKey();
  write(root, "market/v3/maintainers.json", { maintainers: ["helper", "market"] });
  const added = commitAll(root, "maintainers");
  const byHelper = { opener: "helper", mergedBy: "helper", commits: [commit(HEAD, "helper")], pushes: [push(HEAD, "helper")] };
  const plan = (list) => {
    const aboutLine = github(merge, byHelper);
    const aboutList = github(added, { files: ["market/v3/maintainers.json"], ...list });
    let current = aboutLine;
    return planPublish(root, {
      repo: REPO,
      request: async (url) => {
        if (url.endsWith("/pulls")) current = url.includes(added) ? aboutList : aboutLine;
        return current(url);
      },
    });
  };
  const self = await plan(byHelper);
  assert.match(self.errors.join("\n"), /maintainers\.json: @helper does not count as a maintainer/);
  assert.doesNotMatch(self.errors.join("\n"), /@market does not count/);
  assert.deepEqual(self.builds, []);

  const owner = await plan({ opener: "market", mergedBy: "market", commits: [commit(HEAD, "market")], pushes: [push(HEAD, "market")] });
  assert.deepEqual(owner.errors, []);
  assert.deepEqual(owner.builds.map((build) => build.version), ["1.1.0"]);
});
