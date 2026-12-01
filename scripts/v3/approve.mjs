// Approves a pull request on the market's behalf when it is a collaborator's
// routine update of a plugin they already listed, so they can merge it without
// waiting for a maintainer. Everything else still waits for a person.
//
//   node scripts/v3/approve.mjs --plan <plan.json> --builds <dir> --pr-file <pr.json> --head-sha <sha>
//
// Runs from the "Approve routine v3 updates" workflow on the default branch's
// code, after a "Check submission" run that succeeded. Its inputs are that run's
// artifacts, which a fork controls; they are trusted only because the pull
// request may change nothing but plugins/v3/<its author>/<name>.json, so the run
// that made them used the market's own workflow and scripts (and the build never
// runs the author's code, see lib/source.mjs). Approves only when all hold:
//   - the pull request is open, against main, not a draft, its head is the
//     checked commit, and its author is a collaborator, member or owner
//   - every changed file is an existing plugins/v3/<author>/<name>.json
//   - the plan has no problems and no notes: no first listing, no new or removed
//     key, no moved repository or folder, no urgent, no removed version
//   - every planned version is the author's own, compared with a listed version
//     from the same repository, built, and reviewed green with no notes
// Actions (actions/<author>/<name>.fuyu-action.json) follow the same rules: an
// update of the author's own listed action, reviewed green against the newest
// listed version. Green already means no first listing, no medium-risk step and
// nothing new to connect to, call or ask AI; yellow and red wait for a person,
// trusted author or not.
// Authors in market/v3/trusted-authors.json (maintainers edit it) are trusted
// with their own scope: their first listings and yellow reviews are approved
// too, so no one else reads their source. A new or removed key, a moved
// repository or folder, urgent and removed versions still wait for a person,
// in case their account is taken over; red never builds.
// The approval is for that commit; the ruleset dismisses it on the next push.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { api } from "../lib/github.mjs";
import { all } from "./comment.mjs";
import { ROOT } from "./lib/tools.mjs";

export const TRUSTED_AUTHORS_FILE = "market/v3/trusted-authors.json";
const ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SUBMISSION = /^plugins\/v3\/([a-z0-9][a-z0-9-]*)\/[a-z0-9][a-z0-9._-]*\.json$/;
const ACTION = /^actions\/([A-Za-z0-9][A-Za-z0-9-]*)\/[a-z0-9][a-z0-9._-]*\.fuyu-action\.json$/;
const FIRST_LISTING = "First listing: read the whole source.";
const BOT = "github-actions[bot]";

const scopeOf = (name) => /^@([^/]+)\//.exec(name ?? "")?.[1] ?? null;

/** The lowercase GitHub logins in market/v3/trusted-authors.json ({ "authors": [...] }). */
export function trustedAuthors(root = ROOT) {
  const file = path.join(root, TRUSTED_AUTHORS_FILE);
  if (!existsSync(file)) return new Set();
  const { authors } = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(authors) || !authors.every((login) => typeof login === "string" && /^[a-z0-9][a-z0-9-]*$/.test(login))) {
    throw new Error(`${TRUSTED_AUTHORS_FILE}: "authors" must list lowercase GitHub logins.`);
  }
  return new Set(authors);
}

/** Why the market should not approve this pull request; an empty list means it may. */
export function reasonsAgainst({ pull, headSha, files, plan, statuses, trusted = new Set() }) {
  const reasons = [];
  const author = pull.user?.login?.toLowerCase() ?? "";
  const vouched = trusted.has(author);
  if (pull.state !== "open") reasons.push(`the pull request is ${pull.state}.`);
  if (pull.draft) reasons.push("the pull request is a draft.");
  if (pull.base?.ref !== pull.base?.repo?.default_branch) reasons.push(`the pull request is against ${pull.base?.ref}, not the default branch.`);
  if (pull.head?.sha !== headSha) reasons.push(`its head is ${pull.head?.sha}, not the checked ${headSha}.`);
  if (!ASSOCIATIONS.has(pull.author_association)) reasons.push(`@${pull.user?.login} is not a collaborator of the market (${pull.author_association}).`);
  if (!author || author === "fuyu") reasons.push("no author to match the scope against.");

  if (files.length === 0) reasons.push("the pull request changes no file.");
  for (const file of files) {
    const action = ACTION.exec(file.filename)?.[1]?.toLowerCase();
    if (action) {
      if (action !== author) reasons.push(`${file.filename} is not in @${author}'s folder.`);
      else if (file.status !== "modified") reasons.push(`${file.filename} is ${file.status}, not an update of a listed action.`);
      continue;
    }
    const scope = SUBMISSION.exec(file.filename)?.[1];
    if (!scope) reasons.push(`${file.filename} is not a v3 submission file.`);
    else if (scope !== author) reasons.push(`${file.filename} is not in @${author}'s scope.`);
    else if (!(file.status === "modified" || (vouched && file.status === "added"))) reasons.push(`${file.filename} is ${file.status}, not an update of a listed plugin.`);
  }

  if (!plan) return [...reasons, "the plan is missing."];
  if (plan.mode !== "pr") reasons.push(`the plan is for ${plan.mode}, not a pull request.`);
  if ((plan.errors ?? []).length > 0) reasons.push("the plan has problems.");
  for (const note of plan.notes ?? []) {
    const lines = vouched ? note.lines.filter((line) => line !== FIRST_LISTING) : note.lines;
    if (lines.length > 0) reasons.push(`${note.name}: ${lines.join(" ")}`);
  }
  if ((plan.builds ?? []).length === 0 && (plan.actions ?? []).length === 0) reasons.push("no version to list.");
  for (const action of plan.actions ?? []) {
    const label = `${action.id} ${action.version ?? ""}`.trim();
    if (action.official || scopeOf(action.id) !== author) reasons.push(`${label} is not @${author}'s action.`);
    if (!action.previous) reasons.push(`${label} has no listed version to compare with.`);
    if (action.tier !== "green") reasons.push(`${label} is reviewed ${action.tier ?? "nothing"}, not green.`);
    if ((action.errors ?? []).length > 0) reasons.push(`${label} does not pass the format check.`);
  }
  for (const build of plan.builds ?? []) {
    const label = `${build.name} ${build.version}`;
    const status = statuses[build.id];
    if (build.official || scopeOf(build.name) !== author) reasons.push(`${label} is not @${author}'s plugin.`);
    if (build.urgent) reasons.push(`${label} is marked urgent.`);
    if (!build.previous) {
      if (!vouched) reasons.push(`${label} has no listed version to compare with.`);
    } else if (build.previous.repository !== build.repository) reasons.push(`${label} comes from another repository than ${build.previous.version}.`);
    if (!status) reasons.push(`${label} has no build result.`);
    else {
      if (!status.ok || status.id !== build.id || status.name !== build.name || status.version !== build.version || status.commit !== build.commit) {
        reasons.push(`${label} did not build as planned.`);
      }
      const tiers = vouched ? ["green", "yellow"] : ["green"];
      if (!tiers.includes(status.tier)) reasons.push(`${label} is reviewed ${status.tier ?? "nothing"}, not ${tiers.join(" or ")}.`);
      if (!vouched) for (const note of status.notes ?? []) reasons.push(`${label}: ${note}`);
    }
  }
  return reasons;
}

