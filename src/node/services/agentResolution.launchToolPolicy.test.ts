import * as fs from "node:fs/promises";
import * as path from "node:path";

import { describe, expect, test } from "bun:test";

import type { ProjectsConfig } from "@/common/types/project";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { applyBoundedToolPolicyToNames } from "@/common/utils/tools/toolPolicy";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";
import { resolveAgentForStream } from "./agentResolution";
import { configLaunchRecordStore, launchBoundFor } from "./launchToolPolicy";

// A turn's automatic sends (goal continuations, the sub-agent completion prompt, the prompt to
// finish a delegated turn, retries) resolve the agent definition again. They run with at most the
// tools the workspace's last launch recorded on its config entry: an edit to the definition in
// between cannot add tools.
const TOOLS = [
  "bash",
  "bash_output",
  "task",
  "task_await",
  "file_read",
  "file_edit_replace_string",
];
const LAUNCH_DEFINITION = definition([
  "remove:",
  "  - bash",
  "  - bash_.*",
  "  - task",
  "  - task_.*",
]);

function definition(toolLines: string[]): string {
  return [
    "---",
    "name: Editor",
    "base: exec",
    "tools:",
    ...toolLines.map((line) => `  ${line}`),
    "---",
    "Edits files.",
    "",
  ].join("\n");
}

type Shape =
  | "goal continuation"
  | "delegated turn's prompt to finish"
  | "sub-agent completion prompt";

async function setUp(tempDir: DisposableTempDir, shape: Shape) {
  const projectPath = path.join(tempDir.path, "project");
  const agentFile = path.join(projectPath, ".xum", "agents", "editor.md");
  await fs.mkdir(path.dirname(agentFile), { recursive: true });
  await fs.writeFile(agentFile, LAUNCH_DEFINITION);
  const child = shape === "sub-agent completion prompt";
  const childFields = child
    ? { parentWorkspaceId: "parent", agentId: "editor", agentType: "editor" }
    : {};
  const metadata: WorkspaceMetadata = {
    id: "ws",
    name: "ws",
    projectName: "project",
    projectPath,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    ...childFields,
  };
  const cfg: ProjectsConfig = {
    projects: new Map([
      [
        projectPath,
        {
          workspaces: [
            { id: "parent", name: "parent", path: path.join(tempDir.path, "parent") },
            { id: "ws", name: "ws", path: projectPath, ...childFields },
          ],
        },
      ],
    ]),
  };
  const entry = cfg.projects.get(projectPath)!.workspaces[1];
  // What TurnRequestBuilder records after a launch resolves.
  const record = (launch: Awaited<ReturnType<typeof resolveAgentForStream>>) => {
    if (!launch.success) throw new Error("launch did not resolve");
    entry.launchToolPolicy = {
      agentId: launch.data.effectiveAgentId,
      toolPolicy: launch.data.agentToolPolicy,
    };
  };
  // As TurnRequestBuilder does: a launch runs unbounded, every other send within the stored launch.
  const resolve = ({ launchesTurn, ...extra }: Record<string, unknown>) =>
    resolveAgentForStream({
      launchBound: launchBoundFor(
        configLaunchRecordStore({ editConfigIfChanged: () => Promise.resolve() }),
        cfg,
        "ws",
        launchesTurn === true
      ),
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: "ws",
      metadata,
      runtime: new LocalRuntime(projectPath),
      workspacePath: projectPath,
      requestedAgentId: "editor",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
      ...extra,
    });
  return { agentFile, resolve, record, entry };
}

function toolsOf(result: Awaited<ReturnType<typeof resolveAgentForStream>>): string[] {
  expect(result.success).toBe(true);
  if (!result.success) return [];
  return applyBoundedToolPolicyToNames(
    TOOLS,
    result.data.effectiveToolPolicy,
    result.data.launchBound
  );
}

