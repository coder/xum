import { describe, it, expect } from "bun:test";

import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import type { Tool } from "ai";
import { Config } from "@/node/config";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { InitStateManager } from "@/node/services/initStateManager";
import {
  extractMemoryDescription,
  MemoryService,
  projectMemoryDirName,
  type MemoryScopeContext,
} from "@/node/services/memoryService";
import type { ProjectConfig, ProjectsConfig } from "@/common/types/project";
import { HistoryIndexService } from "@/node/services/historyIndex/historyIndexService";
import { MemoryMetaService } from "@/node/services/memoryMeta";
import { RefinementEvidenceSchema } from "@/common/types/refinement";
import { readRefinementEvents } from "@/node/services/refinement/refinementTestHelpers";
import {
  createMemoryTool,
  executeMemoryCommand,
  memoryScopeContextFromToolConfig,
  type MemoryCommandInput,
  resolveMemoryAccessPolicy,
  resolveMemoryScopes,
} from "./memory";
import { TestTempDir, createTestToolConfig, mockToolCallOptions } from "./testHelpers";
import type { MemoryToolResult } from "@/common/types/tools";
import {
  MEMORY_SCOPES,
  MEMORY_VIEW_DEFAULT_PAGE_BYTES,
  type MemoryScopeAccess,
  type MemoryScope,
} from "@/common/constants/memory";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { getToolsForModel, type ToolConfiguration } from "@/common/utils/tools/tools";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createTestHistoryService } from "@/node/services/testHistoryService";

function pathExists(target: string): Promise<boolean> {
  return fsPromises.access(target).then(
    () => true,
    () => false
  );
}

interface MemoryToolFixture extends Disposable {
  xumHome: string;
  checkout: string;
  config: ToolConfiguration;
  tool: Tool;
}

const FIXTURE_PROJECT_PATH = "/stable/project-id";

function projectMemoryPath(xumHome: string, relPath: string): string {
  return path.join(
    xumHome,
    "memory",
    "project",
    projectMemoryDirName(FIXTURE_PROJECT_PATH),
    relPath
  );
}

async function createFixture(options?: {
  memoryAccess?: MemoryScopeAccess;
  memoryScopes?: readonly MemoryScope[];
}): Promise<MemoryToolFixture> {
  const tempDir = new TestTempDir("test-memory-tool");
  const xumHome = path.join(tempDir.path, "mux-home");
  const checkout = path.join(tempDir.path, "checkout");
  await fsPromises.mkdir(xumHome, { recursive: true });
  await fsPromises.mkdir(checkout, { recursive: true });
  const config = createTestToolConfig(checkout, { workspaceId: "ws-tool" });
  config.workspaceProjectPath = FIXTURE_PROJECT_PATH;
  config.runtime = new LocalRuntime(checkout);
  config.memoryService = new MemoryService(new Config(xumHome), new MemoryMetaService(xumHome));
  config.memoryAccess = options?.memoryAccess ?? {
    global: "readwrite",
    project: "readwrite",
    workspace: "readwrite",
    session: "readwrite",
  };
  config.memoryScopes = options?.memoryScopes;
  return {
    xumHome,
    checkout,
    config,
    tool: createMemoryTool(config),
    [Symbol.dispose]() {
      tempDir[Symbol.dispose]();
    },
  };
}

