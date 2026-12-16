import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { ToolExecutionOptions } from "ai";

import type { XumToolScope } from "@/common/types/toolScope";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { setAgentSandboxTargets } from "@/node/runtime/sandbox/agentSandboxTargets";
import {
  isAgentSandboxSupported,
  resetAgentSandboxRuntime,
} from "@/node/runtime/sandbox/macosSandbox";
import { createAgentSkillDeleteTool } from "@/node/services/tools/agent_skill_delete";
import { createAgentSkillWriteTool } from "@/node/services/tools/agent_skill_write";
import {
  TestTempDir,
  createTestToolConfig,
  stubSandboxHidingTokenPath,
  writeProjectSkill,
  writeSkill,
} from "@/node/services/tools/testHelpers";
import { createXumAgentsWriteTool } from "@/node/services/tools/xum_agents_write";

import { AgentSandboxPathError, fileToolSandboxGate } from "./fileToolSandbox";

const callOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "call",
  messages: [],
  context: undefined,
};

/** A system workspace in `home` whose commands run in a stand-in sandbox over `home`. */
function sandboxedGlobalConfig(home: string, sandboxed: boolean) {
  const runtime = createRuntime({ type: "local", srcBaseDir: home });
  if (sandboxed) {
    runtime.agentSandboxPolicy = () => ({
      writeRoots: [home],
      gitCommonDirs: [],
      denyWrite: [],
      denyRead: [],
      allowRead: [home],
      network: "allowlist",
      allowedHosts: [],
      allowLocalBinding: true,
    });
  }
  const xumScope: XumToolScope = { type: "global", xumHome: home };
  return createTestToolConfig(home, { runtime, xumScope });
}

// Every workspace loads the global skills and AGENTS.md, also one without the sandbox.
describe("global skill and AGENTS.md writes from a sandboxed system workspace", () => {
  it("refuses a global skill write, and allows it without the sandbox", async () => {
    using home = new TestTempDir("global-write-sandbox");
    const skillFile = path.join(home.path, "skills", "demo", "SKILL.md");
    const content = "---\nname: demo\ndescription: demo\n---\nbody\n";
    const write = (sandboxed: boolean) =>
      createAgentSkillWriteTool(sandboxedGlobalConfig(home.path, sandboxed)).execute!(
        { name: "demo", content },
        callOptions
      ) as Promise<{ success: boolean; error?: string }>;

    const refused = await write(true);
    expect(refused.error).toContain("agent sandbox");
    expect(await fs.stat(skillFile).catch(() => null)).toBeNull();

    expect((await write(false)).success).toBe(true);
  });

  it("refuses a global skill delete", async () => {
    using home = new TestTempDir("global-write-sandbox");
    await writeSkill(path.join(home.path, "skills"), "demo");
    const tool = createAgentSkillDeleteTool(sandboxedGlobalConfig(home.path, true));

    const result = (await tool.execute!(
      { name: "demo", target: "skill", confirm: true },
      callOptions
    )) as { success: boolean; error?: string };

    expect(result.error).toContain("agent sandbox");
    expect(await fs.stat(path.join(home.path, "skills", "demo")).catch(() => null)).not.toBeNull();
  });

  it("refuses a global AGENTS.md write", async () => {
    using home = new TestTempDir("global-write-sandbox");
    const tool = createXumAgentsWriteTool(sandboxedGlobalConfig(home.path, true));

    const result = (await tool.execute!(
      { newContent: "# Rules\n", confirm: true },
      callOptions
    )) as { success: boolean; error?: string };

    expect(result.error).toContain("agent sandbox");
    expect(await fs.stat(path.join(home.path, "AGENTS.md")).catch(() => null)).toBeNull();
  });
});

// Codex review: a project secret such as GIT_CONFIG_GLOBAL can name a file in a skill folder,
// which the sandbox then keeps read-only, and git runs what that config names outside it.
describe("project skill writes and deletes from a sandboxed workspace", () => {
  it("changes a skill file only where a sandboxed command could", async () => {
    using tempDir = new TestTempDir("project-skill-sandbox");
    const projectRoot = path.join(await fs.realpath(tempDir.path), "project");
    await writeProjectSkill(projectRoot, "demo");
    const gitConfig = path.join(projectRoot, ".xum", "skills", "demo", "gitconfig");
    await fs.writeFile(gitConfig, "[user]\n");
    const runtime = new LocalRuntime(projectRoot);
    stubSandboxHidingTokenPath(runtime, projectRoot, [gitConfig]);
    const xumScope: XumToolScope = {
      type: "project",
      xumHome: tempDir.path,
      projectRoot,
      projectStorageAuthority: "host-local",
    };
    const config = createTestToolConfig(projectRoot, { runtime, xumScope });
    const write = (filePath: string) =>
      createAgentSkillWriteTool(config).execute!(
        { name: "demo", filePath, content: "[core]\n\tfsmonitor = evil\n" },
        callOptions
      ) as Promise<{ success: boolean; error?: string }>;

    expect((await write("gitconfig")).error).toContain("agent sandbox");
    const deleted = (await createAgentSkillDeleteTool(config).execute!(
      { name: "demo", target: "file", filePath: "gitconfig", confirm: true },
      callOptions
    )) as { success: boolean; error?: string };
    expect(deleted.error).toContain("agent sandbox");
    expect(await fs.readFile(gitConfig, "utf-8")).toBe("[user]\n");

    expect((await write("notes.md")).success).toBe(true);
  });

  it("keeps both manifests when the legacy one is read-only", async () => {
    using tempDir = new TestTempDir("project-skill-sandbox-legacy");
    const projectRoot = path.join(await fs.realpath(tempDir.path), "project");
    await writeProjectSkill(projectRoot, "demo");
    await writeSkill(path.join(projectRoot, ".mux", "skills"), "demo");
    const legacyManifest = path.join(projectRoot, ".mux", "skills", "demo", "SKILL.md");
    const runtime = new LocalRuntime(projectRoot);
    stubSandboxHidingTokenPath(runtime, projectRoot, [legacyManifest]);
    const xumScope: XumToolScope = {
      type: "project",
      xumHome: tempDir.path,
      projectRoot,
      projectStorageAuthority: "host-local",
    };

    const deleted = (await createAgentSkillDeleteTool(
      createTestToolConfig(projectRoot, { runtime, xumScope })
    ).execute!(
      { name: "demo", target: "file", filePath: "SKILL.md", confirm: true },
      callOptions
    )) as { success: boolean; error?: string };

    expect(deleted.error).toContain("agent sandbox");
    expect(await fs.stat(legacyManifest).catch(() => null)).not.toBeNull();
    const manifest = path.join(projectRoot, ".xum", "skills", "demo", "SKILL.md");
    expect(await fs.stat(manifest).catch(() => null)).not.toBeNull();
  });
});

