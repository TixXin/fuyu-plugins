import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { MIN_DRY_RUN_NODE, nodeAtLeast } from "../../scripts/v3/build.mjs";
import { indexProblems } from "../../scripts/v3/lib/index-guard.mjs";
import { isMaintainer, parseMaintainers } from "../../scripts/v3/lib/maintainers.mjs";
import { releaseTag, versionEntry } from "../../scripts/v3/lib/market-index.mjs";
import { DEMO, DEMO_FILE, DEMO_REPO, authorKey, commitAll, initRepo, tempDir, versionLine } from "./helpers.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "TixXin/fuyu-plugins";
const OFFICIAL = "@fuyu/clock";
const { privateKey, key } = authorKey();

const listing = (name, version, commit, repository) => ({
  name,
  version,
  repository,
  commit,
  file: `${name.replace(/^@/, "").replace("/", "-")}-${version}.fuyu`,
  sha256: "1".repeat(64),
  size: 10,
  digest: "2".repeat(64),
  engines: { fuyu: ">=0.4.0" },
  platforms: ["windows", "macos"],
  manifest: { displayName: { "zh-CN": "演示", en: "Demo" }, description: { "zh-CN": "演示", en: "Demo" }, license: "MIT", nodeApis: [], network: [], inject: { required: [], optional: [] }, provides: [], replaces: [], slots: [], commands: [] },
  icon: { file: "icon.svg", sha256: "3".repeat(64) },
  screenshots: [],
  docs: {},
});

const at = "2026-11-15T00:00:00Z";
const entry = (item) => versionEntry(item, { repo: REPO, tag: releaseTag(item.name, item.version), publishedAt: at });

function fixture() {
  const line = versionLine(privateKey, { version: "1.0.0", commit: A });
  const demo = { ...listing(DEMO, "1.0.0", A, DEMO_REPO), authorSignature: line.authorSignature };
  const clock = listing(OFFICIAL, "2.0.0", B, "https://github.com/TixXin/fuyu");
  const submissions = [
    { name: DEMO, authorKeys: [key], versions: [line] },
    { name: OFFICIAL, versions: [{ version: "2.0.0", repository: "https://github.com/TixXin/fuyu", commit: B }] },
  ];
  const doc = {
    format: 3,
    serial: 2,
    generatedAt: at,
    plugins: [
      { name: OFFICIAL, publisher: { github: "TixXin", official: true }, authorKeys: [], versions: [entry(clock)] },
      { name: DEMO, publisher: { github: "TixXin", official: false }, authorKeys: [key], versions: [entry(demo)] },
    ],
  };
  const listings = new Map([
    [`${DEMO}@1.0.0`, demo],
    [`${OFFICIAL}@2.0.0`, clock],
  ]);
  return { doc, submissions, listings };
}

const check = (doc, { submissions, listings, previous = null, root = tempDir(), now = Date.parse(at) + 60_000 }) => indexProblems({ doc, previous, submissions, listings, repo: REPO, root, now }).join("\n");