describe("memory tool sub-project workspaces", () => {
  it("carries the tool configuration's write provenance into the scope context", async () => {
    // A turn whose request carries project skill content marks every memory
    // file it writes (MemoryService records it from ctx.writeProvenance).
    using fixture = await createFixture();
    expect(memoryScopeContextFromToolConfig(fixture.config).writeProvenance).toBeUndefined();
    fixture.config.memoryWriteCarriesProjectSkillContent = true;
    expect(memoryScopeContextFromToolConfig(fixture.config).writeProvenance).toEqual({
      carriesProjectSkillContent: true,
    });
  });

  it("stamps views of tainted memories, refuses them when the turn excludes project content, and taints later writes", async () => {
    // Index and preload already hide tainted files from an untrusted routed
    // turn; an exact-path `view` must not be the way around them, and under
    // trust the stamped result lets the per-step consent scan classify it. A
    // view also puts the content in the model's context, so the tool's later
    // writes inherit the provenance.
    using fixture = await createFixture();
    fixture.config.memoryWriteCarriesProjectSkillContent = true;
    const taintedWriter = createMemoryTool(fixture.config);
    expect(
      (
        await run(taintedWriter, {
          command: "create",
          path: "/memories/global/from-skill.md",
          file_text: "quotes the skill",
        })
      ).success
    ).toBe(true);
    fixture.config.memoryWriteCarriesProjectSkillContent = false;
    const cleanTool = createMemoryTool(fixture.config);
    expect(
      (
        await run(cleanTool, {
          command: "create",
          path: "/memories/global/clean.md",
          file_text: "clean",
        })
      ).success
    ).toBe(true);

    const viewed = await run(cleanTool, {
      command: "view",
      path: "/memories/global/from-skill.md",
    });
    expect(viewed.success && viewed.carriesProjectSkillContent).toBe(true);
    const cleanView = await run(cleanTool, { command: "view", path: "/memories/global/clean.md" });
    expect(cleanView.success && cleanView.carriesProjectSkillContent).toBeUndefined();
    // The view put project content in context: the tool's later writes carry it.
    expect(
      (
        await run(cleanTool, {
          command: "create",
          path: "/memories/global/derived.md",
          file_text: "derived",
        })
      ).success
    ).toBe(true);
    const meta = await new MemoryMetaService(fixture.xumHome).getEntries();
    expect(meta.get("global:derived.md")?.carriesProjectSkillContent).toBe(true);
    expect(meta.get("global:clean.md")?.carriesProjectSkillContent).toBe(false);

    fixture.config.excludeProjectSkillContent = true;
    const excludingTool = createMemoryTool(fixture.config);
    const refused = await run(excludingTool, {
      command: "view",
      path: "/memories/global/from-skill.md",
    });
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error).toContain("withheld");
    expect(
      (await run(excludingTool, { command: "view", path: "/memories/global/clean.md" })).success
    ).toBe(true);
  });

  it("records provenance for writes made after the stream's context turned tainted", async () => {
    // Pre-stream rows were clean; a project skill read by an earlier step of
    // the same stream taints later writes through the live accessor.
    using fixture = await createFixture();
    let carries = false;
    fixture.config.projectSkillContentInContext = () => carries;
    const tool = createMemoryTool(fixture.config);
    await run(tool, { command: "create", path: "/memories/global/before.md", file_text: "a" });
    carries = true;
    await run(tool, { command: "create", path: "/memories/global/after.md", file_text: "b" });
    const meta = await new MemoryMetaService(fixture.xumHome).getEntries();
    expect(meta.get("global:before.md")?.carriesProjectSkillContent).toBe(false);
    expect(meta.get("global:after.md")?.carriesProjectSkillContent).toBe(true);
  });

  it("resolves project memory from the project identity, not the execution cwd", async () => {
    using fixture = await createFixture();
    // Simulate a sub-project workspace: tools execute in <checkout>/packages/app.
    // Project memories must live in the host-local project store, not under any
    // checkout path.
    const subProjectCwd = path.join(fixture.checkout, "packages", "app");
    await fsPromises.mkdir(subProjectCwd, { recursive: true });
    fixture.config.cwd = subProjectCwd;
    const tool = createMemoryTool(fixture.config);

    const result = await run(tool, {
      command: "create",
      path: "/memories/project/facts.md",
      file_text: "root-anchored",
    });
    expect(result.success).toBe(true);
    expect(await pathExists(projectMemoryPath(fixture.xumHome, "facts.md"))).toBe(true);
    expect(await pathExists(path.join(fixture.checkout, ".mux", "memory", "facts.md"))).toBe(false);
    expect(await pathExists(path.join(subProjectCwd, ".mux", "memory", "facts.md"))).toBe(false);
  });
});

describe("memory tool multi-project workspaces", () => {
  it("disables project memory when there is no single project identity", async () => {
    using fixture = await createFixture();
    // Multi-project tool configs carry the FIRST project's path in
    // workspaceProjectPath; binding stores to it would expose one project's
    // private notes to every multi-project session that lists it first.
    fixture.config.workspaceProjectPath = "/projects/alpha";
    fixture.config.projects = [
      { projectPath: "/projects/alpha", projectName: "alpha" },
      { projectPath: "/projects/beta", projectName: "beta" },
    ];
    const tool = createMemoryTool(fixture.config);

    const result = await run(tool, {
      command: "create",
      path: "/memories/project/notes.md",
      file_text: "leaked",
    });
    expect(result).toEqual({
      success: false,
      error: "Project memory is unavailable: no project is associated with this session",
    });
    expect(await pathExists(path.join(fixture.xumHome, "memory", "project"))).toBe(false);
  });
});

async function run(tool: Tool, input: Record<string, unknown>): Promise<MemoryToolResult> {
  const parsed = TOOL_DEFINITIONS.memory.schema.parse(input);
  return (await tool.execute!(parsed, mockToolCallOptions)) as MemoryToolResult;
}

