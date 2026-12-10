import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, waitFor, within } from "storybook/test";
import { PIXEL_DISABLED, lightweightMeta } from "@/browser/stories/meta.js";
import type { AgentSkillScope, InvocableSkill } from "@/common/types/agentSkill";
import { SkillIndicator } from "./SkillIndicator.js";

const SSH_TIMEOUT = "SSH connection to dev.example did not become healthy within 10000ms";

const meta = {
  ...lightweightMeta,
  title: "App/Chat/Components/SkillIndicator",
  component: SkillIndicator,
  args: {
    loadedSkills: [],
    availableSkills: [
      { name: "my-company-style", description: "Company-wide coding style", scope: "global" },
      { name: "init", description: "Bootstrap an AGENTS.md file", scope: "built-in" },
    ],
    unavailableSources: [
      { scope: "project", displayPath: "/home/coder/project/.xum/skills", message: SSH_TIMEOUT },
      { scope: "project", displayPath: "/home/coder/project/.agents/skills", message: SSH_TIMEOUT },
    ],
  },
  render: (args) => (
    <div className="bg-background flex min-h-[360px] items-start justify-end p-6">
      <SkillIndicator {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: /unavailable source/i })
    );
    await waitFor(() => within(document.body).getByText("Unavailable sources"));
  },
} satisfies Meta<typeof SkillIndicator>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The SSH host did not answer: global and built-in skills still list, project roots are named. */
export const UnavailableProjectSources: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["laptop"] } } },
};

export const UnavailableProjectSourcesPhone: Story = {
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone"] } } },
};

const DISPLAY_NAME_ARGS = {
  availableSkills: [
    {
      name: "poteto-mode",
      displayName: "Poteto Mode",
      description: "Route work through the pstack skills",
      scope: "global" as const,
    },
    { name: "init", description: "Bootstrap an AGENTS.md file", scope: "built-in" as const },
  ],
  skillWarnings: [
    {
      directoryName: "poteto-mode",
      scope: "global" as const,
      displayPath: "/home/coder/.xum/skills/poteto-mode/SKILL.md",
      message:
        "SKILL.md name 'Poteto Mode' is not the directory name, so Xum loads the skill as 'poteto-mode'.",
      hint: "Invoke it as /poteto-mode. Set name: poteto-mode to remove this warning.",
    },
  ],
  unavailableSources: [],
};

const openSkillWarnings: Story["play"] = async ({ canvasElement }) => {
  await userEvent.click(await within(canvasElement).findByRole("button", { name: /1 warning/i }));
  await waitFor(() => within(document.body).getByText("Skill warnings"));
};

/** A SKILL.md `name` that is not the directory name loads as a display name with a warning. */
// Play-only (no Pixel capture): the snapshot budget is at its cap, and the plays check the
// warning and the badge state.
export const DisplayNameWarning: Story = {
  args: DISPLAY_NAME_ARGS,
  play: openSkillWarnings,
  parameters: { pixel: PIXEL_DISABLED },
};

export const DisplayNameWarningPhone: Story = {
  args: DISPLAY_NAME_ARGS,
  play: openSkillWarnings,
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
};

/** A skill with a description as long as real ones get. */
const longSkill = (name: string, scope: AgentSkillScope, summary: string): InvocableSkill => ({
  name,
  scope,
  description: `${summary}. Use it when the task names it, or when its trigger phrases come up.`,
});

const MANY_SKILLS: InvocableSkill[] = [
  longSkill(
    "deep-review",
    "project",
    "Review the current branch in depth: correctness, tests, and risk"
  ),
  longSkill(
    "release-notes",
    "project",
    "Draft release notes from the pull requests merged since the last tag"
  ),
  longSkill(
    "storybook",
    "project",
    "Write and fix Storybook stories, and run the visual checks they feed"
  ),
  longSkill(
    "db-migrations",
    "project",
    "Plan, write and verify database migrations that can roll back"
  ),
  longSkill(
    "tdd",
    "global",
    "Test-driven development: write the failing test, then the smallest fix"
  ),
  longSkill(
    "clear-writing",
    "global",
    "Write or review docs, reports and decision records a person acts on"
  ),
  longSkill(
    "diagnosing-bugs",
    "global",
    "Diagnosis loop for hard bugs: reproduce, minimise, hypothesise, verify"
  ),
  longSkill(
    "github-pr",
    "global",
    "Open, update and babysit pull requests until their checks pass"
  ),
  longSkill(
    "deslop",
    "global",
    "Remove AI-generated code slop and clean up code style in the diff"
  ),
  longSkill(
    "benchmarks",
    "global",
    "Measure a change before and after, and explain what limits the number"
  ),
  longSkill("init", "built-in", "Bootstrap an AGENTS.md file in a new or existing project"),
  longSkill(
    "loop",
    "built-in",
    "Route polling, retry-until-done and repeated work to the lightest mechanism"
  ),
  longSkill(
    "deep-research",
    "built-in",
    "Run a multi-source, adversarially verified research workflow"
  ),
];

const LOADED_SKILLS_ARGS = {
  availableSkills: [
    ...MANY_SKILLS,
    {
      name: "poteto-mode",
      displayName: "Poteto Mode",
      description: "Route work through the pstack skills, with deliberate sub-agents",
      scope: "global" as const,
      pluginName: "pstack",
    },
  ],
  // First-load order: a slash command, a qualified plugin read, then a read.
  loadedSkills: [
    {
      name: "deep-research",
      description: "(loaded via /deep-research)",
      scope: "built-in" as const,
    },
    { name: "pstack:poteto-mode", description: "Poteto mode", scope: "global" as const },
    { name: "storybook", description: "Write stories", scope: "project" as const },
  ],
  unavailableSources: [],
};

const openLoadedSkills: Story["play"] = async ({ canvasElement }) => {
  await userEvent.click(
    await within(canvasElement).findByRole("button", { name: /3 of 14 skills loaded/i })
  );
  await waitFor(() => within(document.body).getByText("Loaded skills"));
};

/** With many skills, the loaded ones lead the list instead of hiding in their scope sections. */
// Play-only (no Pixel capture): the snapshot budget is at its cap.
export const LoadedSkillsFirst: Story = {
  args: LOADED_SKILLS_ARGS,
  play: openLoadedSkills,
  parameters: { pixel: PIXEL_DISABLED },
};

export const LoadedSkillsFirstPhone: Story = {
  args: LOADED_SKILLS_ARGS,
  play: openLoadedSkills,
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
};