describe("an automatic send keeps the tool policy its turn launched with", () => {
  const shapes: Shape[] = [
    "goal continuation",
    "delegated turn's prompt to finish",
    "sub-agent completion prompt",
  ];
  for (const shape of shapes) {
    test(`${shape}: a definition edited to add bash still runs without bash`, async () => {
      using tempDir = new DisposableTempDir("launch-tool-policy");
      const { agentFile, resolve, record } = await setUp(tempDir, shape);
      const launch = await resolve({ launchesTurn: true });
      expect(toolsOf(launch)).toEqual(["file_read", "file_edit_replace_string"]);
      if (!launch.success) return;
      record(launch);
      const pin = {
        expectedScope: launch.data.agentDefinition.scope,
        expectedSource: launch.data.agentDefinition.source,
        expectedChain: launch.data.agentInheritanceChain.map((agent) => ({
          id: agent.id,
          scope: agent.scope,
          source: agent.source,
        })),
      };

      await fs.writeFile(agentFile, definition(["add:", "  - bash", "  - bash_.*"]));

      const automatic = await resolve({
        ...(shape === "goal continuation" ? { automaticGoalTurn: true } : {}),
        ...(shape === "delegated turn's prompt to finish" ? { strictAgentResolution: pin } : {}),
      });
      expect(toolsOf(automatic)).toEqual(["file_read", "file_edit_replace_string"]);
    });
  }

  test("a definition edited to remove a tool runs without it", async () => {
    using tempDir = new DisposableTempDir("launch-tool-policy");
    const { agentFile, resolve, record } = await setUp(tempDir, "sub-agent completion prompt");
    record(await resolve({ launchesTurn: true }));
    await fs.writeFile(
      agentFile,
      definition([
        "remove:",
        "  - bash",
        "  - bash_.*",
        "  - task",
        "  - task_.*",
        "  - file_edit_.*",
      ])
    );
    expect(toolsOf(await resolve({}))).toEqual(["file_read"]);
  });

  test("a sub-agent whose definition was deleted falls back to exec with at most its launch tools", async () => {
    using tempDir = new DisposableTempDir("launch-tool-policy");
    const { agentFile, resolve, record } = await setUp(tempDir, "sub-agent completion prompt");
    record(await resolve({ launchesTurn: true }));
    await fs.rm(agentFile);
    const automatic = await resolve({});
    expect(automatic.success && automatic.data.effectiveAgentId).toBe("exec");
    expect(toolsOf(automatic)).toEqual(["file_read", "file_edit_replace_string"]);
  });

  test("an automatic send that names a different agent runs with at most the launch's tools", async () => {
    using tempDir = new DisposableTempDir("launch-tool-policy");
    const { resolve, record } = await setUp(tempDir, "goal continuation");
    record(await resolve({ launchesTurn: true }));
    const automatic = await resolve({ requestedAgentId: "exec", automaticGoalTurn: true });
    expect(automatic.success && automatic.data.effectiveAgentId).toBe("exec");
    expect(toolsOf(automatic)).toEqual(["file_read", "file_edit_replace_string"]);
  });

  test("a delegated exec turn over a no-bash launch gets exec's tools, and so does its prompt to finish", async () => {
    using tempDir = new DisposableTempDir("launch-tool-policy");
    const { resolve, record } = await setUp(tempDir, "delegated turn's prompt to finish");
    record(await resolve({ launchesTurn: true }));
    const delegated = await resolve({
      requestedAgentId: "exec",
      launchesTurn: true,
      strictAgentResolution: true,
    });
    expect(toolsOf(delegated)).toEqual(TOOLS);
    record(delegated);
    const finish = await resolve({ requestedAgentId: "exec", strictAgentResolution: true });
    expect(toolsOf(finish)).toEqual(TOOLS);
  });

  // A stored launch that fails the schema, or whose regex does not compile, bounds to no tools:
  // dropping it would run the automatic send unbounded. The user's next launch replaces it.
  const MALFORMED: Array<[string, unknown]> = [
    ["only an agent id", { agentId: "editor" }],
    ["a string tool policy", { agentId: "editor", toolPolicy: "bash" }],
    ["a null rule", { agentId: "editor", toolPolicy: [null] }],
    [
      "a regex that does not compile",
      { agentId: "editor", toolPolicy: [{ regex_match: "(", action: "enable" }] },
    ],
  ];
  for (const [name, stored] of MALFORMED) {
    test(`a stored launch with ${name} bounds the automatic send to no tools until the next launch`, async () => {
      using tempDir = new DisposableTempDir("launch-tool-policy");
      const { resolve, record, entry } = await setUp(tempDir, "goal continuation");
      Object.assign(entry, { launchToolPolicy: stored });
      expect(toolsOf(await resolve({ automaticGoalTurn: true }))).toEqual([]);
      const launch = await resolve({ launchesTurn: true });
      expect(toolsOf(launch)).toEqual(["file_read", "file_edit_replace_string"]);
      record(launch);
      expect(toolsOf(await resolve({ automaticGoalTurn: true }))).toEqual([
        "file_read",
        "file_edit_replace_string",
      ]);
    });
  }

  test("the user's next turn reads the edited definition", async () => {
    using tempDir = new DisposableTempDir("launch-tool-policy");
    const { agentFile, resolve, record } = await setUp(tempDir, "goal continuation");
    record(await resolve({ launchesTurn: true }));
    await fs.writeFile(agentFile, definition(["add:", "  - bash", "  - bash_.*"]));
    expect(toolsOf(await resolve({ launchesTurn: true }))).toContain("bash");
  });
});