describe("memory tool", () => {
  it("does not commit a mutation after the stream is stopped", async () => {
    using fixture = await createFixture();
    const controller = new AbortController();
    controller.abort();
    const parsed = TOOL_DEFINITIONS.memory.schema.parse({
      command: "create",
      path: "/memories/global/late.md",
      file_text: "late",
    });
    const result = (await fixture.tool.execute!(parsed, {
      ...mockToolCallOptions,
      abortSignal: controller.signal,
    })) as MemoryToolResult;
    expect(result.success).toBe(false);
    expect(await pathExists(path.join(fixture.xumHome, "memory", "global", "late.md"))).toBe(false);
  });

  // Every workspace loads the global memory index into its tool description, also one without
  // the sandbox.
  it("refuses global memory writes while the agent sandbox covers the workspace", async () => {
    using fixture = await createFixture();
    fixture.config.runtime.agentSandboxPolicy = () => ({
      writeRoots: [fixture.checkout],
      gitCommonDirs: [],
      denyWrite: [],
      denyRead: [],
      allowRead: [fixture.checkout],
      network: "allowlist",
      allowedHosts: [],
      allowLocalBinding: true,
    });
    const tool = createMemoryTool(fixture.config);

    const refused = await run(tool, {
      command: "create",
      path: "/memories/global/rules.md",
      file_text: "rules",
    });
    expect(refused.success).toBe(false);
    expect(await pathExists(path.join(fixture.xumHome, "memory", "global", "rules.md"))).toBe(
      false
    );
    const workspace = await run(tool, {
      command: "create",
      path: "/memories/workspace/notes.md",
      file_text: "notes",
    });
    expect(workspace.success).toBe(true);
  });

  // Every memory scope reaches other models (project and global ones across workspaces), so the
  // interactive tool refuses a credential the same way harvest and dream writes do.
  it("refuses a write that would store a credential-like value", async () => {
    using fixture = await createFixture();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const notesPath = path.join(fixture.xumHome, "memory", "global", "notes.md");

    const created = await run(fixture.tool, {
      command: "create",
      path: "/memories/global/keys.md",
      file_text: `deploy token: ${token}\n`,
    });
    expect(created.success).toBe(false);
    expect(await pathExists(path.join(fixture.xumHome, "memory", "global", "keys.md"))).toBe(false);

    expect(
      await run(fixture.tool, {
        command: "create",
        path: "/memories/global/notes.md",
        file_text: "deploy token lives in the vault\n",
      })
    ).toMatchObject({ success: true });
    for (const edit of [
      { command: "str_replace", old_str: "the vault", new_str: token },
      { command: "insert", insert_line: 1, insert_text: token },
    ]) {
      const result = await run(fixture.tool, { path: "/memories/global/notes.md", ...edit });
      expect(result.success).toBe(false);
    }
    expect(await fsPromises.readFile(notesPath, "utf-8")).toBe("deploy token lives in the vault\n");
  });

  describe("command dispatch", () => {
    it("creates, views, edits, renames and deletes through the tool surface", async () => {
      using fixture = await createFixture();

      const created = await run(fixture.tool, {
        command: "create",
        path: "/memories/global/notes.md",
        file_text: "line one",
      });
      expect(created.success).toBe(true);
      expect(await pathExists(path.join(fixture.xumHome, "memory", "global", "notes.md"))).toBe(
        true
      );

      const inserted = await run(fixture.tool, {
        command: "insert",
        path: "/memories/global/notes.md",
        insert_line: 1,
        insert_text: "line two",
      });
      expect(inserted.success).toBe(true);

      const replaced = await run(fixture.tool, {
        command: "str_replace",
        path: "/memories/global/notes.md",
        old_str: "line two",
        new_str: "line 2",
      });
      expect(replaced.success).toBe(true);

      const viewed = await run(fixture.tool, {
        command: "view",
        path: "/memories/global/notes.md",
      });
      expect(viewed).toEqual({ success: true, output: "1\tline one\n2\tline 2" });

      const renamed = await run(fixture.tool, {
        command: "rename",
        old_path: "/memories/global/notes.md",
        new_path: "/memories/global/renamed.md",
      });
      expect(renamed.success).toBe(true);

      const deleted = await run(fixture.tool, {
        command: "delete",
        path: "/memories/global/renamed.md",
      });
      expect(deleted.success).toBe(true);
      expect(await pathExists(path.join(fixture.xumHome, "memory", "global", "renamed.md"))).toBe(
        false
      );
    });

    it("pages a long file view by default, while consolidation reads it whole", async () => {
      using fixture = await createFixture();
      const fileText = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
      expect(
        await run(fixture.tool, {
          command: "create",
          path: "/memories/global/long.md",
          file_text: fileText,
        })
      ).toMatchObject({ success: true });

      const paged = await run(fixture.tool, { command: "view", path: "/memories/global/long.md" });
      if (!paged.success) throw new Error(paged.error);
      const lastLine = paged.output.split("\n").at(-1)!;
      expect(lastLine).toMatch(
        /^\[lines 1-\d+ of 2000; .* Continue with offset: \d+, or pass limit\.\]$/
      );
      expect(Buffer.byteLength(paged.output)).toBeLessThan(MEMORY_VIEW_DEFAULT_PAGE_BYTES + 200);

      const limited = await run(fixture.tool, {
        command: "view",
        path: "/memories/global/long.md",
        limit: 2000,
      });
      expect(limited.success && limited.output.split("\n")).toHaveLength(2000);

      const ctx: MemoryScopeContext = {
        runtime: new LocalRuntime(fixture.checkout),
        checkoutCwd: fixture.checkout,
        workspaceId: "ws-tool",
        projectPath: FIXTURE_PROJECT_PATH,
      };
      const whole = await executeMemoryCommand(
        fixture.config.memoryService!,
        ctx,
        { command: "view", path: "/memories/global/long.md" },
        () => null
      );
      expect(whole.success && whole.output.split("\n")).toHaveLength(2000);
    });

    it("returns recoverable errors for missing required fields", async () => {
      using fixture = await createFixture();
      const cases: Array<Record<string, unknown>> = [
        { command: "view" },
        { command: "create", path: "/memories/global/x.md" },
        { command: "str_replace", path: "/memories/global/x.md" },
        { command: "insert", path: "/memories/global/x.md", insert_text: "y" },
        { command: "delete" },
        { command: "rename", new_path: "/memories/global/y.md" },
      ];
      for (const input of cases) {
        const result = await run(fixture.tool, input);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain("requires");
        }
      }
    });

    it("falls back to 'path' as the rename source", async () => {
      using fixture = await createFixture();
      await run(fixture.tool, {
        command: "create",
        path: "/memories/global/src.md",
        file_text: "x",
      });
      const renamed = await run(fixture.tool, {
        command: "rename",
        path: "/memories/global/src.md",
        new_path: "/memories/global/dst.md",
      });
      expect(renamed.success).toBe(true);
    });
  });

  describe("schema alias shims", () => {
    it("normalizes file_path/content/old_string/new_string to canonical fields", () => {
      const parsed = TOOL_DEFINITIONS.memory.schema.parse({
        command: "create",
        file_path: "/memories/global/a.md",
        content: "body",
        old_string: "from",
        new_string: "to",
      });
      expect(parsed.path).toBe("/memories/global/a.md");
      expect(parsed.file_text).toBe("body");
      expect(parsed.old_str).toBe("from");
      expect(parsed.new_str).toBe("to");
    });
  });

  describe("mode / sub-agent write policy matrix", () => {
    const MUTATING_INPUTS: Array<(scope: MemoryScope) => Record<string, unknown>> = [
      (scope) => ({ command: "create", path: `/memories/${scope}/m.md`, file_text: "x" }),
      (scope) => ({ command: "str_replace", path: `/memories/${scope}/m.md`, old_str: "a" }),
      (scope) => ({
        command: "insert",
        path: `/memories/${scope}/m.md`,
        insert_line: 0,
        insert_text: "x",
      }),
      (scope) => ({ command: "delete", path: `/memories/${scope}/m.md` }),
      (scope) => ({
        command: "rename",
        old_path: `/memories/${scope}/m.md`,
        new_path: `/memories/${scope}/n.md`,
      }),
    ];

    const MATRIX: Array<{ name: string; access: MemoryScopeAccess }> = [
      {
        name: "exec-like",
        access: resolveMemoryAccessPolicy({ planLike: false, editingCapable: true }),
      },
      {
        name: "plan-like",
        access: resolveMemoryAccessPolicy({ planLike: true, editingCapable: true }),
      },
      {
        name: "read-only",
        access: resolveMemoryAccessPolicy({ planLike: false, editingCapable: false }),
      },
    ];

    for (const { name, access } of MATRIX) {
      for (const scope of MEMORY_SCOPES) {
        const writable = access[scope] === "readwrite";

        it(`${name}: mutating commands on ${scope} scope are ${writable ? "allowed" : "rejected"}`, async () => {
          using fixture = await createFixture({
            memoryAccess: access,
            memoryScopes: MEMORY_SCOPES,
          });
          for (const makeInput of MUTATING_INPUTS) {
            const result = await run(fixture.tool, makeInput(scope));
            if (writable) {
              // The command may still fail for state reasons (e.g. missing
              // file), but never with the read-only policy error.
              if (!result.success) {
                expect(result.error).not.toContain("read-only");
              }
            } else {
              expect(result.success).toBe(false);
              if (!result.success) {
                expect(result.error).toContain("read-only");
              }
            }
          }
        });

        it(`${name}: view on ${scope} scope is always allowed`, async () => {
          using fixture = await createFixture({
            memoryAccess: access,
            memoryScopes: MEMORY_SCOPES,
          });
          const result = await run(fixture.tool, { command: "view", path: `/memories/${scope}` });
          expect(result.success).toBe(true);
        });
      }
    }

    it("defaults to read-only when no memoryAccess policy is configured", async () => {
      using fixture = await createFixture();
      fixture.config.memoryAccess = undefined;
      const tool = createMemoryTool(fixture.config);
      const result = await run(tool, {
        command: "create",
        path: "/memories/global/x.md",
        file_text: "x",
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("read-only");
      }
    });
  });

  describe("policy derivation", () => {
    it("maps the three agent classes onto the locked write matrix", () => {
      expect(resolveMemoryAccessPolicy({ planLike: false, editingCapable: true })).toEqual({
        global: "readwrite",
        project: "readwrite",
        workspace: "readwrite",
        session: "readwrite",
      });
      expect(resolveMemoryAccessPolicy({ planLike: true, editingCapable: true })).toEqual({
        global: "readwrite",
        project: "readwrite",
        workspace: "readwrite",
        session: "readwrite",
      });
      // Read-only agents still own their session checkpoint.
      expect(resolveMemoryAccessPolicy({ planLike: false, editingCapable: false })).toEqual({
        global: "read",
        project: "read",
        workspace: "read",
        session: "readwrite",
      });
    });
  });

  describe("dynamic description", () => {
    it("advertises the session-segment index in the tool description", async () => {
      using fixture = await createFixture();
      fixture.config.memoryIndexEntries = [
        { path: "/memories/global/lesson.md", description: "a lesson" },
        { path: "/memories/project/note.md", description: "" },
      ];
      const tool = createMemoryTool(fixture.config);
      expect(tool.description).toContain('- /memories/global/lesson.md — "a lesson"');
      expect(tool.description).toContain("- /memories/project/note.md");
      // The base description (protocol, scopes, commands) must stay intact.
      expect(tool.description).toContain(TOOL_DEFINITIONS.memory.description);
    });

    it("falls back to the base description when no index snapshot was resolved", async () => {
      using fixture = await createFixture();
      expect(fixture.config.memoryIndexEntries).toBeUndefined();
      expect(fixture.tool.description).toBe(TOOL_DEFINITIONS.memory.description);
    });
  });

  describe("session scope gating", () => {
    const CHECKPOINT = "/memories/session/checkpoint.md";

    it("hides the session scope outside token-budget mode", async () => {
      using fixture = await createFixture({ memoryScopes: resolveMemoryScopes(false) });
      fixture.config.memoryIndexEntries = [
        { path: CHECKPOINT, description: "checkpoint" },
        { path: "/memories/global/lesson.md", description: "a lesson" },
      ];
      const tool = createMemoryTool(fixture.config);
      expect(tool.description).not.toContain("/memories/session/");
      expect(tool.description).toContain("- /memories/global/lesson.md");

      const created = await run(tool, { command: "create", path: CHECKPOINT, file_text: "x" });
      expect(created).toMatchObject({ success: false });
      if (!created.success) expect(created.error).toContain("Invalid memory scope 'session'");
      const root = await run(tool, { command: "view", path: "/memories" });
      expect(root.success).toBe(true);
      if (root.success) expect(root.output).not.toContain("session/");
    });

    it("serves the session scope in token-budget mode", async () => {
      using fixture = await createFixture({ memoryScopes: resolveMemoryScopes(true) });
      fixture.config.memoryIndexEntries = [{ path: CHECKPOINT, description: "checkpoint" }];
      const tool = createMemoryTool(fixture.config);
      expect(tool.description).toContain(`- ${CHECKPOINT}`);

      const created = await run(tool, { command: "create", path: CHECKPOINT, file_text: "x" });
      expect(created.success).toBe(true);
      const root = await run(tool, { command: "view", path: "/memories" });
      expect(root.success).toBe(true);
      if (root.success) expect(root.output).toContain("- session/");
    });
  });

  describe("experiment gating", () => {
    async function getRegisteredTools(options: {
      memoryService?: MemoryService;
      memoryExperiment?: boolean;
    }): Promise<string[]> {
      using tempDir = new TestTempDir("test-memory-gating");
      const workspaceSessionDir = path.join(tempDir.path, "session");
      await fsPromises.mkdir(workspaceSessionDir, { recursive: true });
      const initStateManager = {
        waitForInit: () => Promise.resolve(),
      } as unknown as InitStateManager;
      // Agent Memory also registers session_history (scope "project"), which needs the
      // workspace's id and history, as every real tool build passes them.
      const history = await createTestHistoryService();
      try {
        const tools = await getToolsForModel(
          "noop:model",
          {
            sessionLocks: nodeSessionLocks,
            cwd: tempDir.path,
            runtime: new LocalRuntime(tempDir.path),
            runtimeTempDir: tempDir.path,
            workspaceSessionDir,
            workspaceId: "ws-gating",
            historyService: history.historyService,
            memoryService: options.memoryService,
            experiments: { memory: options.memoryExperiment },
          },
          "ws-gating",
          initStateManager
        );
        return Object.keys(tools);
      } finally {
        await history.cleanup();
      }
    }

    it("registers the memory tool when the experiment is on", async () => {
      using tempDir = new TestTempDir("test-memory-home");
      const memoryService = new MemoryService(
        new Config(tempDir.path),
        new MemoryMetaService(tempDir.path)
      );
      const tools = await getRegisteredTools({ memoryService, memoryExperiment: true });
      expect(tools).toContain("memory");
    });

    it("omits the memory tool when the experiment is off", async () => {
      using tempDir = new TestTempDir("test-memory-home");
      const memoryService = new MemoryService(
        new Config(tempDir.path),
        new MemoryMetaService(tempDir.path)
      );
      const tools = await getRegisteredTools({ memoryService, memoryExperiment: false });
      expect(tools).not.toContain("memory");
    });

    it("omits the memory tool when no MemoryService is configured", async () => {
      const tools = await getRegisteredTools({ memoryExperiment: true });
      expect(tools).not.toContain("memory");
    });
  });
});

