import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it, expect } from "bun:test";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { FileStat, Runtime } from "@/node/runtime/Runtime";
import {
  validatePlanModeAccess,
  validateFileSize,
  resolveFileToolPath,
  resolvePathWithinCwd,
  MAX_FILE_SIZE,
} from "./fileCommon";
import { createTestToolConfig, TestTempDir } from "./testHelpers";
import { fileToolSandboxContext } from "@/node/services/agentSandbox/fileToolSandbox";
import type { AgentSandboxPolicy } from "@/node/runtime/sandbox/agentSandboxTargets";
// A static import, not a require("...?real=1") copy: Bun's LCOV keeps only the last-loaded copy of
// a file, so a copy would replace runtimeFactory.test.ts's coverage of runtimeFactory.ts.
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";

describe("fileCommon", () => {
  describe("validateFileSize", () => {
    it("should return null for files within size limit", () => {
      const stats: FileStat = {
        size: 1024, // 1KB
        modifiedTime: new Date(),
        isDirectory: false,
      };

      expect(validateFileSize(stats)).toBeNull();
    });

    it("should return null for files at exactly the limit", () => {
      const stats: FileStat = {
        size: MAX_FILE_SIZE,
        modifiedTime: new Date(),
        isDirectory: false,
      };

      expect(validateFileSize(stats)).toBeNull();
    });

    it("should return error for files exceeding size limit", () => {
      const stats: FileStat = {
        size: MAX_FILE_SIZE + 1,
        modifiedTime: new Date(),
        isDirectory: false,
      };

      const result = validateFileSize(stats);
      expect(result).not.toBeNull();
      expect(result?.error).toContain("too large");
      expect(result?.error).toContain("system tools");
    });

    it("should include size information in error message", () => {
      const stats: FileStat = {
        size: MAX_FILE_SIZE * 2, // 2MB
        modifiedTime: new Date(),
        isDirectory: false,
      };

      const result = validateFileSize(stats);
      expect(result?.error).toContain("2.00MB");
      expect(result?.error).toContain("1.00MB");
    });

    it("should suggest alternative tools in error message", () => {
      const stats: FileStat = {
        size: MAX_FILE_SIZE + 1,
        modifiedTime: new Date(),
        isDirectory: false,
      };

      const result = validateFileSize(stats);
      expect(result?.error).toContain("grep");
      expect(result?.error).toContain("sed");
    });
  });

  describe("resolveFileToolPath", () => {
    const cwd = "/workspace/project";
    const runtime = createRuntime({ type: "local", srcBaseDir: cwd });

    it("keeps resolving configured plan files outside cwd", () => {
      const planFilePath = "/home/user/.mux/plans/plan.md";
      const result = resolveFileToolPath(planFilePath, cwd, runtime);

      expect(result.resolvedPath).toBe(planFilePath);
    });

    it("keeps resolving unrelated absolute paths outside cwd", () => {
      const otherPath = "/home/user/.mux/plans/other.md";
      const result = resolveFileToolPath(otherPath, cwd, runtime);

      expect(result.resolvedPath).toBe(otherPath);
    });

    it("resolves relative paths that traverse outside cwd", () => {
      const result = resolveFileToolPath("../plans/ancestor.md", cwd, runtime);

      expect(result.resolvedPath).toBe("/workspace/plans/ancestor.md");
    });
  });

  describe("resolvePathWithinCwd under the agent sandbox", () => {
    // A stand-in home under a temp folder, so the policy never names the developer's real home.
    async function sandboxFixture(temp: TestTempDir) {
      const root = await fs.realpath(temp.path);
      const home = path.join(root, "home");
      const workspace = path.join(home, "ws");
      const tools = path.join(home, "tools");
      const secretDir = path.join(home, "secret");
      const plans = path.join(home, "plans");
      const outputs = path.join(home, "outputs");
      for (const dir of [workspace, tools, secretDir, plans, outputs]) {
        await fs.mkdir(dir, { recursive: true });
      }
      await fs.symlink(secretDir, path.join(workspace, "secret-link"));
      await fs.symlink(path.join(secretDir, "new.txt"), path.join(workspace, "dangling-link"));
      await fs.symlink(path.join(workspace, "loop-b"), path.join(workspace, "loop-a"));
      await fs.symlink(path.join(workspace, "loop-a"), path.join(workspace, "loop-b"));
      const policy: AgentSandboxPolicy = {
        writeRoots: [workspace],
        gitCommonDirs: [],
        denyWrite: [],
        denyRead: [home],
        allowRead: [workspace, tools],
        network: "allowlist",
        allowedHosts: [],
        allowLocalBinding: true,
      };
      const runtime = createRuntime({ type: "local", srcBaseDir: workspace });
      runtime.agentSandboxPolicy = () => policy;
      const sandbox = {
        exemptPaths: [path.join(plans, "plan.md")],
        readExemptPaths: [path.join(plans, "ancestor.md"), outputs],
      };
      return { home, workspace, runtime, sandbox, policy };
    }

    const cases: Array<{
      name: string;
      target: (home: string) => string;
      access: "read" | "write";
      allowed: boolean;
    }> = [
      { name: "reads in the workspace", target: () => "src/a.ts", access: "read", allowed: true },
      { name: "writes in the workspace", target: () => "src/a.ts", access: "write", allowed: true },
      {
        name: "reads a closed folder",
        target: (home) => path.join(home, "secret", "key"),
        access: "read",
        allowed: false,
      },
      {
        name: "reads a read-only folder",
        target: (home) => path.join(home, "tools", "bin"),
        access: "read",
        allowed: true,
      },
      {
        name: "writes a read-only folder",
        target: (home) => path.join(home, "tools", "bin"),
        access: "write",
        allowed: false,
      },
      {
        name: "reads through a link that points out of the workspace",
        target: () => "secret-link/key",
        access: "read",
        allowed: false,
      },
      {
        name: "writes through a dangling link that points out of the workspace",
        target: () => "dangling-link",
        access: "write",
        allowed: false,
      },
      // A link loop has no real path, so the check fails closed instead of chasing it forever.
      {
        name: "writes through a link loop",
        target: () => "loop-a",
        access: "write",
        allowed: false,
      },
      {
        name: "writes the plan file",
        target: (home) => path.join(home, "plans", "plan.md"),
        access: "write",
        allowed: true,
      },
      {
        name: "reads an ancestor plan file",
        target: (home) => path.join(home, "plans", "ancestor.md"),
        access: "read",
        allowed: true,
      },
      {
        name: "writes an ancestor plan file",
        target: (home) => path.join(home, "plans", "ancestor.md"),
        access: "write",
        allowed: false,
      },
      {
        name: "reads bash overflow output",
        target: (home) => path.join(home, "outputs", "bash-1.txt"),
        access: "read",
        allowed: true,
      },
    ];

    for (const testCase of cases) {
      it(`${testCase.allowed ? "allows" : "blocks"}: ${testCase.name}`, async () => {
        using temp = new TestTempDir("file-sandbox");
        const fixture = await sandboxFixture(temp);
        const outcome = await resolvePathWithinCwd(
          testCase.target(fixture.home),
          fixture.workspace,
          fixture.runtime,
          testCase.access,
          fixture.sandbox
        ).then(
          () => "allowed",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
        if (testCase.allowed) {
          expect(outcome).toBe("allowed");
        } else {
          expect(outcome).toMatch(/The agent sandbox blocks/);
        }
      });
    }

    it("blocks writes through a plan file that is a link out of the plan folder", async () => {
      using temp = new TestTempDir("file-sandbox");
      const fixture = await sandboxFixture(temp);
      const planFile = path.join(fixture.home, "plans", "plan.md");
      await fs.symlink(path.join(fixture.home, "secret", "config"), planFile);

      const outcome = await resolvePathWithinCwd(
        planFile,
        fixture.workspace,
        fixture.runtime,
        "write",
        fixture.sandbox
      ).then(
        () => "allowed",
        (error: unknown) => String(error)
      );
      expect(outcome).toMatch(/The agent sandbox blocks writes/);
    });

    // Bash opens the folders on its PATH under ~ for reads, so the file tools must too.
    it("allows reads of a folder on the PATH that bash starts with", async () => {
      using temp = new TestTempDir("file-sandbox");
      const fixture = await sandboxFixture(temp);
      const bin = path.join(fixture.home, "secret");
      fixture.runtime.agentSandboxPolicy = (input) => ({
        ...fixture.policy,
        allowRead: [...fixture.policy.allowRead, ...(input.pathEnv ?? "").split(path.delimiter)],
      });
      const config: ToolConfiguration = {
        ...createTestToolConfig(fixture.workspace, { runtime: fixture.runtime }),
        secrets: { PATH: `${bin}${path.delimiter}/usr/bin` },
      };

      const outcome = await resolvePathWithinCwd(
        path.join(bin, "tool"),
        fixture.workspace,
        fixture.runtime,
        "read",
        fileToolSandboxContext(config)
      ).then(
        () => "allowed",
        (error: unknown) => String(error)
      );
      expect(outcome).toBe("allowed");
    });

    // A project secret can move a credential store into the workspace, as it does for bash.
    it("builds the policy from the environment that bash starts with", async () => {
      using temp = new TestTempDir("file-sandbox");
      const fixture = await sandboxFixture(temp);
      const token = path.join(fixture.workspace, "hf-token");
      fixture.runtime.agentSandboxPolicy = (input) => ({
        ...fixture.policy,
        denyRead: [...fixture.policy.denyRead, input.env?.HF_TOKEN_PATH ?? fixture.home],
      });
      const config: ToolConfiguration = {
        ...createTestToolConfig(fixture.workspace, { runtime: fixture.runtime }),
        // Not the workspace, whose reads it would exempt.
        runtimeTempDir: path.join(fixture.home, "outputs"),
        secrets: { HF_TOKEN_PATH: token },
      };

      const outcome = await resolvePathWithinCwd(
        token,
        fixture.workspace,
        fixture.runtime,
        "read",
        fileToolSandboxContext(config)
      ).then(
        () => "allowed",
        (error: unknown) => String(error)
      );
      expect(outcome).toMatch(/The agent sandbox blocks reads/);
    });

    it("checks nothing when no sandbox applies", async () => {
      using temp = new TestTempDir("file-sandbox");
      const fixture = await sandboxFixture(temp);
      fixture.runtime.agentSandboxPolicy = () => null;
      const secret = path.join(fixture.home, "secret", "key");

      expect(
        (await resolvePathWithinCwd(secret, fixture.workspace, fixture.runtime, "write"))
          .resolvedPath
      ).toBe(secret);
    });

    // SSH and the other remote runtimes have no agent sandbox at all.
    it("checks nothing on a runtime without an agent sandbox", async () => {
      const sshRuntime = createRuntime({
        type: "ssh",
        host: "user@localhost",
        srcBaseDir: "/home/user/mux",
        identityFile: "/tmp/fake-key",
      });

      expect(
        (
          await resolvePathWithinCwd(
            "/home/user/.ssh/id_rsa",
            "/home/user/mux/p/b",
            sshRuntime,
            "write"
          )
        ).resolvedPath
      ).toBe("/home/user/.ssh/id_rsa");
    });
  });

  describe("resolveFileToolPath spellings", () => {
    const cwd = "/workspace/project";
    const runtime = createRuntime({ type: "local", srcBaseDir: cwd });
    // The spelling a warning offers or used: it quotes that spelling first.
    const offered = (warning: string | undefined) => /'([^']*)'/.exec(warning ?? "")?.[1];

    it("resolves an absolute path inside cwd as written, and offers a relative spelling of that file", () => {
      for (const [asked, file] of [
        ["/workspace/project/src/file.ts", "/workspace/project/src/file.ts"],
        ["/workspace/project//src/file.ts", "/workspace/project/src/file.ts"],
        ["/workspace/project/~/notes.md", "/workspace/project/~/notes.md"],
        ["/workspace/project/ notes.md", "/workspace/project/ notes.md"],
        ["/workspace/project/workspace/project/x.ts", "/workspace/project/workspace/project/x.ts"],
      ]) {
        const result = resolveFileToolPath(asked, cwd, runtime);
        expect(result.resolvedPath).toBe(file);
        const spelling = offered(result.warning);
        expect(spelling).toBeDefined();
        expect(resolveFileToolPath(spelling ?? "", cwd, runtime).resolvedPath).toBe(file);
      }
    });

    it("gives no warning for a path it uses as asked", () => {
      for (const asked of [
        "src/file.ts",
        "./src/file.ts",
        "../outside.ts",
        "/etc/passwd",
        "/workspace/project",
        "/workspace/project2/file.ts",
      ]) {
        expect(resolveFileToolPath(asked, cwd, runtime).warning).toBeUndefined();
      }
    });

    it("drops blanks at either end, and its warning names the spelling it used", () => {
      const result = resolveFileToolPath("  src/file.ts\n", cwd, runtime);
      expect(result.resolvedPath).toBe("/workspace/project/src/file.ts");
      expect(offered(result.warning)).toBe("src/file.ts");
    });

    it("reports a path that names the same file when a tool is given it back", () => {
      // A name that ends in a blank: the reported path must survive the trim.
      const result = resolveFileToolPath("src/file.ts /", cwd, runtime);
      expect(result.resolvedPath).toBe("/workspace/project/src/file.ts ");
      expect(resolveFileToolPath(result.reportedPath, cwd, runtime).resolvedPath).toBe(
        result.resolvedPath
      );
    });

    it("offers a relative spelling of the file on SSH too", () => {
      const sshRuntime = createRuntime({
        type: "ssh",
        host: "user@localhost",
        srcBaseDir: "/home/user/mux",
        identityFile: "/tmp/fake-key",
      });
      const sshCwd = "/home/user/mux/project/branch";
      const result = resolveFileToolPath(
        "/home/user/mux/project/branch//src/file.ts",
        sshCwd,
        sshRuntime
      );
      expect(path.posix.normalize(result.resolvedPath)).toBe(`${sshCwd}/src/file.ts`);
      const spelling = offered(result.warning) ?? "";
      expect(
        path.posix.normalize(resolveFileToolPath(spelling, sshCwd, sshRuntime).resolvedPath)
      ).toBe(`${sshCwd}/src/file.ts`);
      expect(resolveFileToolPath("src/file.ts", sshCwd, sshRuntime).warning).toBeUndefined();
    });
  });

  describe("validatePlanModeAccess", () => {
    const planFilePath = "~/.mux/plans/plan.md";
    const resolvedPlanFilePath = "/home/user/.mux/plans/plan.md";

    const mockRuntime = {
      resolvePath: (targetPath: string): Promise<string> => {
        if (targetPath === planFilePath) {
          return Promise.resolve(resolvedPlanFilePath);
        }
        if (targetPath === resolvedPlanFilePath) {
          return Promise.resolve(resolvedPlanFilePath);
        }
        if (targetPath === "src/main.ts") {
          return Promise.resolve("/home/user/project/src/main.ts");
        }
        return Promise.resolve(targetPath);
      },
    } as unknown as Runtime;

    const planModeConfig: ToolConfiguration = {
      sessionLocks: nodeSessionLocks,
      cwd: "/home/user/project",
      runtime: mockRuntime,
      runtimeTempDir: "/tmp",
      planFileOnly: true,
      planFilePath,
    };

    const execConfig: ToolConfiguration = {
      ...planModeConfig,
      planFileOnly: false,
    };

    it("should allow editing the configured plan file outside plan mode", async () => {
      expect(await validatePlanModeAccess(planFilePath, execConfig)).toBeNull();
      expect(await validatePlanModeAccess(resolvedPlanFilePath, execConfig)).toBeNull();
    });

    it("should allow editing when filePath is exactly planFilePath in plan mode", async () => {
      expect(await validatePlanModeAccess(planFilePath, planModeConfig)).toBeNull();
    });

    it("should reject alternate paths that resolve to the plan file in plan mode", async () => {
      const result = await validatePlanModeAccess(resolvedPlanFilePath, planModeConfig);
      expect(result).not.toBeNull();
      expect(result?.error).toContain("exact plan file path");
      expect(result?.error).toContain(planFilePath);
      expect(result?.error).toContain(resolvedPlanFilePath);
      expect(result?.error).toContain("resolves to the plan file");
    });

    it("should reject non-plan files in plan mode", async () => {
      const result = await validatePlanModeAccess("src/main.ts", planModeConfig);
      expect(result).not.toBeNull();
      expect(result?.error).toContain("only the plan file can be edited");
      expect(result?.error).toContain("exact plan file path");
      expect(result?.error).toContain(planFilePath);
      expect(result?.error).toContain("src/main.ts");
    });
  });
});
