/**
 * `xum run -r "docker <image>"` end to end: the CLI creates a container for the run,
 * sends its turn into that container, and removes the container when the run ends.
 *
 * The model is a loopback OpenAI-compatible fixture, so no provider key is needed;
 * Docker and the runtime tests' fixture image (bash + git) are.
 */

import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import { execFileSync, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { shouldRunIntegrationTests } from "../testUtils";
import { isDockerAvailable } from "../runtime/test-fixtures/ssh-fixture";

const INDEX_ENTRY = path.resolve(__dirname, "../../src/cli/index.ts");
const IMAGE = "mux-ssh-test";
const MOCK_PROVIDER = "local-mock";
const MOCK_MODEL = "mock-model";

const describeIntegration = shouldRunIntegrationTests() ? describe : describe.skip;

function writeText(response: http.ServerResponse, text: string): void {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1,
    model: MOCK_MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  response.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: text }, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
  response.end("data: [DONE]\n\n");
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    const proc = spawn("bun", [INDEX_ENTRY, "run", ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    proc.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    proc.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

function containersNamedFor(projectName: string): string[] {
  return execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8" })
    .split("\n")
    .filter((name) => name.startsWith(`mux-${projectName}-`));
}

describeIntegration("xum run with the docker runtime", () => {
  let tmp: string;
  let fixture: http.Server;

  beforeAll(async () => {
    if (!(await isDockerAvailable())) {
      throw new Error("Docker is required for the xum run docker integration test");
    }
    execFileSync("docker", [
      "build",
      "-t",
      IMAGE,
      path.resolve(__dirname, "../runtime/test-fixtures/ssh-server"),
    ]);
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xum-run-docker-"));
    fixture = http.createServer((request, response) => {
      request.resume();
      request.on("end", () => writeText(response, "Done in the container."));
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  }, 180_000);

  afterAll(async () => {
    fixture?.closeAllConnections();
    await new Promise<void>((resolve) => (fixture ? fixture.close(() => resolve()) : resolve()));
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  test("runs the turn in its container and removes the container at exit", async () => {
    const projectName = `dockerrun${crypto.randomBytes(4).toString("hex")}`;
    const repo = path.join(tmp, projectName);
    const xumRoot = path.join(tmp, `${projectName}-root`);
    await fs.mkdir(repo, { recursive: true });
    await fs.mkdir(xumRoot, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git("init", "-q");
    await fs.writeFile(path.join(repo, "README.md"), "# docker run\n");
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    await fs.writeFile(
      path.join(xumRoot, "providers.jsonc"),
      JSON.stringify({
        [MOCK_PROVIDER]: {
          providerType: "openai-compatible",
          baseUrl: `${origin}/v1`,
          models: [{ id: MOCK_MODEL }],
        },
      })
    );

    try {
      const result = await runCli(
        [
          "--dir",
          repo,
          "--runtime",
          `docker ${IMAGE}`,
          "--model",
          `${MOCK_PROVIDER}:${MOCK_MODEL}`,
          "--json",
          "Say done.",
        ],
        { ...process.env, XUM_ROOT: xumRoot, MUX_ROOT: xumRoot, NO_COLOR: "1" }
      );

      expect(result.stderr).not.toContain("No such container");
      expect(result.stdout).toContain('"type":"run-complete"');
      expect(result.exitCode).toBe(0);
      expect(containersNamedFor(projectName)).toEqual([]);
    } finally {
      for (const name of containersNamedFor(projectName)) {
        execFileSync("docker", ["rm", "-f", name], { stdio: "pipe" });
      }
    }
  }, 180_000);
});
