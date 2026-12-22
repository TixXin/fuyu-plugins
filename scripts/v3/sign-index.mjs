// Signs index.v3.json. The signing job installs nothing and loads only
// @fuyu/plugin-market and -manifest (Node's own modules) from the pinned tools,
// after scripts/v3/check-tools.mjs found that pin on TixXin/fuyu's protected
// main, so the key never meets plugin code or npm packages.
//
// It does not take the assembled index on trust: lib/index-guard.mjs compares it
// with the index and submissions of its own checkout of main and with the packed
// listings whose sha256 the pack job gave as its output, and anything that does
// not match is not signed.
//
//   node scripts/v3/sign-index.mjs --dir <dir> --pack <dir>               with FUYU_INDEX_V3_SIGNING_KEY (PEM), checked against keys/trusted.v3.json
//   node scripts/v3/sign-index.mjs --dir <dir> --pack <dir> --ephemeral   with a throwaway key, for rehearsals (--tag-prefix rehearsal-<run id>)
//
// GITHUB_REPOSITORY names the repository of the releases; PACK_LISTINGS is the
// pack job's "listings" output. Writes <dir>/index.v3.json.sig after opening the
// signed index the way the island does.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { INDEX_FILE, readTrust, signatureFile } from "./lib/documents.mjs";
import { indexProblems, packedListings } from "./lib/index-guard.mjs";
import { validSubmissions } from "./lib/submission.mjs";
import { ephemeralTrust, signIndex, signatureText } from "./lib/market-index.mjs";
import { ROOT } from "./lib/tools.mjs";

export const KEY_ENV = "FUYU_INDEX_V3_SIGNING_KEY";

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, pack: { type: "string" }, ephemeral: { type: "boolean" }, "tag-prefix": { type: "string" } } });
  const repo = process.env.GITHUB_REPOSITORY;
  if (!values.dir || !values.pack || !repo) {
    console.error("Usage: node scripts/v3/sign-index.mjs --dir <dir> --pack <dir> [--ephemeral] [--tag-prefix <prefix>]; GITHUB_REPOSITORY and PACK_LISTINGS set.");
    process.exit(2);
  }
  const file = path.join(values.dir, INDEX_FILE);
  const text = readFileSync(file, "utf8");
  const current = path.join(ROOT, INDEX_FILE);
  const previous = existsSync(current) ? JSON.parse(readFileSync(current, "utf8")) : null;
  const lastSerial = previous?.serial ?? null;
  let problems;
  try {
    problems = indexProblems({
      doc: JSON.parse(text),
      previous,
      submissions: validSubmissions(ROOT),
      listings: packedListings(values.pack, JSON.parse(process.env.PACK_LISTINGS || "{}")),
      repo,
      root: ROOT,
      tagPrefix: values["tag-prefix"] ?? "v3",
    });
  } catch (error) {
    problems = [error.message];
  }
  if (problems.length > 0) {
    console.error(`Not signing ${INDEX_FILE}:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
    process.exit(1);
  }
  let privateKey;
  let trust;
  if (values.ephemeral) {
    ({ privateKey, trust } = ephemeralTrust());
  } else {
    const pem = process.env[KEY_ENV];
    if (!pem?.trim()) {
      console.error(`${KEY_ENV} is not set.`);
      process.exit(1);
    }
    privateKey = pem;
    trust = readTrust(ROOT);
    if (trust.index.length === 0) {
      console.error("keys/trusted.v3.json lists no index key yet: add the public key of the index signing key first.");
      process.exit(1);
    }
  }
  try {
    const { signature, keyId, doc } = signIndex(text, privateKey, trust, { lastSerial });
    writeFileSync(path.join(values.dir, signatureFile(INDEX_FILE)), signatureText(signature));
    const summary = `Signed ${INDEX_FILE} with ${values.ephemeral ? "the throwaway key" : "key"} ${keyId}: serial ${doc.serial}, expires ${doc.expires}, ${doc.plugins.length} plugin(s); it opens as the island opens it.\n`;
    console.log(summary.trim());
    if (values.ephemeral) console.log(`Throwaway public key (trusted by no island): ${JSON.stringify(trust.index[0])}`);
    if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary, { flag: "a" });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
