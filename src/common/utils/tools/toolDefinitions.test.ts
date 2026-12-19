import { z } from "zod";
import { INSTANCE_DISCOVERY_MAX_LIMIT } from "@/constants/agentMessaging";
import {
  buildTaskToolAgentArgsSchema,
  getAvailableTools,
  TaskToolArgsSchema,
  TaskRetitleToolArgsSchema,
  TaskWorkspaceLifecycleToolArgsSchema,
  TaskWorkspaceLifecycleToolInputSchema,
  TOOL_DEFINITIONS,
  WorkflowRunToolArgsSchema,
} from "./toolDefinitions";
import { AskUserQuestionToolArgsSchema as LightAskUserQuestionToolArgsSchema } from "./askUserQuestionSchemas";

describe("TOOL_DEFINITIONS", () => {
  it("accepts custom subagent_type IDs (deprecated alias)", () => {
    const parsed = TaskToolArgsSchema.safeParse({
      subagent_type: "potato",
      prompt: "do the thing",
      title: "Test",
      run_in_background: true,
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.subagent_type).toBe("potato");
    }
  });

  it("requires a nonblank friendly title when retitling a persistent child", () => {
    expect(
      TaskRetitleToolArgsSchema.safeParse({ task_id: "child", title: "Reviewer" }).success
    ).toBe(true);
    expect(TaskRetitleToolArgsSchema.safeParse({ task_id: "child", title: "   " }).success).toBe(
      false
    );
  });

  it("lets an agent ask for Fast children but never Ultrafast ones", () => {
    const withSpeed = (speed: string) =>
      TaskToolArgsSchema.safeParse({ agentId: "explore", prompt: "p", title: "T", speed }).success;
    expect(withSpeed("fast")).toBe(true);
    expect(withSpeed("standard")).toBe(true);
    // Ultrafast (about 6x Standard) stays a user choice: content an agent reads must not pick it.
    expect(withSpeed("ultrafast")).toBe(false);
  });

  it("leaves n unset for task tool calls when omitted", () => {
    const parsed = TaskToolArgsSchema.safeParse({
      subagent_type: "explore",
      prompt: "do the thing",
      title: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.n).toBeUndefined();
    }
  });

  it("accepts task tool best-of counts between 1 and 20", () => {
    expect(
      TaskToolArgsSchema.safeParse({
        subagent_type: "explore",
        prompt: "do the thing",
        title: "Test",
        n: 20,
      }).success
    ).toBe(true);

    expect(
      TaskToolArgsSchema.safeParse({
        subagent_type: "explore",
        prompt: "do the thing",
        title: "Test",
        n: 0,
      }).success
    ).toBe(false);

    expect(
      TaskToolArgsSchema.safeParse({
        subagent_type: "explore",
        prompt: "do the thing",
        title: "Test",
        n: 21,
      }).success
    ).toBe(false);
  });

  it("accepts workspace task args without an agent id", () => {
    const parsed = TaskToolArgsSchema.safeParse({
      kind: "workspace",
      prompt: "Summarize this repository",
      title: "Repository summary",
      run_in_background: true,
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.kind).toBe("workspace");
      expect(parsed.data.agentId).toBeUndefined();
      expect(parsed.data.subagent_type).toBeUndefined();
    }
  });

  it("accepts workspace task args with an agent id", () => {
    const parsed = TaskToolArgsSchema.safeParse({
      kind: "workspace",
      agentId: "plan",
      prompt: "Plan a small change",
      title: "Plan dogfood",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.agentId).toBe("plan");
    }
  });

  it("still rejects subagent_type for workspace tasks", () => {
    const parsed = TaskToolArgsSchema.safeParse({
      kind: "workspace",
      subagent_type: "plan",
      prompt: "Plan a small change",
      title: "Plan dogfood",
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["subagent_type"]);
    }
  });

  it("accepts a best-of of new workspaces, and refuses one that would share a workspace or branch", () => {
    const fanout = {
      kind: "workspace",
      prompt: "Summarize this repository",
      title: "Repository summary",
      n: 2,
    };
    expect(TaskToolArgsSchema.safeParse(fanout).success).toBe(true);
    expect(
      TaskToolArgsSchema.safeParse({
        ...fanout,
        workspace: { mode: "existing", workspaceId: "created-workspace" },
      }).success
    ).toBe(false);
    expect(
      TaskToolArgsSchema.safeParse({ ...fanout, workspace: { branchName: "one-branch" } }).success
    ).toBe(false);
    // A disposable candidate's cleanup would remove its row, the only record of its group, while
    // its siblings still run.
    expect(
      TaskToolArgsSchema.safeParse({ ...fanout, workspace: { disposable: true } }).success
    ).toBe(false);
    expect(
      TaskToolArgsSchema.safeParse({ ...fanout, n: 1, workspace: { disposable: true } }).success
    ).toBe(true);
  });

  it("validates task workspace lifecycle targets and optional nulls", () => {
    expect(
      TaskWorkspaceLifecycleToolArgsSchema.safeParse({
        action: "archive",
        targets: [{ taskId: "wst_child" }],
        interrupt_active: null,
        force: null,
        acknowledged_untracked_paths: null,
      }).success
    ).toBe(true);

    expect(
      TaskWorkspaceLifecycleToolArgsSchema.safeParse({
        action: "delete_worktree",
        targets: [{ workspaceId: "child-workspace" }],
      }).success
    ).toBe(true);

    expect(
      TaskWorkspaceLifecycleToolArgsSchema.safeParse({
        action: "remove",
        targets: [{ taskId: "wst_child", workspaceId: "child-workspace" }],
      }).success
    ).toBe(false);

    expect(
      TaskWorkspaceLifecycleToolArgsSchema.safeParse({
        action: "archive",
        targets: [{}],
      }).success
    ).toBe(false);

    expect(
      TaskWorkspaceLifecycleToolArgsSchema.safeParse({
        action: "destroy",
        targets: [{ workspaceId: "child-workspace" }],
      }).success
    ).toBe(false);
  });

  it("restricts live task_workspace_lifecycle input to archive and unarchive", () => {
    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "archive",
        targets: [{ taskId: "wst_child" }],
        interrupt_active: null,
      }).success
    ).toBe(true);

    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "unarchive",
        targets: [{ workspaceId: "child-workspace" }],
      }).success
    ).toBe(true);

    // The verbs that delete a worktree or a workspace record must not be model-invocable
    // through this tool; task_remove is the only verb that removes a workspace record.
    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "delete_worktree",
        targets: [{ workspaceId: "child-workspace" }],
      }).success
    ).toBe(false);

    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "remove",
        targets: [{ workspaceId: "child-workspace" }],
      }).success
    ).toBe(false);

    // force is a boolean flag on archive; a model-supplied path list is still rejected.
    for (const force of [true, false, null]) {
      expect(
        TaskWorkspaceLifecycleToolInputSchema.safeParse({
          action: "archive",
          targets: [{ workspaceId: "child-workspace" }],
          force,
        }).success
      ).toBe(true);
    }
    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "archive",
        targets: [{ workspaceId: "child-workspace" }],
        force: "yes",
      }).success
    ).toBe(false);
    expect(
      TaskWorkspaceLifecycleToolInputSchema.safeParse({
        action: "archive",
        targets: [{ workspaceId: "child-workspace" }],
        force: true,
        acknowledged_untracked_paths: { "child-workspace": ["scratch.txt"] },
      }).success
    ).toBe(false);
  });

  it("requires workspaceId for existing workspace task targets", () => {
    expect(
      TaskToolArgsSchema.safeParse({
        kind: "workspace",
        prompt: "Continue in that workspace",
        title: "Follow-up",
        workspace: { mode: "existing" },
      }).success
    ).toBe(false);

    expect(
      TaskToolArgsSchema.safeParse({
        kind: "workspace",
        prompt: "Continue in that workspace",
        title: "Follow-up",
        workspace: { mode: "existing", workspaceId: "child-workspace" },
      }).success
    ).toBe(true);
  });

  it("refuses a durable watcher that expires after more than a year, naming the limit", () => {
    const parse = (hours: number) =>
      TOOL_DEFINITIONS.bash.schema.safeParse({
        script: "true",
        timeout_secs: 60,
        run_in_background: true,
        display_name: "ci",
        monitor: { filter: "FAIL", durable: { expires_in_hours: hours } },
      });

    expect(parse(8760).success).toBe(true);
    const refused = parse(8761);
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((issue) => issue.message)).toEqual([
      "expires_in_hours is at most 8760 (1 year)",
    ]);
  });

  it("accepts bash tool calls using command (alias for script)", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      command: "ls -la src",
      timeout_secs: 60,
      run_in_background: false,
      description: "List files",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.script).toBe("ls -la src");
      expect(parsed.data.display_name).toBe("List files");
      expect("command" in parsed.data).toBe(false);
    }
  });

  // Each case names a token only its own hint contains, so a case that falls through to the
  // wrong hint (or to none) fails.
  const hintTokens = [
    "call memory",
    "grep or rg",
    "file_edit_replace_string",
    "file_read",
    "cut off",
  ];
  it.each([
    {
      name: "memory view",
      input: { command: "view", path: "/memories/global" },
      hint: "call memory",
    },
    {
      name: "memory create",
      input: { command: "create", path: "/memories/global/a.md", file_text: "secret body" },
      hint: "call memory",
    },
    {
      name: "grep",
      input: { command: "grep", path: "src", pattern: "foo", output_mode: "content", "-n": true },
      hint: "grep or rg",
    },
    {
      name: "edit",
      input: { command: "edit", path: "src/a.ts", old_string: "before", new_string: "after" },
      hint: "file_edit_replace_string",
    },
    {
      name: "read",
      input: { command: "cat src/a.ts", offset: 10, limit: 5 },
      hint: "file_read",
    },
    { name: "cut-off one word", input: { command: "cd", display_name: "Go" }, hint: "cut off" },
    { name: "unknown key", input: { command: "ls -la", parameter: "verbose" }, hint: undefined },
  ])("rejects a $name call sent as bash command without running it", ({ input, hint }) => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse(input);

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues).toHaveLength(1);
    const [issue] = parsed.error.issues;
    expect(issue.path).toEqual(["command"]);
    expect(hintTokens.filter((token) => issue.message.includes(token))).toEqual(
      hint == null ? [] : [hint]
    );
    // Only the command preview and foreign key names come back, never other values.
    for (const [key, value] of Object.entries(input)) {
      if (key === "command" || key === "display_name") continue;
      expect(issue.message).toContain(key);
      if (typeof value === "string") expect(issue.message).not.toContain(value);
    }
  });

  it("caps the command preview in a rejected bash command alias", () => {
    const command = `echo ${"word ".repeat(200)}TAIL`;
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({ command, path: "src" });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0].message).not.toContain("TAIL");
    expect(parsed.error.issues[0].message.length).toBeLessThan(400);
  });

  it("accepts foreign keys next to script and strips them", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      command: "view",
      path: "/memories/global",
      display_name: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.script).toBe("ls");
      expect("path" in parsed.data).toBe(false);
    }
  });

  it("accepts bash tool calls with model_intent", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      model_intent: "Checking repository state",
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.model_intent).toBe("Checking repository state");
    }
  });

  it("accepts bash tool calls without model_intent", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.model_intent).toBeUndefined();
    }
  });

  it("accepts bash tool calls with null model_intent", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      model_intent: null,
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.model_intent).toBeNull();
    }
  });

  it("prefers script when both script and command are provided", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "echo hi",
      command: "ls",
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Test",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.script).toBe("echo hi");
    }
  });

  it("rejects bash tool calls missing both script and command", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Test",
    });

    expect(parsed.success).toBe(false);
  });

  it("accepts bash tool calls using description (alias for display_name)", () => {
    // DeepSeek v4 emits `description` instead of `display_name`; ensure it normalizes.
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      timeout_secs: 60,
      run_in_background: false,
      description: "List files",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.display_name).toBe("List files");
      expect("description" in parsed.data).toBe(false);
    }
  });

  it("prefers display_name when both display_name and description are provided", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "ls",
      timeout_secs: 60,
      run_in_background: false,
      display_name: "Real Name",
      description: "Alias Name",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.display_name).toBe("Real Name");
    }
  });

  it("derives display_name from the script when a bash call omits it", () => {
    // Haiku 5.5 often omits display_name; a rejection wastes one model step.
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "\n  git status --short  \necho done",
      timeout_secs: 60,
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.display_name).toBe("git status --short");
    }
  });

  it("falls back to the default display_name for a whitespace-only script", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({
      script: "  \n\t\n",
      timeout_secs: 60,
      display_name: null,
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.display_name).toBe("bash");
    }
  });

  it("accepts a bash call that omits timeout_secs or sends it as null", () => {
    // Open-weight models omit it constantly, and a rejection costs a model step. The handler owns
    // the default, so parsing must leave the value absent: a zod default would also bound every
    // background process, which must instead live until stopped.
    for (const run_in_background of [false, true]) {
      const omitted = TOOL_DEFINITIONS.bash.schema.safeParse({ script: "ls", run_in_background });
      expect(omitted.success).toBe(true);
      if (omitted.success) {
        expect(omitted.data.timeout_secs).toBeUndefined();
      }

      const nulled = TOOL_DEFINITIONS.bash.schema.safeParse({
        script: "ls",
        run_in_background,
        timeout_secs: null,
      });
      expect(nulled.success).toBe(true);
      if (nulled.success) {
        expect(nulled.data.timeout_secs).toBeNull();
      }
    }
  });

  it("keeps a positive bound on an explicit bash timeout_secs", () => {
    const parsed = TOOL_DEFINITIONS.bash.schema.safeParse({ script: "ls", timeout_secs: 5 });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.timeout_secs).toBe(5);
    }

    for (const timeout_secs of [0, -1]) {
      expect(TOOL_DEFINITIONS.bash.schema.safeParse({ script: "ls", timeout_secs }).success).toBe(
        false
      );
    }
  });

  it("validates heartbeat tool configuration bounds", () => {
    expect(TOOL_DEFINITIONS.heartbeat.schema.safeParse({ action: "get" }).success).toBe(true);
    expect(
      TOOL_DEFINITIONS.heartbeat.schema.safeParse({
        action: "set",
        enabled: true,
        intervalMs: 5 * 60 * 1000,
        contextMode: "compact",
      }).success
    ).toBe(true);
    expect(
      TOOL_DEFINITIONS.heartbeat.schema.safeParse({
        action: "set",
        intervalMs: 60 * 1000,
      }).success
    ).toBe(false);
    expect(
      TOOL_DEFINITIONS.heartbeat.schema.safeParse({
        action: "configure",
      }).success
    ).toBe(false);
  });

  it("validates set_goal required and optional fields", () => {
    const schema = TOOL_DEFINITIONS.set_goal.schema;

    expect(schema.safeParse({ objective: "Ship it" }).success).toBe(true);
    expect(schema.safeParse({ objective: "" }).success).toBe(false);
    expect(schema.safeParse({ objective: "   " }).success).toBe(false);
    expect(schema.safeParse({ objective: "Ship it", budgetCents: 1 }).success).toBe(true);
    expect(schema.safeParse({ objective: "Ship it", budgetCents: 0 }).success).toBe(false);
    expect(schema.safeParse({ objective: "Ship it", budgetCents: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ objective: "Ship it", turnCap: 1 }).success).toBe(true);
    expect(schema.safeParse({ objective: "Ship it", turnCap: 0 }).success).toBe(false);
    expect(
      schema.safeParse({
        objective: "Ship it",
        expectedGoalId: "11111111-1111-4111-8111-111111111111",
      }).success
    ).toBe(true);
    expect(schema.safeParse({ objective: "Ship it", expectedGoalId: "not-a-uuid" }).success).toBe(
      false
    );
    expect(schema.safeParse({ objective: "Ship it", workspaceId: "other" }).success).toBe(false);
  });

  it("requires complete_goal summary", () => {
    expect(TOOL_DEFINITIONS.complete_goal.schema.safeParse({}).success).toBe(false);
    expect(TOOL_DEFINITIONS.complete_goal.schema.safeParse({ summary: "Done." }).success).toBe(
      true
    );
  });

  it("exposes complete_goal as the single completion path only", () => {
    const parsed = TOOL_DEFINITIONS.complete_goal.schema.safeParse({
      summary: "Done.",
      status: "paused",
    });

    expect(parsed.success).toBe(false);
  });

  const filePathAliasCases = [
    {
      toolName: "file_read",
      args: {
        offset: 1,
        limit: 10,
      },
    },
    {
      toolName: "file_edit_replace_string",
      args: {
        old_string: "before",
        new_string: "after",
      },
    },
    {
      toolName: "file_edit_replace_lines",
      args: {
        start_line: 1,
        end_line: 1,
        new_lines: ["line"],
      },
    },
    {
      toolName: "file_edit_insert",
      args: {
        insert_after: "marker",
        content: "text",
      },
    },
  ] as const;

  it.each(filePathAliasCases)(
    "accepts file_path alias for $toolName and normalizes to path",
    ({ toolName, args }) => {
      const parsed = TOOL_DEFINITIONS[toolName].schema.safeParse({
        ...args,
        file_path: "src/example.ts",
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.path).toBe("src/example.ts");
        expect("file_path" in parsed.data).toBe(false);
      }
    }
  );

  it.each(filePathAliasCases)(
    "prefers canonical path over file_path for $toolName",
    ({ toolName, args }) => {
      const parsed = TOOL_DEFINITIONS[toolName].schema.safeParse({
        ...args,
        path: "src/canonical.ts",
        file_path: "src/legacy.ts",
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.path).toBe("src/canonical.ts");
        expect("file_path" in parsed.data).toBe(false);
      }
    }
  );

  it.each(filePathAliasCases)(
    "rejects $toolName when path is present but invalid, even if file_path is provided",
    ({ toolName, args }) => {
      const parsed = TOOL_DEFINITIONS[toolName].schema.safeParse({
        ...args,
        path: 123,
        file_path: "src/fallback.ts",
      });

      expect(parsed.success).toBe(false);
    }
  );

  it.each(filePathAliasCases)(
    "rejects $toolName calls missing both path and file_path",
    ({ toolName, args }) => {
      const parsed = TOOL_DEFINITIONS[toolName].schema.safeParse(args);
      expect(parsed.success).toBe(false);
    }
  );

  it("accepts old_str/new_str aliases for file_edit_replace_string, preferring canonical names", () => {
    const schema = TOOL_DEFINITIONS.file_edit_replace_string.schema;

    const aliased = schema.safeParse({ path: "src/a.ts", old_str: "before", new_str: "after" });
    expect(aliased.success).toBe(true);
    if (aliased.success) {
      expect(aliased.data.old_string).toBe("before");
      expect(aliased.data.new_string).toBe("after");
    }

    const both = schema.safeParse({
      path: "src/a.ts",
      old_string: "canonical-old",
      new_string: "canonical-new",
      old_str: "alias-old",
      new_str: "alias-new",
    });
    expect(both.success).toBe(true);
    if (both.success) {
      expect(both.data.old_string).toBe("canonical-old");
      expect(both.data.new_string).toBe("canonical-new");
    }
  });

  it("accepts workspace turn queue dispatch mode", () => {
    const parsed = TOOL_DEFINITIONS.task.schema.safeParse({
      kind: "workspace",
      prompt: "follow up",
      title: "Follow-up",
      run_in_background: true,
      workspace: {
        mode: "existing",
        workspaceId: "child-workspace",
        queueDispatchMode: "turn-end",
      },
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.workspace?.queueDispatchMode).toBe("turn-end");
    }

    expect(
      TOOL_DEFINITIONS.task.schema.safeParse({
        kind: "workspace",
        prompt: "follow up",
        title: "Follow-up",
        workspace: {
          mode: "existing",
          workspaceId: "child-workspace",
          queueDispatchMode: "after-breakfast",
        },
      }).success
    ).toBe(false);
  });

  it("accepts sub-agent guidance dispatch modes and rejects blank guidance", () => {
    expect(
      TOOL_DEFINITIONS.task_send_message.schema.safeParse({
        task_id: "child-task",
        message: "Use the latest user correction.",
        queue_dispatch_mode: "turn-end",
      }).success
    ).toBe(true);
    expect(
      TOOL_DEFINITIONS.task_send_message.schema.safeParse({
        task_id: "child-task",
        message: "   ",
      }).success
    ).toBe(false);
  });

  describe("task tool isolation parameter", () => {
    const validArgs = { agentId: "explore", prompt: "investigate", title: "Investigate" };

    it("rejects unknown isolation modes", () => {
      const schema = buildTaskToolAgentArgsSchema({ includeIsolation: true, bashOnly: false });
      expect(schema.safeParse({ ...validArgs, isolation: "fork" }).success).toBe(true);
      expect(schema.safeParse({ ...validArgs, isolation: "sandbox" }).success).toBe(false);
    });
  });

  // The renderer's open-question selector (openAskUserQuestions.ts) and the aggregator's
  // truncation rule parse args with the light module's schema (kept out of the main chunk,
  // #7363); it must stay the schema the tool itself validates with.
  it("ask_user_question validates with the light askUserQuestionSchemas module's schema", () => {
    expect(TOOL_DEFINITIONS.ask_user_question.schema).toBe(LightAskUserQuestionToolArgsSchema);
  });

  it("accepts ask_user_question headers longer than 12 characters", () => {
    const parsed = TOOL_DEFINITIONS.ask_user_question.schema.safeParse({
      questions: [
        {
          question: "How should docs be formatted?",
          header: "Documentation",
          options: [
            { label: "Inline", description: "Explain in code comments" },
            { label: "Sections", description: "Separate markdown sections" },
          ],
          multiSelect: false,
        },
        {
          question: "Should we show error handling?",
          header: "Error Handling",
          options: [
            { label: "Minimal", description: "Let errors bubble" },
            { label: "Basic", description: "Catch common errors" },
          ],
          multiSelect: false,
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects task(kind=bash) tool calls (bash is a separate tool)", () => {
    const parsed = TOOL_DEFINITIONS.task.schema.safeParse({
      // Legacy shape; should not validate against the current task schema.
      kind: "bash",
      script: "ls",
      timeout_secs: 100000,
      run_in_background: false,
    });

    expect(parsed.success).toBe(false);
  });

  it("accepts <plugin>:<skill> on the skill read tools but keeps writes bare", () => {
    // Tool tests call execute() directly, so only this schema check sees what the model may send.
    expect(TOOL_DEFINITIONS.agent_skill_read.schema.safeParse({ name: "pstack:tdd" }).success).toBe(
      true
    );
    expect(
      TOOL_DEFINITIONS.agent_skill_read_file.schema.safeParse({
        name: "pstack:tdd",
        filePath: "SKILL.md",
      }).success
    ).toBe(true);
    expect(
      TOOL_DEFINITIONS.agent_skill_write.schema.safeParse({
        name: "pstack:tdd",
        filePath: "SKILL.md",
        content: "x",
      }).success
    ).toBe(false);
  });

  it("always includes global skill management tools", () => {
    const tools = getAvailableTools("openai:gpt-4o");

    expect(tools).toContain("agent_skill_list");
    expect(tools).toContain("agent_skill_write");
    expect(tools).toContain("agent_skill_delete");
    expect(tools).toContain("mux_agents_read");
    expect(tools).toContain("mux_agents_write");
    expect(tools).toContain("mux_config_read");
    expect(tools).toContain("mux_config_write");
  });

  it("always includes the read-only model catalog, including for sub-agent option sets", () => {
    expect(getAvailableTools("openai:gpt-4o")).toContain("models_list");
    expect(
      getAvailableTools("anthropic:claude-sonnet-5", {
        enableAgentReport: true,
        enableReviewPane: false,
      })
    ).toContain("models_list");
    // No parameters: the strict schema rejects anything the model might invent.
    expect(TOOL_DEFINITIONS.models_list.schema.safeParse({}).success).toBe(true);
    expect(TOOL_DEFINITIONS.models_list.schema.safeParse({ includeHidden: true }).success).toBe(
      false
    );
  });

  it("includes skills catalog tools", () => {
    const tools = getAvailableTools("openai:gpt-4o");

    expect(tools).toContain("skills_catalog_search");
    expect(tools).toContain("skills_catalog_read");
  });

  it("includes persistent child management tools", () => {
    const tools = getAvailableTools("openai:gpt-4o");

    expect(tools).toContain("task_send_message");
    expect(tools).toContain("task_retitle");
    expect(tools).toContain("task_stop");
    expect(tools).toContain("task_remove");
  });

  it("only includes Review pane tools when enableReviewPane is not disabled", () => {
    const defaultTools = getAvailableTools("openai:gpt-4o");
    expect(defaultTools).toContain("review_pane_update");
    expect(defaultTools).toContain("review_pane_get");

    const enabledTools = getAvailableTools("openai:gpt-4o", { enableReviewPane: true });
    expect(enabledTools).toContain("review_pane_update");
    expect(enabledTools).toContain("review_pane_get");

    // Scratch chats pass enableReviewPane: false: they have no repository to review.
    const scratchTools = getAvailableTools("openai:gpt-4o", { enableReviewPane: false });
    expect(scratchTools).not.toContain("review_pane_update");
    expect(scratchTools).not.toContain("review_pane_get");
  });

  it("only includes mcp_prompt_get when enableMcpPromptGet is set", () => {
    expect(getAvailableTools("openai:gpt-4o")).not.toContain("mcp_prompt_get");
    expect(getAvailableTools("openai:gpt-4o", { enableMcpPromptGet: false })).not.toContain(
      "mcp_prompt_get"
    );
    expect(getAvailableTools("openai:gpt-4o", { enableMcpPromptGet: true })).toContain(
      "mcp_prompt_get"
    );
  });

  it("only includes tool_catalog_search when enableToolSearch is set", () => {
    // Off by default: the tool-search experiment must not leak into normal assembly.
    expect(getAvailableTools("openai:gpt-4o")).not.toContain("tool_catalog_search");
    expect(getAvailableTools("openai:gpt-4o", { enableToolSearch: false })).not.toContain(
      "tool_catalog_search"
    );

    expect(getAvailableTools("openai:gpt-4o", { enableToolSearch: true })).toContain(
      "tool_catalog_search"
    );
  });

  it("requires workflow_run calls to use exactly one launch source", () => {
    expect(
      WorkflowRunToolArgsSchema.safeParse({
        script_path: "skill://deep-research/workflow.js",
        args: { topic: "workflow tools" },
        run_in_background: false,
      }).success
    ).toBe(true);

    expect(
      WorkflowRunToolArgsSchema.safeParse({
        script_source: "export default function workflow() { return { reportMarkdown: 'ok' }; }",
        args: { topic: "workflow tools" },
        run_in_background: false,
      }).success
    ).toBe(true);

    const both = WorkflowRunToolArgsSchema.safeParse({
      script_path: "skill://deep-research/workflow.js",
      script_source: "export default function workflow() {}",
      args: { topic: "workflow tools" },
      run_in_background: false,
    });
    expect(both.success).toBe(false);
    expect(both.error?.issues.map((issue) => issue.message)).toContain(
      "Provide exactly one of script_path or script_source."
    );

    const neither = WorkflowRunToolArgsSchema.safeParse({
      args: { topic: "workflow tools" },
      run_in_background: false,
    });
    expect(neither.success).toBe(false);
    expect(neither.error?.issues.map((issue) => issue.message)).toContain(
      "Provide exactly one of script_path or script_source."
    );

    expect(
      WorkflowRunToolArgsSchema.safeParse({
        script_path: null,
        script_source: "export default function workflow() {}",
      }).success
    ).toBe(true);
    expect(
      WorkflowRunToolArgsSchema.safeParse({ script_path: null, script_source: null }).success
    ).toBe(false);

    expect(WorkflowRunToolArgsSchema.safeParse({ script_source: "" }).success).toBe(false);
    expect(
      WorkflowRunToolArgsSchema.safeParse({
        name: "deep-research",
        args: { topic: "workflow tools" },
        run_in_background: false,
      }).success
    ).toBe(false);
  });

  // AGENTS.md: optional tool inputs use `.nullish()`, because OpenAI strict mode forces every field
  // into `required` and expects optional ones to accept null. Convert each schema the way the AI
  // SDK does and require every non-required property, at any depth, to accept null.
  it("every optional tool input property accepts null", () => {
    type JsonSchema = Record<string, unknown>;
    const acceptsNull = (schema: unknown): boolean => {
      if (schema == null || typeof schema !== "object") return schema !== false;
      const node = schema as JsonSchema;
      if (Object.keys(node).length === 0) return true;
      if (node.type === "null" || (Array.isArray(node.type) && node.type.includes("null")))
        return true;
      return [node.anyOf, node.oneOf].some(
        (branches) => Array.isArray(branches) && branches.some(acceptsNull)
      );
    };
    const violations: string[] = [];
    const visit = (schema: unknown, at: string): void => {
      // Draft-7 tuples list their member schemas as an `items` array.
      if (Array.isArray(schema)) {
        schema.forEach((member, index) => visit(member, `${at}[${index}]`));
        return;
      }
      if (schema == null || typeof schema !== "object") return;
      const node = schema as JsonSchema;
      const required = new Set((node.required as string[] | undefined) ?? []);
      for (const [key, property] of Object.entries((node.properties as JsonSchema) ?? {})) {
        if (!required.has(key) && !acceptsNull(property)) violations.push(`${at}.${key}`);
        visit(property, `${at}.${key}`);
      }
      for (const branches of [node.anyOf, node.oneOf, node.allOf]) {
        if (Array.isArray(branches)) for (const branch of branches) visit(branch, at);
      }
      visit(node.items, `${at}[]`);
      visit(node.additionalItems, `${at}[]`);
      visit(node.additionalProperties, `${at}{}`);
    };

    const tools = Object.entries(TOOL_DEFINITIONS);
    expect(tools.length).toBeGreaterThan(0);
    for (const [name, definition] of tools) {
      visit(z.toJSONSchema(definition.schema, { target: "draft-7", io: "input" }), name);
    }
    expect(violations).toEqual([]);
  });

  it("only includes workflow tools when dynamic workflows are enabled", () => {
    const disabledTools = getAvailableTools("openai:gpt-4o", { enableDynamicWorkflows: false });
    expect(disabledTools).not.toContain("workflow_list");
    expect(disabledTools).not.toContain("workflow_read");
    expect(disabledTools).not.toContain("workflow_run");
    expect(disabledTools).not.toContain("workflow_resume");

    const enabledTools = getAvailableTools("openai:gpt-4o", { enableDynamicWorkflows: true });
    expect(enabledTools).not.toContain("workflow_list");
    expect(enabledTools).not.toContain("workflow_read");
    expect(enabledTools).toContain("workflow_run");
    expect(enabledTools).toContain("workflow_resume");
  });

  it("exposes xAI native search tools only for frontier Grok", () => {
    for (const modelString of [
      "xai:grok-4.7",
      "xai:grok-4.7-latest",
      "xai:grok-4.6",
      "xai:grok-4.6-latest",
      "xai:grok-4.5",
      "xai:grok-4.5-latest",
    ]) {
      expect(getAvailableTools(modelString)).toEqual(
        expect.arrayContaining(["web_search", "x_search"])
      );
    }
    expect(getAvailableTools("xai:grok-4-1-fast")).not.toContain("x_search");
  });

  it("agent_skill_write schema rejects an advertise tool argument (advertise is authored in content)", () => {
    const parsed = TOOL_DEFINITIONS.agent_skill_write.schema.safeParse({
      name: "demo-skill",
      content: "---\nname: demo-skill\ndescription: demo\n---\n",
      advertise: false,
    });
    expect(parsed.success).toBe(false);
  });

  describe("task_list instance discovery schema", () => {
    const schema = TOOL_DEFINITIONS.task_list.schema;

    it("accepts scope instance with bounded query/limit/offset paging inputs", () => {
      expect(
        schema.safeParse({ scope: "instance", query: "release", limit: 5, offset: 20 }).success
      ).toBe(true);
      expect(schema.safeParse({ scope: "instance" }).success).toBe(true);
      // Strict-mode providers send null for omitted optional fields; null must mean "absent".
      expect(
        schema.safeParse({ scope: "instance", query: null, limit: null, offset: null }).success
      ).toBe(true);
      expect(schema.safeParse({ scope: "instance", limit: 1 }).success).toBe(true);
      expect(
        schema.safeParse({ scope: "instance", limit: INSTANCE_DISCOVERY_MAX_LIMIT }).success
      ).toBe(true);
      expect(schema.safeParse({ scope: "instance", offset: 0 }).success).toBe(true);
    });

    it("rejects out-of-range or non-integer paging inputs", () => {
      expect(schema.safeParse({ scope: "instance", limit: 0 }).success).toBe(false);
      expect(
        schema.safeParse({ scope: "instance", limit: INSTANCE_DISCOVERY_MAX_LIMIT + 1 }).success
      ).toBe(false);
      expect(schema.safeParse({ scope: "instance", limit: 2.5 }).success).toBe(false);
      expect(schema.safeParse({ scope: "instance", offset: -1 }).success).toBe(false);
      expect(schema.safeParse({ scope: "instance", offset: 1.5 }).success).toBe(false);
    });

    it("keeps the default and tree scopes parseable without paging inputs", () => {
      expect(schema.safeParse({}).success).toBe(true);
      expect(schema.safeParse({ scope: "tree" }).success).toBe(true);
      expect(schema.safeParse({ scope: "everywhere" }).success).toBe(false);
    });

    it("result rows carry instance-only fields and the paging cursor", () => {
      const result = TOOL_DEFINITIONS.task_list.resultSchema;
      const parsed = result.safeParse({
        tasks: [
          {
            taskId: "ws-other",
            status: "workspace",
            relationship: "unrelated",
            projectPath: "/home/alice/projects/api",
            activity: "busy",
            depth: 0,
          },
        ],
        nextOffset: 20,
      });
      expect(parsed.success).toBe(true);
      expect(
        result.safeParse({
          tasks: [{ taskId: "ws-other", status: "workspace", activity: "asleep", depth: 0 }],
        }).success
      ).toBe(false);
      expect(result.safeParse({ tasks: [], nextOffset: -1 }).success).toBe(false);
    });
  });

  describe("skills_catalog_read schema", () => {
    it("rejects invalid skillId values", () => {
      const schema = TOOL_DEFINITIONS.skills_catalog_read.schema;
      const validBase = { owner: "test-owner", repo: "test-repo" };

      // Path traversal attempts
      expect(schema.safeParse({ ...validBase, skillId: "../escape" }).success).toBe(false);
      expect(schema.safeParse({ ...validBase, skillId: "../../etc/passwd" }).success).toBe(false);

      // Absolute paths
      expect(schema.safeParse({ ...validBase, skillId: "/tmp/a" }).success).toBe(false);

      // Invalid format (uppercase, underscores, etc.)
      expect(schema.safeParse({ ...validBase, skillId: "Bad_Name" }).success).toBe(false);
      expect(schema.safeParse({ ...validBase, skillId: "UPPER" }).success).toBe(false);

      // Valid skill names should pass
      expect(schema.safeParse({ ...validBase, skillId: "my-skill" }).success).toBe(true);
      expect(schema.safeParse({ ...validBase, skillId: "skill123" }).success).toBe(true);
    });
  });
});