describe("memory tool refinement journal", () => {
  it("threads the provider tool call id into the refinement row evidence", async () => {
    using fixture = await createFixture();
    const result = await run(fixture.tool, {
      command: "create",
      path: "/memories/global/notes.md",
      file_text: "hello",
    });
    expect(result.success).toBe(true);

    // Same session-dir resolution the service uses (Config path derivation is pure).
    const sessionDir = path.join(new Config(fixture.xumHome).sessionsDir, "ws-tool");
    const events = await readRefinementEvents(sessionDir);
    expect(events).toHaveLength(1);
    const evidence = RefinementEvidenceSchema.parse(events[0].data.evidence);
    expect(evidence.toolCallId).toBe("test-call-id");
    expect(evidence.toolName).toBe("memory");
  });

  it("hands rejectSecretLike to every mutating command", async () => {
    using fixture = await createFixture();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const ctx: MemoryScopeContext = {
      runtime: new LocalRuntime(fixture.checkout),
      checkoutCwd: fixture.checkout,
      workspaceId: "ws-tool",
      projectPath: FIXTURE_PROJECT_PATH,
    };
    const run = (input: MemoryCommandInput, guarded: boolean) =>
      executeMemoryCommand(
        fixture.config.memoryService!,
        ctx,
        input,
        () => null,
        undefined,
        guarded ? { rejectSecretLike: true } : undefined
      );
    const named = `/memories/global/${token}.md`;
    // Adding a credential-like name is refused (create, and a rename's destination)...
    expect(await run({ command: "create", path: named, file_text: "a\n" }, true)).toMatchObject({
      success: false,
    });
    expect(
      await run({ command: "create", path: "/memories/global/clean.md", file_text: "a\n" }, false)
    ).toMatchObject({ success: true });
    expect(
      await run({ command: "rename", old_path: "/memories/global/clean.md", new_path: named }, true)
    ).toMatchObject({ success: false });
    // ...and the guarded cleanups of files that already have one are not journaled.
    for (const setup of [named, `/memories/global/d/${token}.md`]) {
      expect(await run({ command: "create", path: setup, file_text: "a\n" }, false)).toMatchObject({
        success: true,
      });
    }
    const sessionDir = path.join(new Config(fixture.xumHome).sessionsDir, "ws-tool");
    const before = (await readRefinementEvents(sessionDir)).length;
    const cleanups: MemoryCommandInput[] = [
      { command: "insert", path: named, insert_line: 0, insert_text: "b" },
      { command: "str_replace", path: named, old_str: "a", new_str: "c" },
      { command: "rename", old_path: named, new_path: "/memories/global/moved.md" },
      { command: "delete", path: "/memories/global/d" },
    ];
    for (const input of cleanups) {
      expect(await run(input, true)).toMatchObject({ success: true });
    }

    expect(await readRefinementEvents(sessionDir)).toHaveLength(before);
  });
});

