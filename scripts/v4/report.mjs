import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fetchCommit } from "../v3/lib/source.mjs";
import { INDEX_FILE } from "./lib/submission.mjs";
import { ROOT, loadTool } from "./lib/tools.mjs";
import { signAll } from "./publish.mjs";

export const MARKER = "<!-- fuyu-market-v4-report -->";
const MOST_FILES = 60;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const plain = (value) => String(value).replace(/[`|<>\r\n]/g, " ").slice(0, 300);

function sourceChanges(entry, work) {
  fetchCommit(entry.repository, entry.commit, path.join(work, "new"));
  const old = path.join(work, "old");
  if (entry.previous) fetchCommit(entry.previous.repository, entry.previous.commit, old);
  else mkdirSync(old, { recursive: true });
  const diff = spawnSync("git", ["-c", "core.quotepath=false", "diff", "--no-index", "--numstat", "--no-renames", "old", "new"], { cwd: work, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return String(diff.stdout ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...rest] = line.split("\t");
      const file = rest.join("\t").replace(/^\{old => new\}\//, "").replace(/^.* => /, "").replace(/^(old|new)\//, "");
      return { file, added, removed };
    });
}

function manifestLines(entry, manifest, listed) {
  const needs = [...new Set([...(manifest.uses ?? []), ...(manifest.points ?? []).map((point) => point.kind)])].sort();
  const had = new Set(listed?.versions?.[0]?.needs ?? []);
  const lines = [`- 类型 / runtime: **${entry.runtime}**`];
  if (entry.runtime === "node") lines.push("- ⚠️ Node 插件可以直接访问这台电脑 / a Node plugin can access this computer directly");
  lines.push(`- 系统 / systems: ${(manifest.systems ?? []).map(plain).join(", ") || "未限定 / any"}`);
  lines.push(`- 用到的服务和扩展点 / uses: ${needs.map((name) => `\`${plain(name)}\`${listed && !had.has(name) ? " 🆕" : ""}`).join(", ") || "无 / none"}`);
  return lines;
}

async function buildSection(entry, builds, listed, work) {
  const lines = [`### ${plain(entry.name)} ${plain(entry.version)}`, "", `${entry.repository}/tree/${entry.commit}`, ""];
  const dir = path.join(builds, `v4-build-${entry.id}`, entry.id);
  const status = existsSync(path.join(dir, "status.json")) ? readJson(path.join(dir, "status.json")) : { ok: false, error: "the build job left no result." };
  if (status.ok) {
    const { parseToml } = await loadTool("scripts/check/toml.mjs");
    lines.push(...manifestLines(entry, parseToml(readFileSync(path.join(dir, "package", "plugin.toml"), "utf8")), listed));
  } else {
    lines.push(`**构建没过 / build failed**: ${plain(status.error)}`);
  }
  try {
    const changes = sourceChanges(entry, path.join(work, entry.id));
    const runsAtBuild = changes.filter(({ file }) => /(^|\/)(build\.rs|\.cargo\/|rust-toolchain)/.test(file));
    if (runsAtBuild.length > 0) lines.push(`- ⚠️ 编译时会执行 / runs while building: ${runsAtBuild.map(({ file }) => `\`${plain(file)}\``).join(", ")}`);
    lines.push("", `<details><summary>源码改动 / source changes (${changes.length})${entry.previous ? ` since ${plain(entry.previous.version)}` : ""}</summary>`, "");
    lines.push(...changes.slice(0, MOST_FILES).map(({ file, added, removed }) => `- \`${plain(file)}\` +${added} −${removed}`));
    if (changes.length > MOST_FILES) lines.push(`- … ${changes.length - MOST_FILES} more`);
    lines.push("", "</details>");
  } catch (error) {
    lines.push(`- 源码对比失败 / source comparison failed: ${plain(error.message)}`);
  }
  return { ok: status.ok, lines };
}

export async function report({ root = ROOT, plan, builds, out, repo }) {
  const work = mkdtempSync(path.join(os.tmpdir(), "fuyu-v4-report-"));
  const indexFile = path.join(root, INDEX_FILE);
  const listed = new Map((existsSync(indexFile) ? readJson(indexFile).plugins : []).map((plugin) => [plugin.id, plugin]));
  const lines = [MARKER, "## 第 4 版插件投稿 / v4 plugin submission", ""];
  let ok = plan.errors.length === 0;
  for (const error of plan.errors) lines.push(`- ❌ ${plain(error)}`);
  for (const note of plan.notes) for (const line of note.lines) lines.push(`- ${plain(note.name)}: ${plain(line)}`);
  for (const entry of plan.builds) {
    const section = await buildSection(entry, builds, listed.get(entry.name), work);
    ok &&= section.ok;
    lines.push("", ...section.lines);
  }
  if (ok && plan.builds.length > 0) {
    const rehearsed = await signAll({ root, plan, builds, out: path.join(work, "index"), repo, ephemeral: true });
    ok = rehearsed.failed.length === 0;
    lines.push("", ok ? "✅ 试排目录通过 / the index this makes was assembled and signed with a throwaway key." : `❌ ${rehearsed.failed.map(plain).join("; ")}`);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "comment.md"), `${lines.join("\n")}\n`);
  return { ok, comment: plan.builds.length > 0 || plan.errors.length > 0 || plan.notes.length > 0 };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { plan: { type: "string" }, builds: { type: "string" }, out: { type: "string" }, pr: { type: "string" } } });
  if (!values.plan || !values.builds || !values.out) {
    console.error("Usage: node scripts/v4/report.mjs --plan <plan.json> --builds <dir> --out <dir> [--pr <number>]");
    process.exit(2);
  }
  const done = await report({ plan: readJson(values.plan), builds: values.builds, out: values.out, repo: process.env.GITHUB_REPOSITORY ?? "TixXin/fuyu-plugins" });
  writeFileSync(path.join(values.out, "pr.json"), JSON.stringify({ number: Number(values.pr ?? 0), comment: done.comment }));
  console.log(readFileSync(path.join(values.out, "comment.md"), "utf8"));
  if (!done.ok) process.exitCode = 1;
}