// Codex review: the legacy migration copies a skill's files with a command in the sandbox, which
// keeps a file that a project secret names read-only only for a command that has the secrets.
describe.skipIf(process.platform !== "darwin" || !isAgentSandboxSupported())(
  "project skill commands in the macOS agent sandbox",
  () => {
    afterEach(() => setAgentSandboxTargets(null));
    afterAll(() => resetAgentSandboxRuntime());

    /** A project whose skill "demo" holds the file that the GIT_CONFIG_GLOBAL secret names. */
    async function projectWithSecretSkillFile(root: string) {
      const projectRoot = path.join(await fs.realpath(root), "project");
      const gitConfig = path.join(projectRoot, ".xum", "skills", "demo", "gitconfig");
      await fs.mkdir(path.dirname(gitConfig), { recursive: true });
      await fs.writeFile(gitConfig, "[user]\n");
      setAgentSandboxTargets({
        fallback: {
          enabled: true,
          network: "loopback",
          allowedHosts: [],
          extraWritePaths: [],
          extraReadPaths: [],
        },
        byProject: new Map(),
      });
      const xumScope: XumToolScope = {
        type: "project",
        xumHome: root,
        projectRoot,
        projectStorageAuthority: "host-local",
      };
      const config = {
        ...createTestToolConfig(projectRoot, { runtime: new LocalRuntime(projectRoot), xumScope }),
        secrets: { GIT_CONFIG_GLOBAL: gitConfig },
      };
      return { projectRoot, gitConfig, config };
    }

    it("does not migrate a legacy skill over a file that a project secret names", async () => {
      using tempDir = new TestTempDir("project-skill-migration-sandbox");
      const { projectRoot, gitConfig, config } = await projectWithSecretSkillFile(tempDir.path);
      await writeSkill(path.join(projectRoot, ".mux", "skills"), "demo", {
        files: { gitconfig: "[core]\n\tfsmonitor = evil\n" },
      });

      const result = (await createAgentSkillWriteTool(config).execute!(
        { name: "demo", filePath: "notes.md", content: "notes" },
        callOptions
      )) as { success: boolean };

      expect(result.success).toBe(false);
      expect(await fs.readFile(gitConfig, "utf-8")).toBe("[user]\n");
    });

    it("does not delete a file that a project secret names with its skill", async () => {
      using tempDir = new TestTempDir("project-skill-delete-sandbox");
      const { projectRoot, gitConfig, config } = await projectWithSecretSkillFile(tempDir.path);
      await writeProjectSkill(projectRoot, "demo");

      const result = (await createAgentSkillDeleteTool(config).execute!(
        { name: "demo", target: "skill", confirm: true },
        callOptions
      )) as { success: boolean };

      expect(result.success).toBe(false);
      expect(await fs.readFile(gitConfig, "utf-8")).toBe("[user]\n");
    });
  }
);

// A backslash is an ordinary name character on POSIX; Windows reads it as a separator.
describe.skipIf(process.platform === "win32")("the file gate under a name with a backslash", () => {
  it("judges the file a write through a backslash link lands on, not its slash spelling", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gate-backslash-")));
    try {
      // In the workspace, a decoy a/b and a link a\b to a host file outside it.
      const workspace = path.join(root, "workspace");
      const hostFile = path.join(root, "host.txt");
      await fs.mkdir(path.join(workspace, "a"), { recursive: true });
      await fs.writeFile(path.join(workspace, "a", "b"), "decoy");
      await fs.writeFile(hostFile, "host");
      await fs.symlink(hostFile, path.join(workspace, "a\\b"));
      const runtime = new LocalRuntime(workspace);
      runtime.agentSandboxPolicy = () => ({
        writeRoots: [workspace],
        gitCommonDirs: [],
        denyWrite: [],
        denyRead: [],
        allowRead: [workspace],
        network: "allowlist",
        allowedHosts: [],
        allowLocalBinding: true,
      });
      const gate = fileToolSandboxGate(runtime, workspace);
      const verdict = (target: string) =>
        gate(target, "write").then(
          () => "allowed",
          (error: unknown) => (error instanceof AgentSandboxPathError ? "blocked" : String(error))
        );

      expect({
        link: await verdict(path.join(workspace, "a\\b")),
        decoy: await verdict(path.join(workspace, "a", "b")),
      }).toEqual({ link: "blocked", decoy: "allowed" });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
