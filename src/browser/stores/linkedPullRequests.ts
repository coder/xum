import type { GitHubPRLinkWithStatus, GitHubPRStatus } from "@/common/types/links";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { isSameGitHubPR, parseGitHubPRUrl } from "@/common/utils/pullRequestUrl";

// ios/Xum/Kit/PRBadge.swift sends the same query and reads the same answer.
const PR_FIELDS =
  "title state isDraft mergeable mergeStateStatus headRefName baseRefName " +
  "mergeQueueEntry{state position} " +
  "commits(last:1){nodes{commit{statusCheckRollup{state}}}}";

/** Keeps the known status of the links that stay. */
export function linkedPRsFromUrls(
  urls: readonly string[],
  known: readonly GitHubPRLinkWithStatus[]
): GitHubPRLinkWithStatus[] {
  return urls.flatMap((url) => {
    const existing = known.find((link) => link.url === url);
    if (existing) return [existing];
    const ref = parseGitHubPRUrl(url);
    if (!ref) return [];
    return [
      {
        type: "github-pr" as const,
        url,
        ...ref,
        detectedAt: Date.now(),
        occurrenceCount: 1,
        loading: true,
      },
    ];
  });
}

/**
 * One request for every link, by URL, so it needs neither a checkout nor its branch. gh exits
 * nonzero when any pull request is missing but still prints the others, hence `|| true`.
 */
export function linkedPRsStatusScript(links: readonly GitHubPRLinkWithStatus[]): string {
  const fields = links.map(
    (link, index) =>
      `p${index}:repository(owner:"${link.owner}",name:"${link.repo}"){pullRequest(number:${link.number}){${PR_FIELDS}}}`
  );
  return `gh api graphql -f query='query{${fields.join(" ")}}' 2>/dev/null || true`;
}

function parseStatus(raw: Record<string, unknown>, fetchedAt: number): GitHubPRStatus {
  const queue = isPlainObject(raw.mergeQueueEntry) ? raw.mergeQueueEntry : null;
  const commits = raw.commits as
    | { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> }
    | undefined;
  const checks = commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return {
    state: (raw.state as GitHubPRStatus["state"]) ?? "OPEN",
    mergeable: (raw.mergeable as GitHubPRStatus["mergeable"]) ?? "UNKNOWN",
    mergeStateStatus: (raw.mergeStateStatus as GitHubPRStatus["mergeStateStatus"]) ?? "UNKNOWN",
    title: typeof raw.title === "string" ? raw.title : "",
    isDraft: raw.isDraft === true,
    headRefName: typeof raw.headRefName === "string" ? raw.headRefName : "",
    baseRefName: typeof raw.baseRefName === "string" ? raw.baseRefName : "",
    hasPendingChecks: checks === "PENDING" || checks === "EXPECTED",
    hasFailedChecks: checks === "FAILURE" || checks === "ERROR",
    mergeQueueEntry: queue && {
      state: typeof queue.state === "string" ? queue.state : "QUEUED",
      position: typeof queue.position === "number" ? queue.position : null,
    },
    fetchedAt,
  };
}

/** Null unless GitHub answered: gh can also print an error, such as a rate limit. */
export function parseLinkedPRsAnswer(output: string | null): Record<string, unknown> | null {
  try {
    const parsed: unknown = output ? JSON.parse(output) : null;
    return isPlainObject(parsed) && isPlainObject(parsed.data) ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Without an answer each link keeps its last known status and reports the failure. */
export function withFetchedStatuses(
  links: readonly GitHubPRLinkWithStatus[],
  data: Record<string, unknown> | null
): GitHubPRLinkWithStatus[] {
  const fetchedAt = Date.now();
  return links.map((link, index) => {
    const settled = { ...link, loading: false };
    if (!data) return { ...settled, error: "Failed to run gh CLI" };
    const repository = data[`p${index}`];
    const pullRequest = isPlainObject(repository) ? repository.pullRequest : null;
    if (!isPlainObject(pullRequest)) {
      return { ...settled, error: "Pull request not found, or gh has no access to it" };
    }
    return { ...settled, status: parseStatus(pullRequest, fetchedAt), error: undefined };
  });
}

/**
 * The linked pull requests, plus the checked-out branch's own when it is not one of them. An agent
 * usually links the pull request it just opened from the branch, whose status is already known.
 */
export function mergePullRequests(
  linked: readonly GitHubPRLinkWithStatus[],
  detected: GitHubPRLinkWithStatus | null
): GitHubPRLinkWithStatus[] {
  if (!detected) return [...linked];
  if (!linked.some((link) => isSameGitHubPR(link, detected))) return [detected, ...linked];
  const known = detected.status != null && detected.error == null;
  return linked.map((link) => (known && isSameGitHubPR(link, detected) ? detected : link));
}
