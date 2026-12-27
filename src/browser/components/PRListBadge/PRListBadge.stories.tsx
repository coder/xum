import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";

import { lightweightMeta } from "@/browser/stories/meta.js";
import type { GitHubPRLinkWithStatus, GitHubPRStatus } from "@/common/types/links";
import { PRListBadge } from "./PRListBadge";

function link(
  number: number,
  status: Partial<GitHubPRStatus> | null,
  extra: Partial<GitHubPRLinkWithStatus> = {}
): GitHubPRLinkWithStatus {
  return {
    type: "github-pr",
    url: `https://github.com/coder/xum/pull/${number}`,
    owner: "coder",
    repo: "xum",
    number,
    detectedAt: 0,
    occurrenceCount: 1,
    status: status
      ? {
          state: "OPEN",
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
          title: "",
          isDraft: false,
          headRefName: "mike/topic",
          baseRefName: "main",
          fetchedAt: 0,
          ...status,
        }
      : undefined,
    ...extra,
  };
}

const PR_LINKS = [
  link(9001, { title: "feat: link pull requests to a chat", hasPendingChecks: true }),
  link(9002, { title: "fix: keep a long pull request title inside the menu on a narrow phone" }),
  link(9003, { title: "fix: return to the app after sign-in", mergeStateStatus: "CLEAN" }),
  link(9004, { title: "test: cover the badge", hasFailedChecks: true }),
  link(9005, { title: "chore: remove the old badge", state: "MERGED" }),
  link(9006, null, { loading: true }),
  link(9007, null, { error: "Pull request not found, or gh has no access to it" }),
];

const meta = {
  ...lightweightMeta,
  title: "App/Header/PRListBadge",
  component: PRListBadge,
  args: { prLinks: PR_LINKS },
  render: (args) => (
    <div className="bg-background flex min-h-96 w-full justify-end p-2">
      <PRListBadge {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(
      within(canvasElement).getByRole("button", { name: "View 7 pull requests" })
    );
  },
} satisfies Meta<typeof PRListBadge>;

export default meta;

type Story = StoryObj<typeof meta>;

export const EveryStatus: Story = {};

export const PhoneWidth: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
  parameters: { pixel: { matrix: { viewports: ["phone"] } } },
};