export async function approve({ repo, number, headSha, plan, statuses, trusted = new Set(), request = api }) {
  if (!Number.isSafeInteger(number) || number <= 0) return { approved: false, reasons: ["no pull request number."] };
  const pull = await request(`/repos/${repo}/pulls/${number}`);
  if (pull.status !== 200) throw new Error(`pull request #${number} answered ${pull.status}.`);
  const files = await all(request, `/repos/${repo}/pulls/${number}/files`);
  const reasons = reasonsAgainst({ pull: pull.body, headSha, files, plan, statuses, trusted });
  if (reasons.length > 0) return { approved: false, reasons };
  const reviews = await all(request, `/repos/${repo}/pulls/${number}/reviews`);
  if (reviews.some((review) => review.user?.login === BOT && review.state === "APPROVED" && review.commit_id === headSha)) {
    return { approved: true, reasons: [], already: true };
  }
  const versions = [...plan.builds.map((build) => `\`${build.name}\` ${build.version}`), ...(plan.actions ?? []).map((action) => `\`${action.id}\` ${action.version}`)].join("、");
  const vouched = trusted.has(pull.body.user.login.toLowerCase());
  const body = vouched
    ? [
        `🤝 自动批准：@${pull.body.user.login} 在信任作者名单（\`${TRUSTED_AUTHORS_FILE}\`）里，${versions} 只改了自己作用域的插件或动作，检查通过，没有换密钥、换仓库或其他要人看的变化。维护者没有读这个版本的源码。新的推送会撤销这个批准。`,
        "",
        `Approved automatically: @${pull.body.user.login} is a trusted author (\`${TRUSTED_AUTHORS_FILE}\`), ${versions} changes only their own scope's plugins or actions and passed the checks, with no key, repository or other change a maintainer must look at. No maintainer read this version's source. A new push dismisses this approval.`,
      ]
    : [
        `🟢 自动批准：${versions} 是协作者对自己已上架插件或动作的更新，和上一版比是绿档，没有换密钥、换仓库或其他要人看的变化。新的推送会撤销这个批准。`,
        "",
        `Approved automatically: ${versions} is a collaborator's update of their own listed plugin or action, green against the last listed version, with no key, repository or other change a maintainer must look at. A new push dismisses this approval.`,
      ];
  const result = await request(`/repos/${repo}/pulls/${number}/reviews`, { method: "POST", body: { commit_id: headSha, event: "APPROVE", body: body.join("\n") } });
  if (result.status !== 200) throw new Error(`approving #${number} answered ${result.status}.`);
  return { approved: true, reasons: [] };
}

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { values } = parseArgs({ options: { plan: { type: "string" }, builds: { type: "string" }, "pr-file": { type: "string" }, "head-sha": { type: "string" } } });
  if (!values.plan || !values.builds || !values["pr-file"] || !values["head-sha"] || !process.env.GITHUB_REPOSITORY) {
    console.error("Usage: node scripts/v3/approve.mjs --plan <plan.json> --builds <dir> --pr-file <pr.json> --head-sha <sha>; GITHUB_REPOSITORY and GITHUB_TOKEN set.");
    process.exit(2);
  }
  const plan = readJson(values.plan);
  const statuses = Object.fromEntries((plan?.builds ?? []).map((build) => [build.id, readJson(path.join(values.builds, build.id, "status.json"))]));
  const result = await approve({
    repo: process.env.GITHUB_REPOSITORY,
    number: Number(readJson(values["pr-file"])?.number),
    headSha: values["head-sha"],
    plan,
    statuses,
    trusted: trustedAuthors(),
  });
  if (result.approved) console.log(result.already ? "Already approved for this commit." : "Approved.");
  else console.log(`Left for a maintainer:\n${result.reasons.map((reason) => `  - ${reason}`).join("\n")}`);
}
