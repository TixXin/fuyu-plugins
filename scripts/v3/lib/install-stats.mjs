// Install counts (plugins[].stats.installs in docs/architecture/plugins/v3-market.md
// in TixXin/fuyu) from the download counts GitHub keeps for each release asset.
// The island downloads the .fuyu of a version from its release, directly or
// through a GitHub mirror, so the count covers both; nothing is sent from the
// island to anyone else.
//
// A plugin's count is the sum over its listed versions, so an update counts again.
// Automation downloads every version a few times right after it is published
// (the release job checks the public address, among others; a version a few
// hours old shows 3): AUTOMATED_DOWNLOADS per version are taken off. The count
// never goes down: when a release or a listed version goes away, the plugin
// keeps the number the previous index had.

export const AUTOMATED_DOWNLOADS = 3;

/**
 * The installs of one plugin from its listed versions and `downloads` (Map
 * download URL → count), never below `previous`. Null when nothing is known,
 * and when the count is 0 (the island shows no count then anyway).
 */
export function installsOf(versions, downloads, previous = null, automated = AUTOMATED_DOWNLOADS) {
  let sum = 0;
  if (downloads) {
    for (const entry of versions) {
      const count = downloads.get(entry.url);
      if (Number.isSafeInteger(count)) sum += Math.max(0, count - automated);
    }
  }
  const kept = Number.isSafeInteger(previous) && previous > 0 ? previous : 0;
  const installs = Math.max(sum, kept);
  return installs > 0 ? installs : null;
}

const decoded = (url) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};

/**
 * Every release asset of `repo` as a Map of its download URL → download count,
 * read with `gh api` (GH_TOKEN). GitHub writes the "@" of a tag as "%40"; the
 * index does not, so the URLs are decoded. Throws when GitHub cannot be read.
 */
export function releaseDownloads(repo, run) {
  const out = run(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", ".[].assets[] | [.browser_download_url, .download_count] | @tsv"]);
  const downloads = new Map();
  for (const line of out.split("\n")) {
    const [url, count] = line.split("\t");
    if (url && /^\d+$/.test(count ?? "")) downloads.set(decoded(url), Number(count));
  }
  return downloads;
}