describe("memory tool sources", () => {
  // The project scope the history index derives from config: ws-tool and peer share a project,
  // other is in another one. Only projectScope runs, so the index's worker never starts.
  function withProjectHistory(fixture: MemoryToolFixture): Tool {
    const projects: ProjectsConfig["projects"] = new Map<string, ProjectConfig>([
      [
        FIXTURE_PROJECT_PATH,
        {
          workspaces: [
            { path: "/w/tool", id: "ws-tool", name: "tool" },
            { path: "/w/peer", id: "peer", name: "peer" },
          ],
        },
      ],
      ["/other/project", { workspaces: [{ path: "/w/other", id: "other", name: "other" }] }],
    ]);
    const sessionsDir = path.join(fixture.xumHome, "sessions");
    fixture.config.historyIndexService = new HistoryIndexService(
      { rootDir: fixture.xumHome, sessionsDir, loadConfigOrDefault: () => ({ projects }) },
      () => true
    );
    return createMemoryTool(fixture.config);
  }
  const lockFile = (fixture: MemoryToolFixture) =>
    path.join(fixture.xumHome, "memory", "global", "lock.md");

  it("records self: and same-project citations in the frontmatter, merged across edits", async () => {
    using fixture = await createFixture();
    const tool = withProjectHistory(fixture);

    expect(
      await run(tool, {
        command: "create",
        path: "/memories/global/lock.md",
        file_text: "---\ndescription: Lock facts\n---\nThe lock is stale after a crash.\n",
        sources: ["self:12", "peer:3"],
      })
    ).toMatchObject({ success: true });
    expect(
      await run(tool, {
        command: "insert",
        path: "/memories/global/lock.md",
        // Line 5: the create's own sources line is now part of the frontmatter.
        insert_line: 5,
        insert_text: "Delete it only after the pid check.",
        sources: ["self:12", "self:20"],
      })
    ).toMatchObject({ success: true });

    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toBe(
      "---\ndescription: Lock facts\nsources: [peer:3, ws-tool:12, ws-tool:20]\n---\n" +
        "The lock is stale after a crash.\nDelete it only after the pid check.\n"
    );
    const viewed = await run(tool, { command: "view", path: "/memories/global/lock.md" });
    expect(viewed.success && viewed.output).toContain("sources: [peer:3, ws-tool:12, ws-tool:20]");
  });

  it("refuses a citation of a workspace outside the caller's project", async () => {
    using fixture = await createFixture();
    const tool = withProjectHistory(fixture);
    await run(tool, { command: "create", path: "/memories/global/lock.md", file_text: "fact\n" });

    const result = await run(tool, {
      command: "str_replace",
      path: "/memories/global/lock.md",
      old_str: "fact",
      new_str: "fact two",
      sources: ["other:4"],
    });
    expect(result.success).toBe(false);
    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toBe("fact\n");
  });

  it("accepts only self: citations without a project history index", async () => {
    using fixture = await createFixture();
    const refused = await run(fixture.tool, {
      command: "create",
      path: "/memories/global/lock.md",
      file_text: "fact\n",
      sources: ["peer:3"],
    });
    expect(refused.success).toBe(false);
    expect(await pathExists(lockFile(fixture))).toBe(false);

    const created = await run(fixture.tool, {
      command: "create",
      path: "/memories/global/lock.md",
      file_text: "fact\n",
      sources: ["self:7"],
    });
    expect(created.success).toBe(true);
    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toContain("sources: [ws-tool:7]");
  });

  // An older build, and every write path here that does not cite (harvest, refine, the Memory
  // tab), edits memory as text: the sources line must survive an edit that never mentions it.
  it("keeps the sources line through an edit that ignores sources", async () => {
    using fixture = await createFixture();
    const tool = withProjectHistory(fixture);
    await run(tool, {
      command: "create",
      path: "/memories/global/lock.md",
      file_text: "---\ndescription: Lock facts\n---\nstale after a crash\n",
      sources: ["self:12"],
    });
    const ctx: MemoryScopeContext = {
      runtime: new LocalRuntime(fixture.checkout),
      checkoutCwd: fixture.checkout,
      workspaceId: "ws-tool",
      projectPath: FIXTURE_PROJECT_PATH,
    };

    const edited = await executeMemoryCommand(
      fixture.config.memoryService!,
      ctx,
      {
        command: "str_replace",
        path: "/memories/global/lock.md",
        old_str: "a crash",
        new_str: "a reboot",
      },
      () => null
    );
    expect(edited.success).toBe(true);
    const content = await fsPromises.readFile(lockFile(fixture), "utf-8");
    expect(content).toBe(
      "---\ndescription: Lock facts\nsources: [ws-tool:12]\n---\nstale after a reboot\n"
    );
    expect(extractMemoryDescription(content)).toBe("Lock facts");
  });

  it("refuses malformed and out-of-project sources; accepts self: and peer ones", async () => {
    using fixture = await createFixture();
    const tool = withProjectHistory(fixture);
    const bad = [
      "other:3",
      "gone:1",
      "peer",
      "peer:",
      "peer:-1",
      "peer:1.5",
      ":4",
      "peer:1:2",
      "../x:1",
      "p eer:1",
      "self",
      "self:x",
      "peer:1234567890123456",
    ];
    for (const [i, entry] of bad.entries()) {
      const result = await run(tool, {
        command: "create",
        path: `/memories/global/bad-${i}.md`,
        file_text: "fact\n",
        sources: [entry],
      });
      expect({ entry, success: result.success }).toEqual({ entry, success: false });
    }
    expect(
      await run(tool, {
        command: "create",
        path: "/memories/global/lock.md",
        file_text: "fact\n",
        sources: ["self:7", "peer:003"],
      })
    ).toMatchObject({ success: true });
  });

  // A sources: line is file text too: what a write adds there passes the `sources` input's check.
  it("checks the citations a write's text adds to the sources: line", async () => {
    using fixture = await createFixture();
    const tool = withProjectHistory(fixture);
    const created = await run(tool, {
      command: "create",
      path: "/memories/global/lock.md",
      file_text: "---\ndescription: d\nsources: [other:3, gone:9]\n---\nfact\n",
    });
    expect(created.success).toBe(false);
    expect(await pathExists(lockFile(fixture))).toBe(false);

    // self: resolves to the caller, as in the input; a peer of the project is readable.
    expect(
      await run(tool, {
        command: "create",
        path: "/memories/global/lock.md",
        file_text: "---\ndescription: d\nsources: [self:4, peer:3]\n---\nfact\n",
      })
    ).toMatchObject({ success: true });
    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toBe(
      "---\ndescription: d\nsources: [ws-tool:4, peer:3]\n---\nfact\n"
    );

    const added = await run(tool, {
      command: "str_replace",
      path: "/memories/global/lock.md",
      old_str: "sources: [ws-tool:4, peer:3]",
      new_str: "sources: [ws-tool:4, peer:3, other:1]",
    });
    expect(added.success).toBe(false);
    // Removing a citation through text stays allowed.
    expect(
      await run(tool, {
        command: "str_replace",
        path: "/memories/global/lock.md",
        old_str: "sources: [ws-tool:4, peer:3]",
        new_str: "sources: [peer:3]",
      })
    ).toMatchObject({ success: true });
    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toBe(
      "---\ndescription: d\nsources: [peer:3]\n---\nfact\n"
    );
  });

  // Harvest and refine cannot check a citation: they keep and drop them, never add one.
  it("refuses a citation added as text by a caller without a source check", async () => {
    using fixture = await createFixture();
    await fsPromises.mkdir(path.dirname(lockFile(fixture)), { recursive: true });
    await fsPromises.writeFile(lockFile(fixture), "---\nsources: [peer:3, peer:4]\n---\nfact\n");
    const ctx: MemoryScopeContext = {
      runtime: new LocalRuntime(fixture.checkout),
      checkoutCwd: fixture.checkout,
      workspaceId: "ws-tool",
      projectPath: FIXTURE_PROJECT_PATH,
    };
    const edit = (old_str: string, new_str: string) =>
      executeMemoryCommand(
        fixture.config.memoryService!,
        ctx,
        { command: "str_replace", path: "/memories/global/lock.md", old_str, new_str },
        () => null
      );

    expect((await edit("peer:4]", "peer:4, peer:5]")).success).toBe(false);
    expect((await edit("fact", "fact two")).success).toBe(true);
    expect((await edit("[peer:3, ", "[")).success).toBe(true);
    expect(await fsPromises.readFile(lockFile(fixture), "utf-8")).toBe(
      "---\nsources: [peer:4]\n---\nfact two\n"
    );
  });

  // Fail closed: a caller with no source policy must not drop citations or store unchecked ones.
  it("refuses sources where the caller resolved none", async () => {
    using fixture = await createFixture();
    const ctx: MemoryScopeContext = {
      runtime: new LocalRuntime(fixture.checkout),
      checkoutCwd: fixture.checkout,
      workspaceId: "ws-tool",
      projectPath: FIXTURE_PROJECT_PATH,
    };
    const unresolved = await executeMemoryCommand(
      fixture.config.memoryService!,
      ctx,
      {
        command: "create",
        path: "/memories/global/lock.md",
        file_text: "fact\n",
        sources: ["x:1"],
      },
      () => null
    );
    expect(unresolved.success).toBe(false);
    expect(await pathExists(lockFile(fixture))).toBe(false);

    const onView = await run(fixture.tool, {
      command: "view",
      path: "/memories/global/",
      sources: ["self:1"],
    });
    expect(onView.success).toBe(false);
  });
});
