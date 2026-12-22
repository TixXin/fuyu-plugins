// market/v3/maintainers.json: who may act as a maintainer of the v3 market.
//
// { "maintainers": ["tixxin"] }      lowercase GitHub logins
//
// Being a collaborator of this repository is not enough: only the repository's
// owner and the logins listed here may change other authors' submissions,
// official plugins, "urgent", bundles, the curation, the trust root and the
// files under market/, and only their approval counts when the publish run asks
// whether a maintainer let a change of author key through. Pull requests are
// checked against the list as it is on their base, never as they change it.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileAt } from "./git.mjs";

export const MAINTAINERS_FILE = "market/v3/maintainers.json";
const LOGIN = /^[a-z0-9][a-z0-9-]*$/;

/** The lowercase logins of a maintainers.json text; null text means none. Throws on a malformed file. */
export function parseMaintainers(text) {
  if (text == null) return new Set();
  const { maintainers } = JSON.parse(text);
  if (!Array.isArray(maintainers) || !maintainers.every((login) => typeof login === "string" && LOGIN.test(login))) {
    throw new Error(`${MAINTAINERS_FILE}: "maintainers" must list lowercase GitHub logins.`);
  }
  return new Set(maintainers);
}

/** The maintainers listed in the working tree of `root`. */
export function maintainersOf(root) {
  const file = path.join(root, MAINTAINERS_FILE);
  return parseMaintainers(existsSync(file) ? readFileSync(file, "utf8") : null);
}

/** The maintainers listed at `rev` (a pull request's base). */
export const maintainersAt = (rev, root) => parseMaintainers(fileAt(rev, MAINTAINERS_FILE, root));

/** Whether `login` is a maintainer: the repository's owner, or listed. `association` is GitHub's author_association, when known. */
export function isMaintainer(login, { maintainers, association = null, owner = null }) {
  const user = (login ?? "").toLowerCase();
  if (!user) return false;
  if (association === "OWNER") return true;
  if (owner && owner.toLowerCase() === user) return true;
  return maintainers.has(user);
}
