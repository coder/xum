import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import { advanceClockUntil, drainMicrotasks } from "@/browser/testFakeClock";
import { createTestApiClient } from "@/browser/testUtils";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import {
  linkedPRsFromUrls,
  mergePullRequests,
  parseLinkedPRsAnswer,
  withFetchedStatuses,
} from "./linkedPullRequests";
import { PRStatusStore } from "./PRStatusStore";

const pr = (number: number) => `https://github.com/coder/xum/pull/${number}`;
const answerText = (...pullRequests: unknown[]) =>
  JSON.stringify({
    data: Object.fromEntries(pullRequests.map((pullRequest, i) => [`p${i}`, { pullRequest }])),
  });

const answer = (...pullRequests: unknown[]) => parseLinkedPRsAnswer(answerText(...pullRequests));

describe("withFetchedStatuses", () => {
  test("a pull request gh cannot read fails alone", () => {
    const [found, missing] = withFetchedStatuses(
      linkedPRsFromUrls([pr(1), pr(2)], []),
      answer({ title: "One", state: "MERGED" }, null)
    );
    expect(found).toMatchObject({ loading: false, status: { title: "One", state: "MERGED" } });
    expect(missing.status).toBeUndefined();
    expect(missing.error).toBeTruthy();
  });

  test("a failed refresh keeps the last status and reports the error", () => {
    const known = withFetchedStatuses(
      linkedPRsFromUrls([pr(1)], []),
      answer({ title: "One", state: "OPEN" })
    );
    for (const output of [null, "", "gh: not found", '{"message":"API rate limit exceeded"}']) {
      const [link] = withFetchedStatuses(known, parseLinkedPRsAnswer(output));
      expect(link.status?.title).toBe("One");
      expect(link.error).toBeTruthy();
    }
  });

  test("an answer after a warning from the project's shell setup counts", () => {
    const [link] = withFetchedStatuses(
      linkedPRsFromUrls([pr(1)], []),
      parseLinkedPRsAnswer(
        `warning: bun is not the pinned version\n${answerText({ title: "One" })}`
      )
    );
    expect(link).toMatchObject({ status: { title: "One" }, error: undefined });
  });

  test.each([
    ["SUCCESS", false, false],
    ["PENDING", true, false],
    ["FAILURE", false, true],
    [null, false, false],
  ])("checks in state %s", (state, pending, failed) => {
    const [link] = withFetchedStatuses(
      linkedPRsFromUrls([pr(1)], []),
      answer({ commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] } })
    );
    expect(link.status).toMatchObject({ hasPendingChecks: pending, hasFailedChecks: failed });
  });
});

test("the branch's own pull request is listed first, and once", () => {
  const linked = linkedPRsFromUrls([pr(1), pr(2)], []);
  const [own] = linkedPRsFromUrls([pr(3)], []);
  const [linkedOne] = linkedPRsFromUrls(["https://github.com/Coder/xum/pull/2"], []);
  expect(mergePullRequests(linked, own).map((link) => link.number)).toEqual([3, 1, 2]);
  expect(mergePullRequests(linked, linkedOne).map((link) => link.number)).toEqual([1, 2]);
});

test("linking the branch's own pull request keeps the status it already shows", () => {
  const linked = linkedPRsFromUrls([pr(1)], []);
  const [detected] = withFetchedStatuses(linked, answer({ title: "Own", state: "OPEN" }));
  expect(mergePullRequests(linked, detected)[0].status?.title).toBe("Own");
  // Detection by branch can fail while the lookup by URL works.
  const failed = { ...detected, status: undefined, error: "Failed to run gh CLI" };
  expect(mergePullRequests([detected], failed)[0].error).toBeUndefined();
});

describe("PRStatusStore links", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("a link added while the chat is open gets its status, with no pull request on the branch", async () => {
    const executeBash = mock((input: { script: string }) =>
      Promise.resolve({
        success: true as const,
        data: {
          success: true as const,
          output: input.script.includes('owner:"coder"')
            ? answerText({ title: "Linked", state: "OPEN" })
            : '{"no_pr":true,"no_stack":true}',
          exitCode: 0 as const,
          wall_duration_ms: 1,
        },
      })
    );
    const metadata: FrontendWorkspaceMetadata = {
      id: "ws-linked",
      name: "ws-linked",
      projectName: "xum",
      projectPath: "/tmp/xum",
      namedWorkspacePath: "/tmp/xum/ws-linked",
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    };
    const store = new PRStatusStore({ getStatus: () => null });
    try {
      store.setClient(createTestApiClient({ workspace: { executeBash } }));
      store.syncWorkspaces(new Map([[metadata.id, metadata]]));
      store.subscribeWorkspace(metadata.id, () => undefined);
      await advanceClockUntil(() => executeBash.mock.calls.length >= 2, 1000, "first probes");
      await drainMicrotasks();
      expect(store.getLinkedPRs(metadata.id)).toEqual([]);

      store.syncWorkspaces(new Map([[metadata.id, { ...metadata, pullRequestUrls: [pr(1)] }]]));
      // Listed at once, before gh answers.
      expect(store.getLinkedPRs(metadata.id)).toMatchObject([{ number: 1, loading: true }]);
      await advanceClockUntil(
        () => store.getLinkedPRs(metadata.id)[0]?.status?.title === "Linked",
        10_000,
        "the linked status"
      );

      store.syncWorkspaces(new Map([[metadata.id, { ...metadata }]]));
      expect(store.getLinkedPRs(metadata.id)).toEqual([]);
    } finally {
      store.dispose();
    }
  });
});
