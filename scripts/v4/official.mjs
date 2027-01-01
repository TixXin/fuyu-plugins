import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OFFICIAL_REPOSITORY, fileFor, submissionProblems } from "./lib/submission.mjs";
import { ROOT } from "./lib/tools.mjs";

const field = (text, name) => new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(text)?.[1];

export function submissionAfter(old, { name, folder, version, runtime, commit, notes }) {
  const line = { version, runtime, repository: OFFICIAL_REPOSITORY, commit, notes };
  if (old?.versions.some((one) => one.version === version)) throw new Error(`${name} ${version} is already submitted; give it a new version.`);
  return { name, path: folder, versions: [...(old?.versions ?? []), line] };
}

export function submit({ fuyu, commit, plugins, notes, root = ROOT }) {
  const full = execFileSync("git", ["rev-parse", `${commit}^{commit}`], { cwd: fuyu, encoding: "utf8" }).trim();
  return plugins.map((plugin) => {
    const folder = `src/fuyu/plugins/${plugin}`;
    const manifest = execFileSync("git", ["show", `${full}:${folder}/Cargo.toml`], { cwd: fuyu, encoding: "utf8" });
    const [head, about = ""] = manifest.split("[package.metadata.fuyu]");
    const name = field(about, "id");
    const file = path.join(root, fileFor(name));
    const old = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    const made = submissionAfter(old, { name, folder, version: field(head, "version"), runtime: "rust", commit: full, notes: notes[name] ?? notes["*"] });
    const problems = submissionProblems(made, fileFor(name));
    if (problems.length > 0) throw new Error(`${name}: ${problems.join(" ")}`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`);
    return `${name} ${made.versions.at(-1).version}`;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { fuyu: { type: "string" }, commit: { type: "string" }, notes: { type: "string" } } });
  if (!values.fuyu || !values.commit || !values.notes || positionals.length === 0) {
    console.error('Usage: node scripts/v4/official.mjs --fuyu <checkout of TixXin/fuyu> --commit <commit on its main> --notes <file: { "*" or "@fuyu/name": { "zh-CN", "en" } }> <plugin folder name>...');
    process.exit(2);
  }
  const notes = JSON.parse(readFileSync(values.notes, "utf8"));
  for (const line of submit({ fuyu: path.resolve(values.fuyu), commit: values.commit, plugins: positionals, notes })) console.log(line);
}
