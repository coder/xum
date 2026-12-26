import { afterEach, beforeEach, expect, test } from "bun:test";
import { MAX_CHAT_PULL_REQUESTS } from "@/common/constants/workspace";
import { saveWorkspaces } from "./taskService.testHarness";
import {
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

const ID = "test-ws";
const pr = (number: number) => `https://github.com/coder/xum/pull/${number}`;

let harness: WorkspaceServiceHarness;

beforeEach(async () => {
  harness = await createWorkspaceServiceHarness();
  await saveWorkspaces(harness.config, "/test/project", [
    { id: ID, path: "/test/path", name: "test" },
  ]);
});

afterEach(() => harness.cleanup());

const update = (action: "add" | "remove", url: string) =>
  harness.service.updatePullRequests(ID, action, url);

async function savedUrls() {
  const all = await harness.config.getAllWorkspaceMetadata();
  return all.find((entry) => entry.id === ID)?.pullRequestUrls;
}

test("links reach the chat's metadata once per pull request, whatever spelling the agent used", async () => {
  await update("add", pr(1));
  await update("add", `${pr(2)}/files?w=1`);
  const again = await update("add", "https://github.com/Coder/Xum/pull/1#issuecomment-5");

  expect(again).toEqual({ success: true, data: [pr(1), pr(2)] });
  expect(await savedUrls()).toEqual([pr(1), pr(2)]);

  await update("remove", `${pr(1)}/checks`);
  expect(harness.service.getPullRequests(ID)).toEqual([pr(2)]);
  await update("remove", pr(2));
  expect(await savedUrls()).toBeUndefined();
});

test.each([
  "https://github.com/coder/xum/issues/1",
  "https://gitlab.com/a/b/pull/1",
  // Status probes put owner and repo in a shell script.
  "https://github.com/coder/x'$(id)'/pull/1",
])("refuses %s", async (url) => {
  expect((await update("add", url)).success).toBe(false);
  expect(await savedUrls()).toBeUndefined();
});

test("a full list refuses another link but still takes a repeat and a removal", async () => {
  for (let n = 1; n <= MAX_CHAT_PULL_REQUESTS; n++) await update("add", pr(n));
  expect((await update("add", pr(999))).success).toBe(false);
  expect((await update("add", pr(1))).success).toBe(true);
  expect((await update("remove", pr(1))).success).toBe(true);
  expect((await update("add", pr(999))).success).toBe(true);
});
