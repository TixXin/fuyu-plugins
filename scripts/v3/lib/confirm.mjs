// Whether a maintainer let a change through, from GitHub's own record of the
// pull request that brought it to main, never from what a check run wrote.
// Only the people in market/v3/maintainers.json and the repository's owner
// count: an approval by github-actions[bot] or by any other collaborator does
// not, because anyone who can push a workflow can approve as the bot.
//
// A maintainer's approval of the last commit covers whatever the pull request
// holds. Having opened or merged it covers only what the maintainer can be taken
// to have meant: the pull request changes nothing outside the folder of the file
// in question, and nobody else committed or pushed to it. Who a commit names is
// for its author to write, so who pushed it is read from the repository's
// activity, which GitHub keeps; a commit whose email belongs to no GitHub
// account is judged by who pushed it alone.
import { all } from "../comment.mjs";
import { broughtBy } from "./git.mjs";
import { MAINTAINERS_FILE, isMaintainer } from "./maintainers.mjs";

// The committer of a commit made or merged on github.com.
const WEB = "web-flow";
const refuse = (reason) => ({ ok: false, reason });

/** { pull } the one merged pull request that brought `text` to `file` on main, as it is there now, else { reason }. */
async function bringingPull({ root, file, text, repo, request }) {
  if (!repo) return { reason: "there is no repository to look up who let it in." };
  const commit = broughtBy(text, file, { cwd: root });
  if (!commit) return { reason: "the history does not show which change brought it." };
  const pulls = await request(`/repos/${repo}/commits/${commit}/pulls`);
  if (pulls.status !== 200 || !Array.isArray(pulls.body)) return { reason: `the pull request of ${commit} could not be read (${pulls.status}).` };
  const merged = pulls.body.filter((pull) => pull?.merged_at);
  if (merged.length !== 1) return { reason: `${commit} came in through ${merged.length} merged pull requests, not one.` };
  const pull = await request(`/repos/${repo}/pulls/${merged[0].number}`);
  if (pull.status !== 200) return { reason: `pull request #${merged[0].number} could not be read (${pull.status}).` };
  return { pull: pull.body };
}

/** Why `pull` is not wholly the work of people `allowed` (async login → boolean) on the folder of `file`, or null when it is. */
async function otherHands({ pull, file, repo, request, allowed }) {
  const name = `#${pull.number}`;
  if (!(await allowed(pull.user?.login))) return `@${pull.user?.login} opened ${name}.`;

  const files = await all(request, `/repos/${repo}/pulls/${pull.number}/files`);
  if (files.length !== pull.changed_files) return `not all files of ${name} could be read.`;
  const folder = file.slice(0, file.lastIndexOf("/") + 1);
  const outside = files.flatMap((item) => [item.filename, item.previous_filename]).find((item) => item && !item.startsWith(folder));
  if (outside) return `${name} also changes ${outside}.`;

  const commits = await all(request, `/repos/${repo}/pulls/${pull.number}/commits`);
  if (commits.length !== pull.commits) return `not all commits of ${name} could be read.`;
  for (const commit of commits) {
    const people = [commit.author?.login, commit.committer?.login === WEB ? null : commit.committer?.login].filter(Boolean);
    for (const login of people) if (!(await allowed(login))) return `${commit.sha} in ${name} is by @${login}.`;
  }

  const head = pull.head ?? {};
  const unknown = `GitHub does not show who pushed ${head.sha} to ${name}.`;
  if (!head.repo?.full_name) return unknown;
  const activity = await request(`/repos/${head.repo.full_name}/activity?ref=${encodeURIComponent(`refs/heads/${head.ref}`)}&per_page=100`);
  if (activity.status !== 200 || !Array.isArray(activity.body) || activity.body.length >= 100) return unknown;
  const own = new Set(commits.map((commit) => commit.sha));
  const pushes = activity.body.filter((item) => own.has(item?.after));
  if (!pushes.some((item) => item.after === head.sha)) return unknown;
  for (const item of pushes) if (!(await allowed(item.actor?.login))) return `@${item.actor?.login} pushed ${item.after} to ${name}.`;
  return null;
}

/**
 * { ok: true, by } when a maintainer let in the pull request that brought `text`
 * to `file` on main, else { ok: false, reason }. That is when a maintainer
 *   - approved its last commit, or
 *   - opened it, and only maintainers committed and pushed to it, or
 *   - merged it by hand (auto-merge takes whatever is pushed later), and only
 *     maintainers and people for whom `ownsEntry` holds (async login → boolean:
 *     the owner of the repository the entry is listed from) opened, committed
 *     and pushed to it.
 */
export async function maintainerConfirmed({ root, file, text, repo, request, maintainers, ownsEntry = async () => false }) {
  const found = await bringingPull({ root, file, text, repo, request });
  if (!found.pull) return refuse(found.reason);
  const { pull } = found;
  const maintainer = (login) => isMaintainer(login, { maintainers, owner: repo.split("/")[0] });
  const reviews = await all(request, `/repos/${repo}/pulls/${pull.number}/reviews`);
  const approval = reviews.find(
    (review) => review?.state === "APPROVED" && review.user?.type !== "Bot" && review.commit_id === pull.head?.sha && maintainer(review.user?.login),
  );
  if (approval) return { ok: true, by: `@${approval.user.login} (approved #${pull.number})` };

  const opened = maintainer(pull.user?.login);
  const merged = !pull.auto_merge && maintainer(pull.merged_by?.login);
  if (!opened && !merged) return refuse(`no maintainer opened #${pull.number}, merged it by hand or approved its last commit.`);
  const reason = await otherHands({ pull, file, repo, request, allowed: async (login) => maintainer(login) || (merged && Boolean(login) && (await ownsEntry(login))) });
  if (reason) return refuse(reason);
  return { ok: true, by: merged ? `@${pull.merged_by.login} (merged #${pull.number})` : `@${pull.user.login} (opened #${pull.number})` };
}

/** { ok: true, by } when the pull request that brought `text` to `file` on main is wholly the work of people for whom `owns` holds, else { ok: false, reason }. */
export async function ownerSubmitted({ root, file, text, repo, request, owns }) {
  const found = await bringingPull({ root, file, text, repo, request });
  if (!found.pull) return refuse(found.reason);
  const reason = await otherHands({ pull: found.pull, file, repo, request, allowed: async (login) => Boolean(login) && owns(login) });
  return reason ? refuse(reason) : { ok: true, by: `@${found.pull.user.login} (opened #${found.pull.number})` };
}

/**
 * The logins of `listed` (market/v3/maintainers.json on main) that count when
 * publishing: the repository's owner, and those whose name the owner let in.
 * Being listed is not enough, since whoever could merge the list could add
 * themselves. Returns { maintainers, problems }.
 */
export async function confirmedMaintainers({ root, listed, repo, request }) {
  const maintainers = new Set();
  const problems = [];
  for (const login of listed) {
    if (isMaintainer(login, { maintainers, owner: repo?.split("/")[0] })) {
      maintainers.add(login);
      continue;
    }
    const confirmed = await maintainerConfirmed({ root, file: MAINTAINERS_FILE, text: JSON.stringify(login), repo, request, maintainers: new Set() });
    if (confirmed.ok) maintainers.add(login);
    else problems.push(`${MAINTAINERS_FILE}: @${login} does not count as a maintainer: ${confirmed.reason} The repository's owner must let the name in.`);
  }
  return { maintainers, problems };
}
