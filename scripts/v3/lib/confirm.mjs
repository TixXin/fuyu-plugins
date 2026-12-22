// Whether a maintainer let a change through, from GitHub's own record of the
// pull request that brought it to main, never from what a check run wrote.
// Only the people in market/v3/maintainers.json and the repository's owner
// count: an approval by github-actions[bot] or by any other collaborator does
// not, because anyone who can push a workflow can approve as the bot.
import { all } from "../comment.mjs";
import { firstAddedCommit } from "./git.mjs";
import { isMaintainer } from "./maintainers.mjs";

/**
 * { ok: true, by } when the pull request that added `text` to `file` on main was
 * opened by a maintainer, merged by one, or approved by one on its last commit;
 * else { ok: false, reason }.
 */
export async function maintainerConfirmed({ root, file, text, repo, request, maintainers }) {
  if (!repo) return { ok: false, reason: "there is no repository to look up who let it in." };
  const owner = repo.split("/")[0];
  const commit = firstAddedCommit(text, file, { cwd: root });
  if (!commit) return { ok: false, reason: "the history does not show which change brought it." };
  const pulls = await request(`/repos/${repo}/commits/${commit}/pulls`);
  if (pulls.status !== 200 || !Array.isArray(pulls.body)) return { ok: false, reason: `the pull request of ${commit} could not be read (${pulls.status}).` };
  const merged = pulls.body.filter((pull) => pull?.merged_at);
  if (merged.length !== 1) return { ok: false, reason: `${commit} came in through ${merged.length} merged pull requests, not one.` };
  const number = merged[0].number;
  const pull = await request(`/repos/${repo}/pulls/${number}`);
  if (pull.status !== 200) return { ok: false, reason: `pull request #${number} could not be read (${pull.status}).` };
  const maintainer = (login) => isMaintainer(login, { maintainers, owner });
  if (maintainer(pull.body.user?.login)) return { ok: true, by: `@${pull.body.user.login} (opened #${number})` };
  if (maintainer(pull.body.merged_by?.login)) return { ok: true, by: `@${pull.body.merged_by.login} (merged #${number})` };
  const reviews = await all(request, `/repos/${repo}/pulls/${number}/reviews`);
  const approval = reviews.find(
    (review) => review?.state === "APPROVED" && review.user?.type !== "Bot" && review.commit_id === pull.body.head?.sha && maintainer(review.user?.login),
  );
  if (approval) return { ok: true, by: `@${approval.user.login} (approved #${number})` };
  return { ok: false, reason: `no maintainer opened, merged or approved #${number}.` };
}
