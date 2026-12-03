import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildVersion } from "../../scripts/v3/build.mjs";
import { releaseTag, versionEntry } from "../../scripts/v3/lib/market-index.mjs";
import { verifiedFiles } from "../../scripts/v3/release.mjs";
import { loadCli, toolsDir } from "../../scripts/v3/lib/tools.mjs";
import { DEMO, DEMO_REPO, authorKey, makeMirror, market, tempDir, versionLine } from "./helpers.mjs";

const installed = existsSync(path.join(toolsDir(), "packages", "plugin-cli", "node_modules", "esbuild"));
const withTry = installed && typeof (await loadCli()).tryPackage === "function";
const skip = withTry ? false : 'run "npm run tools -- --install" with tools that have tryPackage first';

test("a version with an island part and shots/sample.ts gets a try package that is released and indexed with the version", { skip, timeout: 180_000 }, async () => {
  const mirror = makeMirror();
  process.env.FUYU_MARKET_GIT_MIRROR = mirror.url;
  try {
    const commit = mirror.commit("demo-try-1.0.0");
    const { privateKey } = authorKey();
    const out = tempDir();
    const status = await buildVersion({ id: "t0", name: DEMO, repository: DEMO_REPO, path: "", official: false, ...versionLine(privateKey, { version: "1.0.0", commit }), previous: null }, { out, work: tempDir() });
    assert.equal(status.ok, true, status.error);
    const dir = path.join(out, "t0");
    const listing = JSON.parse(readFileSync(path.join(dir, "listing.json"), "utf8"));
    assert.deepEqual(Object.fromEntries(Object.entries(listing.try).map(([key, item]) => [key, item.file])), {
      page: "tixxin-market-ci-demo-1.0.0.try-page.html",
      script: "tixxin-market-ci-demo-1.0.0.try.js",
      style: "tixxin-market-ci-demo-1.0.0.try.css",
    });
    const page = readFileSync(path.join(dir, listing.try.page.file), "utf8");
    assert.match(page, /<script src="\.\/try\.js"><\/script>/);
    assert.doesNotMatch(page.replace(/<script src="[^"]+"><\/script>/g, ""), /<script|<style| on[a-z]+=/i, "the page carries no inline code");
    assert.ok(listing.try.script.size > 1000);
    assert.equal(verifiedFiles(dir, listing).length, 5);

    const tag = releaseTag(DEMO, "1.0.0");
    const entry = versionEntry(listing, { repo: "TixXin/fuyu-plugins", tag, publishedAt: "2026-12-03T00:00:00Z" });
    assert.deepEqual(entry.try.style, { url: `https://github.com/TixXin/fuyu-plugins/releases/download/${tag}/tixxin-market-ci-demo-1.0.0.try.css`, sha256: listing.try.style.sha256, size: listing.try.style.size });

    writeFileSync(path.join(dir, listing.try.script.file), "fetch('https://evil.example')");
    assert.throws(() => verifiedFiles(dir, listing), /does not match its listed hash/);
  } finally {
    delete process.env.FUYU_MARKET_GIT_MIRROR;
  }
});

test("a version without an island part gets no try package, and its index entry has no try field", { skip, timeout: 180_000 }, async () => {
  const mirror = makeMirror();
  process.env.FUYU_MARKET_GIT_MIRROR = mirror.url;
  try {
    const commit = mirror.commit("demo-1.0.0");
    const { privateKey } = authorKey();
    const out = tempDir();
    const status = await buildVersion({ id: "h0", name: DEMO, repository: DEMO_REPO, path: "", official: false, ...versionLine(privateKey, { version: "1.0.0", commit }), previous: null }, { out, work: tempDir() });
    assert.equal(status.ok, true, status.error);
    const listing = JSON.parse(readFileSync(path.join(out, "h0", "listing.json"), "utf8"));
    assert.equal("try" in listing, false);
    assert.equal("try" in versionEntry(listing, { repo: "TixXin/fuyu-plugins", tag: releaseTag(DEMO, "1.0.0"), publishedAt: "2026-12-03T00:00:00Z" }), false);
    assert.equal(typeof market.validateIndex, "function");
  } finally {
    delete process.env.FUYU_MARKET_GIT_MIRROR;
  }
});