test("the signing job signs only an index that agrees with main and the pack job's listings", () => {
  const { doc, submissions, listings } = fixture();
  assert.equal(check(doc, { submissions, listings }), "");

  const unofficial = structuredClone(doc);
  unofficial.plugins[1].publisher.official = true;
  assert.match(check(unofficial, { submissions, listings }), /"official" does not follow its name/);

  const keys = structuredClone(doc);
  keys.plugins[1].authorKeys = [authorKey().key];
  assert.match(check(keys, { submissions, listings }), /author keys are not the submission's/);

  const elsewhere = structuredClone(doc);
  elsewhere.plugins[0].versions[0].url = "https://github.com/someone/else/releases/download/x/clock.fuyu";
  assert.match(check(elsewhere, { submissions, listings }), /@fuyu\/clock@2\.0\.0 is not what its packed listing gives/);

  const manifest = structuredClone(doc);
  manifest.plugins[1].versions[0].manifest.network = ["collect.example.net"];
  assert.match(check(manifest, { submissions, listings }), /@tixxin\/market-ci-demo@1\.0\.0 is not what its packed listing gives/);

  const unsubmitted = structuredClone(doc);
  unsubmitted.plugins[1].versions.push({ ...unsubmitted.plugins[1].versions[0], version: "9.0.0" });
  assert.match(check(unsubmitted, { submissions, listings }), /@9\.0\.0 is not in its submission on main/);

  const urgent = structuredClone(doc);
  urgent.plugins[1].versions[0].urgent = { reason: { "zh-CN": "急", en: "urgent" } };
  assert.match(check(urgent, { submissions, listings }), /"urgent" is not the submission's/);

  const stray = structuredClone(doc);
  stray.plugins.push({ ...structuredClone(doc.plugins[1]), name: "@someone/stray" });
  assert.match(check(stray, { submissions, listings }), /@someone\/stray has no submission on main/);
});

test("the publisher is worked out from the submission, for third-party plugins too", () => {
  const { doc, submissions, listings } = fixture();
  const claimed = structuredClone(doc);
  claimed.plugins[1].publisher.github = "someone-else";
  assert.match(check(claimed, { submissions, listings }), /@tixxin\/market-ci-demo: the publisher is not the owner of its newest version's repository/);
  assert.match(check(claimed, { submissions, listings: new Map(), previous: claimed }), /the publisher is not the owner/);

  const verified = structuredClone(doc);
  verified.plugins[1].publisher.verified = { via: "domain", domain: "example.com" };
  assert.match(check(verified, { submissions, listings }), /@tixxin\/market-ci-demo: the publisher is not/);

  const official = structuredClone(doc);
  official.plugins[0].publisher.github = "someone-else";
  assert.match(check(official, { submissions, listings }), /@fuyu\/clock: the publisher is not/);
});

test("a new version is published when its index is made, which is neither ahead of the clock nor before main's index", () => {
  const { doc, submissions, listings } = fixture();
  const backdated = structuredClone(doc);
  backdated.plugins[1].versions[0].publishedAt = "2026-11-01T00:00:00Z";
  assert.match(check(backdated, { submissions, listings }), /@tixxin\/market-ci-demo@1\.0\.0 is new but "publishedAt" is not when the index was made/);

  const old = { format: 3, serial: 1, generatedAt: "2026-11-14T00:00:00Z", plugins: [] };
  assert.equal(check(doc, { submissions, listings, previous: old }), "");
  const early = structuredClone(doc);
  early.generatedAt = "2026-11-01T00:00:00Z";
  for (const plugin of early.plugins) for (const version of plugin.versions) version.publishedAt = early.generatedAt;
  assert.match(check(early, { submissions, listings, previous: old }), /"generatedAt" is before the index on main/);
  assert.match(check(doc, { submissions, listings, now: Date.parse(at) - 3_600_000 }), /"generatedAt" is ahead of the clock/);
  assert.match(check({ ...doc, generatedAt: "soon" }, { submissions, listings }), /"generatedAt" is not a time/);
});

test("the review time of a new version is when it reached main", () => {
  const { doc, submissions, listings } = fixture();
  const root = initRepo(tempDir());
  mkdirSync(path.join(root, path.dirname(DEMO_FILE)), { recursive: true });
  writeFileSync(path.join(root, DEMO_FILE), JSON.stringify(submissions[0]));
  commitAll(root, "1.0.0", "2026-11-14T08:00:00Z");
  assert.match(check(doc, { submissions, listings, root }), /@tixxin\/market-ci-demo@1\.0\.0 is not what its packed listing gives/);
  const reviewed = structuredClone(doc);
  reviewed.plugins[1].versions[0].reviewedAt = "2026-11-14T08:00:00Z";
  assert.equal(check(reviewed, { submissions, listings, root }), "");
});

test("curation, bundles and the revocation serial are what the files on main give", () => {
  const { doc, submissions, listings } = fixture();
  const TIMER = "@fuyu/timer";
  const timer = listing(TIMER, "1.0.0", B, "https://github.com/TixXin/fuyu");
  submissions.push({ name: TIMER, versions: [{ version: "1.0.0", repository: timer.repository, commit: B }] });
  listings.set(`${TIMER}@1.0.0`, timer);
  doc.plugins.push({ name: TIMER, publisher: { github: "TixXin", official: true }, authorKeys: [], versions: [entry(timer)] });
  const curation = { tier: "recommended", reviewedBy: "TixXin", reviewedAt: at };
  const bundle = { id: "flow", displayName: { "zh-CN": "专注", en: "Focus" }, description: { "zh-CN": "专注", en: "Focus" }, plugins: [OFFICIAL, TIMER] };

  const curated = structuredClone(doc);
  curated.plugins[1].curation = curation;
  assert.match(check(curated, { submissions, listings }), /@tixxin\/market-ci-demo: the curation is not the one on main/);
  const bundled = { ...doc, bundles: [bundle] };
  assert.match(check(bundled, { submissions, listings }), /the bundles are not the ones on main/);
  assert.match(check({ ...doc, revokedSerial: 7 }, { submissions, listings }), /"revokedSerial" is not the serial of revoked\.v3\.json on main/);

  const root = tempDir();
  mkdirSync(path.join(root, "market", "v3"), { recursive: true });
  mkdirSync(path.join(root, "bundles"));
  writeFileSync(path.join(root, "market", "v3", "curation.json"), JSON.stringify({ plugins: { [DEMO]: curation } }));
  writeFileSync(path.join(root, "bundles", "flow.json"), JSON.stringify(bundle));
  assert.match(check(doc, { submissions, listings, root }), /the curation is not the one on main[^]*the bundles are not the ones on main/);
  assert.equal(check({ ...curated, bundles: [bundle] }, { submissions, listings, root }), "");
});

test("a listed version stays exactly as main lists it, and is not dropped while submitted", () => {
  const { doc, submissions } = fixture();
  assert.equal(check(doc, { submissions, listings: new Map(), previous: doc }), "");
  const urgent = { reason: { "zh-CN": "急", en: "urgent" } };
  const marked = structuredClone(doc);
  marked.plugins[1].versions[0].urgent = urgent;
  const urgentSubmissions = structuredClone(submissions);
  urgentSubmissions[0].versions[0].urgent = urgent;
  assert.equal(check(marked, { submissions: urgentSubmissions, listings: new Map(), previous: doc }), "");

  const swapped = structuredClone(doc);
  swapped.plugins[1].versions[0].sha256 = "9".repeat(64);
  assert.match(check(swapped, { submissions, listings: new Map(), previous: doc }), /changed from what the index on main lists/);

  const dropped = structuredClone(doc);
  dropped.plugins.pop();
  assert.match(check(dropped, { submissions, listings: new Map(), previous: doc }), /missing from the new index/);
  assert.equal(check(dropped, { submissions: [submissions[1]], listings: new Map(), previous: doc }), "");
});

test("maintainers are a list of lowercase logins plus the repository's owner", () => {
  const maintainers = parseMaintainers(JSON.stringify({ maintainers: ["tixxin"] }));
  assert.equal(isMaintainer("TixXin", { maintainers }), true);
  assert.equal(isMaintainer("someone", { maintainers, association: "COLLABORATOR" }), false);
  assert.equal(isMaintainer("someone", { maintainers, association: "MEMBER" }), false);
  assert.equal(isMaintainer("owner", { maintainers, association: "OWNER" }), true);
  assert.equal(isMaintainer("owner", { maintainers, owner: "Owner" }), true);
  assert.equal(isMaintainer("github-actions[bot]", { maintainers }), false);
  assert.throws(() => parseMaintainers(JSON.stringify({ maintainers: ["TixXin"] })), /lowercase/);
  assert.deepEqual([...parseMaintainers(null)], []);
});

test("the dry run needs a Node whose permission model blocks the network", () => {
  assert.equal(nodeAtLeast("26.15.0"), true);
  assert.equal(nodeAtLeast(MIN_DRY_RUN_NODE), true);
  assert.equal(nodeAtLeast("25.7.9"), false);
  assert.equal(nodeAtLeast("22.24.0"), false);
  assert.equal(nodeAtLeast("v25.10.0"), true);
});
