export interface GitHubPullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

// Owner and repo keep to GitHub's own character set because status probes put them in shell scripts.
const GITHUB_PR_URL =
  /^https?:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d{0,9})(?:[/?#]|$)/;

/** Returns null if the URL is not a github.com pull request URL. */
export function parseGitHubPRUrl(url: string): GitHubPullRequestRef | null {
  const match = GITHUB_PR_URL.exec(url.trim());
  if (!match) return null;
  return { owner: match[1], repo: match[2], number: parseInt(match[3], 10) };
}

/** One spelling per PR, so a link to its files or checks tab is the same entry. */
export function canonicalGitHubPRUrl(ref: GitHubPullRequestRef): string {
  return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

/** GitHub owner and repo names are case-insensitive. */
export function isSameGitHubPR(a: GitHubPullRequestRef, b: GitHubPullRequestRef): boolean {
  return (
    a.number === b.number &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

/**
 * The usable links of a persisted list. One malformed value would otherwise fail the metadata
 * schema of the whole workspace list.
 */
export function sanitizePullRequestUrls(persisted: unknown): string[] | undefined {
  if (!Array.isArray(persisted)) return undefined;
  const urls = persisted.filter(
    (url): url is string => typeof url === "string" && parseGitHubPRUrl(url) != null
  );
  return urls.length > 0 ? urls : undefined;
}

/** Links or unlinks one pull request. Returns `urls` itself when that changes nothing. */
export function changePullRequestUrls(
  urls: string[],
  action: "add" | "remove",
  ref: GitHubPullRequestRef
): string[] {
  const isLinked = (url: string) => {
    const linked = parseGitHubPRUrl(url);
    return linked != null && isSameGitHubPR(linked, ref);
  };
  if (urls.some(isLinked) === (action === "add")) return urls;
  return action === "add"
    ? [...urls, canonicalGitHubPRUrl(ref)]
    : urls.filter((url) => !isLinked(url));
}
