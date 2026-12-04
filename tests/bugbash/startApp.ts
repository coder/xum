#!/usr/bin/env bun
/**
 * Starts one disposable, pre-seeded `xum server` for an `e2e explore` bug-bash run.
 *
 * e2e.config.ts runs this as the target's `app.command` with `--port {port}`, so every
 * explorer gets its own app on its own free port, and explorers never see each other's edits.
 *
 * Usage: bun tests/bugbash/startApp.ts --port <port> [--mcp-apps | --electron]   (needs `make
 *        build`: dist/ + renderer). --mcp-apps adds an MCP Apps server and a chat with its tool
 *        calls (mcpapps/seed.ts); e2e.mcpapps.config.ts passes it. --electron serves no `xum
 *        server`: see serveElectronApp (tests/stories/e2e.electron.config.ts passes it).
 *
 * Steps:
 * 1. Create a temp root holding XUM_ROOT, HOME and a throwaway git repo.
 * 2. Start the server on a private port and seed it through the HTTP API: the demo project
 *    (trusted), one workspace with a few artifacts (one published), onboarding marked
 *    seen, the artifacts and mcp-apps experiments, and a fake Anthropic provider on a dead loopback port.
 * 3. Stop that server, then serve the same root on `--port`. e2e polls `--port` for readiness,
 *    so no explorer can open the app before seeding has finished. SIGUSR2 restarts that server
 *    on the same port and root (serve, appControl.ts).
 *
 * AI mode (aiMode.ts, BUGBASH_AI, default auto): real mode configures the app's provider with the
 * real key and base URL, makes the app model the default, and starts the server with
 * XUM_DISABLE_AGENT_TOOLS=1: no agent turn sends a tool to the model, whatever agent, project
 * file or plugin defines it, so chat replies cannot read files or run commands. Callers with
 * their own tools (refinement, memory harvest, continuous compaction) do not check the flag, and none of them runs shell commands here (src/node/utils/agentToolsDisabled.ts). Agent
 * overrides also tell the built-in agents they have no tools, so replies say so. Real mode also
 * sets XUM_DISABLE_TERMINALS and XUM_DISABLE_PROJECT_AUTOMATION: AI replies are untrusted input
 * for the explorer, so the terminal and project init hooks are closed. Do not turn these off for a
 * bug bash without a security review, and give any new caller with its own streamText tools the
 * same check.
 * Mock mode sets XUM_MOCK_AI=1 and points the provider at a dead loopback port.
 * BUGBASH_SCENARIO=scripted-tools is the one app with agent tools on: its only model is a fixed
 * loopback script (scriptedModel.ts), and it starts only in an exact-step sandbox job (main()).
 *
 * Safety: the server process gets only PATH, HOME (the temp one), the temp-dir variables and the
 * XUM_* values set here. In real mode the provider key reaches the app only through the temp
 * root's provider config, which is deleted on exit. The temp HOME protects real config, NOT the
 * host filesystem. In mock mode the Terminal tab still runs real shell commands as this user, and
 * in both modes Settings can still add a stdio MCP server or a custom editor command, which run
 * host commands. Charters must keep explorers out of those until the app runs in a container
 * (#5714).
 */

import { spawn, spawnSync, type ChildProcess } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { type AiMode, AiModeError, resolveAiMode } from "./aiMode";
import {
  appControlPath,
  electronControlPath,
  writeAppControl,
  writeElectronControl,
} from "./appControl";
import { inSandbox, proxySocketMounted, sandboxShaped } from "./sandbox/inContainer";
import { startFakeProvider } from "./fakeProvider";
import { startScriptedModel } from "./scriptedModel";
import { scriptedModelLogPath } from "./appControl";
import { seedMcpChat, writeMcpConfig } from "./mcpapps/seed";
import { seedPluginHooks, writePluginSources } from "./pluginHookFixtures";
import { writeInstallSources } from "./pluginInstallFixtures";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist/cli/index.js");
const PROJECT_NAME = "demo-app";
const WORKSPACE_TITLE = "Bug bash playground";

// Throws, so main() can stop the seed server and remove the temp root before exiting.
function fail(message: string): never {
  throw new Error(`[bugbash startApp] ${message}`);
}

function parsePort(argv: string[]): number {
  const index = argv.indexOf("--port");
  const raw = index >= 0 ? argv[index + 1] : undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    fail(`expected --port <1-65535>, got ${String(raw)}`);
  }
  return port;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        reject(new Error("no TCP address"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${result.stderr}`);
}

// `env` is the sanitized server env: the seed commit must not read the user's global git config
// (commit signing, template dirs, hooks), just like git inside the app.
function createDemoRepo(dir: string, env: NodeJS.ProcessEnv): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "README.md"),
    "# Demo app\n\nA small throwaway project for the Xum bug bash.\n"
  );
  fs.writeFileSync(
    path.join(dir, "src/math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n"
  );
  git(dir, env, "init", "-q", "-b", "main");
  git(dir, env, "add", ".");
  git(
    dir,
    env,
    "-c",
    "user.name=Bug Bash",
    "-c",
    "user.email=bugbash@example.test",
    "commit",
    "-qm",
    "init"
  );
}

function startServer(port: number, env: NodeJS.ProcessEnv): ChildProcess {
  // stdio inherits, so e2e's `command.log` captures the server output of both phases.
  return spawn(
    "node",
    [SERVER_ENTRY, "server", "--host", "127.0.0.1", "--port", String(port), "--no-auth"],
    { env, stdio: ["ignore", "inherit", "inherit"] }
  );
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode != null || child.signalCode != null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

// A signal (Ctrl-C, or e2e stopping the app) ends the seed server with exitCode null and
// signalCode set: check both, so an interrupted bug bash stops at once instead of polling on.
function failIfExited(child: ChildProcess): void {
  if (child.exitCode != null || child.signalCode != null) {
    fail(`seed server exited early (${child.exitCode ?? child.signalCode})`);
  }
}

const SWITCHES = [
  "XUM_DISABLE_AGENT_TOOLS",
  "XUM_DISABLE_TERMINALS",
  "XUM_DISABLE_PROJECT_AUTOMATION",
] as const;

/**
 * Why the app server must not start, or null: a guard behind the `command.env` pass-through
 * (B1 lost BUGBASH_MODEL_DRIVEN there once). A sandbox container with a mounted proxy socket is a
 * model-driven job, so it needs the marker, and a model-driven job needs all three switches.
 * The container check reads only the filesystem, not the env that could have been dropped.
 */
export function modelDrivenGuard(
  serverEnv: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv = process.env,
  root = "/"
): string | null {
  const modelDriven = env.BUGBASH_MODEL_DRIVEN === "1";
  if (!modelDriven && sandboxShaped(root) && proxySocketMounted(root))
    return "a sandbox job with a provider proxy, but BUGBASH_MODEL_DRIVEN did not reach the app";
  const off = SWITCHES.filter((name) => serverEnv[name] !== "1");
  if (modelDriven && off.length > 0) return `a model-driven job without ${off.join(", ")}`;
  return null;
}

export const SCENARIOS = ["", "bash-ai-proxy", "scripted-tools"] as const;
export type Scenario = (typeof SCENARIOS)[number];

/**
 * Why BUGBASH_SCENARIO=`scenario` must not start here, or null. Both scenarios turn a kill switch
 * off (bash-ai-proxy needs project automation, scripted-tools agent tools), so neither runs in a
 * model-driven job. scripted-tools also runs only inside the sandbox, and the env marker alone
 * could be dropped: a mounted proxy socket refuses it too. `root` is for tests.
 */
export function scenarioRefusal(
  scenario: string,
  mode: "mock" | "real",
  env: NodeJS.ProcessEnv = process.env,
  root = "/"
): string | null {
  if (!(SCENARIOS as readonly string[]).includes(scenario))
    return `BUGBASH_SCENARIO must be empty, bash-ai-proxy or scripted-tools, got "${scenario}"`;
  if (scenario === "") return null;
  if (mode !== "mock")
    return `BUGBASH_SCENARIO=${scenario} replaces the mock: run it with BUGBASH_AI=mock`;
  if (env.BUGBASH_MODEL_DRIVEN === "1")
    return `BUGBASH_SCENARIO=${scenario} turns a kill switch off: not in a model-driven job`;
  if (scenario === "scripted-tools" && (!inSandbox(env, root) || proxySocketMounted(root)))
    return "BUGBASH_SCENARIO=scripted-tools runs only in an exact-step job of the bug-bash sandbox (make test-bugbash-repros-sandbox)";
  return null;
}

/** The mode and kill-switch env of the app server. */
export function appSwitches(
  mode: "mock" | "real",
  scenario: Scenario,
  modelDriven: boolean
): Record<string, string> {
  // No agent tools and no terminal (AGENTS.md: not until the app runs in a sandbox). Project
  // automation stays on: its kill switch also makes the bash AI proxy refuse every call, the
  // fake's replies are fixed text, and the seeded demo repo has no hooks.
  if (scenario === "bash-ai-proxy")
    return { XUM_DISABLE_AGENT_TOOLS: "1", XUM_DISABLE_TERMINALS: "1" };
  // The one app with agent tools on (#7027, #7029): its only model is scriptedModel.ts, whose
  // fixed script calls todo_write and file_read of README.md, and main() starts it only in an
  // exact-step sandbox job. No mock either: Xum must build real requests for the fake to log.
  if (scenario === "scripted-tools")
    return { XUM_DISABLE_TERMINALS: "1", XUM_DISABLE_PROJECT_AUTOMATION: "1" };
  const all = {
    XUM_DISABLE_AGENT_TOOLS: "1",
    XUM_DISABLE_TERMINALS: "1",
    XUM_DISABLE_PROJECT_AUTOMATION: "1",
  };
  if (mode === "real") return all;
  return { XUM_MOCK_AI: "1", ...(modelDriven && all) };
}

export async function waitForHealth(base: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    failIfExited(child);
    try {
      // Bound each probe: a server that accepts the connection but never answers would
      // otherwise keep fetch pending, and the loop would never recheck its deadline or the exit.
      const response = await fetch(`${base}/health`, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now()))),
      });
      if (response.ok) return;
    } catch {
      // Not listening yet, or the probe timed out.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail("seed server did not become healthy within 60 s");
}

async function api<T = unknown>(base: string, route: string, body: unknown): Promise<T> {
  const response = await fetch(`${base}/api/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) fail(`POST /api/${route} -> ${response.status}: ${text.slice(0, 500)}`);
  return (text.length > 0 ? JSON.parse(text) : undefined) as T;
}

async function waitForInit(statusFile: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    failIfExited(child);
    if (fs.existsSync(statusFile)) {
      const { status } = JSON.parse(fs.readFileSync(statusFile, "utf8")) as { status?: string };
      if (status === "success") return;
      if (status === "error") fail(`workspace setup failed, see ${statusFile}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail("workspace setup did not finish within 60 s");
}

// Real mode: built-in agents a user can run, each extended (`base: <id>`) with every tool removed
// and no required tool (Plan's base requires propose_plan). This only shapes replies: the safety
// boundary is XUM_DISABLE_AGENT_TOOLS, which a project agent file cannot override. Xum expands
// `~/.xum` to XUM_ROOT, not HOME, so the folder is <XUM_ROOT>/agents.
// id -> display name; an agent file without `name` is skipped as invalid.
const NO_TOOL_AGENTS: Record<string, string> = {
  exec: "Exec",
  plan: "Plan",
  explore: "Explore",
  desktop: "Desktop",
};

function writeNoToolAgents(xumRoot: string): void {
  const dir = path.join(xumRoot, "agents");
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, name] of Object.entries(NO_TOOL_AGENTS)) {
    fs.writeFileSync(
      path.join(dir, `${id}.md`),
      [
        "---",
        `name: ${name}`,
        `base: ${id}`,
        "tools:",
        "  remove:",
        '    - ".*"',
        "  require: []",
        "---",
        "",
        "Bug-bash session: you have no tools. Answer in chat only, in at most three sentences.",
        "",
      ].join("\n")
    );
  }
}

async function seed(
  base: string,
  projectPath: string,
  xumRoot: string,
  child: ChildProcess,
  ai: AiMode,
  fakeProviderOrigin: string | undefined,
  /** False for scripted-tools: with agent tools on, the trusted PreToolUse hook would register. */
  pluginHooks: boolean,
  pluginSources: Map<string, string>,
  gitEnv: NodeJS.ProcessEnv,
  electron: boolean
): Promise<string> {
  await api(base, "splashScreens/markSplashScreenViewed", { splashId: "onboarding-wizard-v1" });
  // Web stories turn tutorials off per test over the app's HTTP API (repros/helpers.ts
  // disableTutorials). Xum Electron serves no HTTP API (XUM_NO_API_SERVER=1), so its seed does it.
  if (electron) {
    await api(base, "config/updateUserPreferences", {
      patches: [{ ui: { tutorialState: { disabled: true } } }],
    });
  }
  await api(base, "experiments/set", { experimentId: "artifacts", enabled: true });
  // MCP App views have their own experiment (#6760); the MCP Apps suite and repros need it.
  await api(base, "experiments/set", { experimentId: "mcp-apps", enabled: true });
  if (ai.mode === "real") {
    await api(base, "providers/setProviderConfig", {
      provider: ai.provider,
      keyPath: ["apiKey"],
      value: ai.apiKey,
    });
    await api(base, "providers/setProviderConfig", {
      provider: ai.provider,
      keyPath: ["baseUrl"],
      value: ai.baseUrl,
    });
    // Before the workspace exists, so the seeded workspace starts on the app model.
    await api(base, "config/updateModelPreferences", { defaultModel: ai.model });
    // Naming and the sidebar status try the configured naming model first, then Xum's built-in
    // small models (NAME_GEN_PREFERRED_MODELS). In the sandbox the proxy allows only the app
    // model, so those built-ins are refused there: pin naming to the app model too.
    await api(base, "config/updateAgentAiDefaults", {
      agentAiDefaults: { name_workspace: { modelString: ai.model } },
    });
  } else {
    // The composer refuses to send without a configured provider. Mock AI never calls it, and
    // the dead loopback port keeps any stray background call from leaving the machine. The
    // bash-ai-proxy and scripted-tools scenarios point both providers at their loopback fake.
    const providerBase = fakeProviderOrigin ?? "http://127.0.0.1:9";
    await api(base, "providers/setProviderConfig", {
      provider: "anthropic",
      keyPath: ["apiKey"],
      value: "sk-ant-bugbash-fake",
    });
    await api(base, "providers/setProviderConfig", {
      provider: "anthropic",
      keyPath: ["baseUrl"],
      value: `${providerBase}/v1`,
    });
    if (fakeProviderOrigin !== undefined) {
      // Chat turns on Sonnet, probes on Opus, so the Cost tab keeps them in separate rows.
      await api(base, "config/updateModelPreferences", {
        defaultModel: "anthropic:claude-sonnet-5-5",
      });
      await api(base, "providers/setProviderConfig", {
        provider: "openai",
        keyPath: ["apiKey"],
        value: "sk-openai-bugbash-fake",
      });
      await api(base, "providers/setProviderConfig", {
        provider: "openai",
        keyPath: ["baseUrl"],
        value: `${providerBase}/v1`,
      });
    }
  }
  await api(base, "projects/create", { projectPath });
  await api(base, "projects/setTrust", { projectPath, trusted: true });
  const created = await api<{ success?: boolean; metadata?: { id?: string }; error?: unknown }>(
    base,
    "workspace/create",
    { projectPath, branchName: "bugbash-playground", trunkBranch: "main", title: WORKSPACE_TITLE }
  );
  const workspaceId = created?.metadata?.id;
  if (created?.success !== true || typeof workspaceId !== "string") {
    fail(`workspace/create did not return a workspace: ${JSON.stringify(created).slice(0, 500)}`);
  }

  // workspace/create returns while the checkout is still being set up. Stopping the seed server
  // then marks the workspace "creation was interrupted", so wait for the persisted init record.
  await waitForInit(path.join(xumRoot, "sessions", workspaceId, "init-status.json"), child);

  if (ai.mode === "real") {
    // An agent file Xum cannot parse is skipped silently: confirm each override resolves, so the
    // built-in agents keep telling the model it has no tools.
    for (const id of Object.keys(NO_TOOL_AGENTS)) {
      const agent = await api<{ scope?: string; frontmatter?: { tools?: { remove?: string[] } } }>(
        base,
        "agents/get",
        { workspaceId, agentId: id }
      );
      if (agent?.scope !== "global" || agent.frontmatter?.tools?.remove?.[0] !== ".*") {
        fail(`real mode: agent ${id} override did not resolve (scope ${String(agent?.scope)})`);
      }
    }
  }

  // Artifacts the Artifacts tab lists (artifactStore.getArtifactsDir(<session>/scratch)).
  const artifactsDir = path.join(xumRoot, "sessions", workspaceId, "scratch", "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.writeFileSync(
    path.join(artifactsDir, "release-notes.md"),
    "# Release notes\n\n- Fixed the thing.\n"
  );
  fs.writeFileSync(
    path.join(artifactsDir, "metrics.json"),
    JSON.stringify({ users: 1200, churn: 0.031, regions: ["eu", "us"] }, null, 2)
  );
  fs.writeFileSync(path.join(artifactsDir, "notes.txt"), "Plain text artifact.\n");
  // Codex-format plugin hooks: installable sources and a few installed plugins to review.
  if (pluginHooks)
    await seedPluginHooks(
      (route, body) => api(base, route, body),
      pluginSources,
      gitEnv,
      artifactsDir
    );
  // An HTML artifact with in-page "#" links (repros/artifactsInPageLinks.e2e.ts). Dated an hour
  // back so it lists last and the newest artifact stays the one the tab opens by default.
  const guide = path.join(artifactsDir, "guide.html");
  fs.writeFileSync(guide, GUIDE_ARTIFACT_HTML);
  const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(guide, anHourAgo, anHourAgo);
  // A hash-router page (repros/artifactsHashRouter.e2e.ts), dated back like the guide.
  const hashRouter = path.join(artifactsDir, "hash-router.html");
  fs.writeFileSync(hashRouter, HASH_ROUTER_ARTIFACT_HTML);
  fs.utimesSync(hashRouter, anHourAgo, anHourAgo);
  // Artifacts that send a message to the agent: an HTML page that sends on a click (at once) and
  // from a timer after a click (the confirm strip asks), and a canvas whose button sends at once.
  // Dated back like the guide, so the default artifact stays the same.
  for (const [name, body] of [
    ["feedback.html", FEEDBACK_ARTIFACT_HTML],
    ["decision.canvas.json", DECISION_ARTIFACT_CANVAS],
  ] as const) {
    const file = path.join(artifactsDir, name);
    fs.writeFileSync(file, body);
    fs.utimesSync(file, anHourAgo, anHourAgo);
  }
  await seedPublishedArtifact(base, xumRoot, workspaceId, artifactsDir);
  return workspaceId;
}

/** A form that sends its answer with window.xum.send: on a click, and from a timer 7 s after one. */
const FEEDBACK_ARTIFACT_HTML = `<!doctype html>
<html>
  <body>
    <h1>Feedback</h1>
    <label>Answer <input id="answer" value="Ship plan B" /></label>
    <button id="send" onclick="window.xum.send(document.getElementById('answer').value)">
      Send to agent
    </button>
    <button id="later" onclick="setTimeout(() => window.xum.send('Sent by a timer'), 7000)">
      Send in 7 seconds
    </button>
  </body>
</html>
`;

/** A canvas with one button that sends a message. */
const DECISION_ARTIFACT_CANVAS = JSON.stringify({
  $xum: "canvas",
  blocks: [
    { type: "markdown", text: "Plan **B** keeps the old path for a week." },
    { type: "button", label: "Approve plan B", send: "Approve plan B.", data: { plan: "B" } },
  ],
});

/** Contents, two tall sections with a link back to the top, and a status line its own script updates on scroll. */
const GUIDE_ARTIFACT_HTML = `<!doctype html>
<html>
  <body>
    <p id="status" style="position: fixed; top: 0; right: 8px">At the top</p>
    <h1>Guide</h1>
    <nav>
      <a href="#setup">Setup</a>
      <a href="#usage">Usage</a>
    </nav>
    <h2 id="setup" style="margin-top: 1500px">Setup</h2>
    <h2 id="usage" style="margin-top: 1500px">Usage</h2>
    <p style="margin-bottom: 1500px"><a href="#top">Back to top</a></p>
    <script>
      addEventListener("scroll", function () {
        document.getElementById("status").textContent = scrollY > 0 ? "Scrolled" : "At the top";
      });
    </script>
  </body>
</html>
`;

/**
 * A hash router: it renders the route from location.hash on every hashchange, and has a link, a
 * location.hash button and a history.replaceState button for each way an app moves between routes.
 */
const HASH_ROUTER_ARTIFACT_HTML = `<!doctype html>
<html>
  <body>
    <nav>
      <a href="#/">Home</a>
      <a href="#/s/alpha">Alpha</a>
      <a href="#/s/beta">Beta</a>
      <button id="set-hash" type="button">Gamma by hash</button>
      <button id="replace" type="button">Delta by replaceState</button>
    </nav>
    <p id="route"></p>
    <p id="click"></p>
    <script>
      function render() {
        document.getElementById("route").textContent =
          "Route is " + (location.hash.replace(/^#/, "") || "/") + ".";
      }
      addEventListener("hashchange", render);
      // Counts the hashchange events that arrive between the start of a click and a window click
      // listener of the artifact's own. The bridge script runs first, so this listener comes after its
      // click listener.
      var hashchanges = 0;
      var atClickStart = 0;
      addEventListener("hashchange", function () {
        hashchanges++;
      });
      addEventListener(
        "click",
        function () {
          atClickStart = hashchanges;
        },
        true
      );
      addEventListener("click", function () {
        document.getElementById("click").textContent =
          "Hashchanges before this click handler: " + (hashchanges - atClickStart) + ".";
      });
      document.getElementById("set-hash").addEventListener("click", function () {
        location.hash = "#/s/gamma";
      });
      document.getElementById("replace").addEventListener("click", function () {
        history.replaceState(null, "", "#/s/delta");
        render();
      });
      render();
    </script>
  </body>
</html>
`;

/**
 * Same id as getArtifactId (src/node/services/artifactRecordStore.ts): a slug plus a short hash
 * of the exact path. The harness imports nothing from src/, so seedPublishedArtifact checks the
 * result through the list route instead of trusting this copy.
 */
function artifactId(relPath: string): string {
  const slug = relPath
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  return `${slug || "artifact"}-${createHash("sha256").update(relPath).digest("hex").slice(0, 10)}`;
}

/** An interactive page: its checkboxes save through window.xum.setState. */
function optionsPage(title: string): string {
  return `<!doctype html><html><body><h1>${title}</h1>
<label><input type="checkbox" id="lru"> LRU</label> <label><input type="checkbox" id="ttl"> TTL</label>
<p id="saved"></p><script>
const lru = document.getElementById("lru"), ttl = document.getElementById("ttl");
const saved = document.getElementById("saved");
const state = window.xum && window.xum.state;
if (state) { lru.checked = !!state.lru; ttl.checked = !!state.ttl; }
function show() { saved.textContent = "saved: " + JSON.stringify(window.xum ? window.xum.state : null); }
function save() { window.xum.setState({ lru: lru.checked, ttl: ttl.checked }); show(); }
lru.onchange = save; ttl.onchange = save; show();
</script></body></html>
`;
}

/**
 * A published HTML artifact, so explorers can use window.xum.setState without a model
 * publishing anything (real mode has no agent tools). `artifact-versions` is
 * ARTIFACT_STORE_DIR_NAME, kept from older builds.
 */
async function seedPublishedArtifact(
  base: string,
  xumRoot: string,
  workspaceId: string,
  artifactsDir: string
): Promise<void> {
  const relPath = "options.html";
  const dir = path.join(xumRoot, "sessions", workspaceId, "artifact-versions", artifactId(relPath));
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    path.join(dir, "record.json"),
    JSON.stringify({ path: relPath, title: "Options", pin: null, publishedAtMs: now - 600_000 })
  );
  // Dated back like guide.html, so the artifact the tab opens by default stays the same.
  const live = path.join(artifactsDir, relPath);
  fs.writeFileSync(live, optionsPage("Options"));
  const anHourAgo = new Date(now - 60 * 60 * 1000);
  fs.utimesSync(live, anHourAgo, anHourAgo);
  const listed = await api<{ success: boolean; data?: { publishedPaths?: string[] } }>(
    base,
    "artifacts/list",
    { workspaceId }
  );
  if (!listed.success || !listed.data?.publishedPaths?.includes(relPath)) {
    fail(`seeded ${relPath} is not listed as published: ${JSON.stringify(listed).slice(0, 300)}`);
  }
}

/** What the signal handlers act on: the server that runs now, and what comes after it. */
export interface ServerSlot {
  current: ChildProcess | null;
  /** SIGINT or SIGTERM came: no server starts again. */
  stopping: boolean;
  /** serve() runs the app server (seeding is over). */
  serving: boolean;
  /** SIGUSR2 came: serve() starts a new server once the current one exits. */
  restarting: boolean;
}

/**
 * e2e stops the app with a signal, possibly while seeding: SIGINT and SIGTERM go to whichever
 * server runs. SIGUSR2 restarts the app server (appControl.ts): a story checks what survives a
 * restart, and e2e's `app.restart()` only opens a new page. It is ignored while seeding, so it
 * cannot cut the seed short, and during a restart.
 */
export function handleSignals(slot: ServerSlot): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      slot.stopping = true;
      slot.current?.kill(signal);
    });
  }
  process.on("SIGUSR2", () => {
    if (!slot.serving || slot.stopping || slot.restarting) return;
    slot.restarting = true;
    slot.current?.kill("SIGTERM");
  });
}

/**
 * Serves the app on `port` until a server exits without a restart, and returns its exit code.
 * After each server is healthy it writes the control file (appControl.ts), and it removes the
 * file at the end. `start` must serve the same env each time.
 */
export async function serve(
  slot: ServerSlot,
  port: number,
  start: () => ChildProcess
): Promise<number | null> {
  // A crashed earlier run on this port can leave a file that names a dead pid.
  fs.rmSync(appControlPath(port), { force: true });
  slot.serving = true;
  let generation = 0;
  let code: number | null = null;
  try {
    while (!slot.stopping) {
      slot.restarting = false;
      const child = start();
      slot.current = child;
      // e2e polls the port itself on start; this probe tells a restarting story that the new
      // server is up. It ends when the server exits, so awaiting both cannot hang.
      const healthy = waitForHealth(`http://127.0.0.1:${port}`, child).then(
        () => {
          if (slot.current === child && !slot.stopping && !slot.restarting) {
            generation += 1;
            writeAppControl(port, { pid: process.pid, generation, ready: true });
          }
        },
        (error: unknown) => {
          if (slot.current === child && !slot.stopping && !slot.restarting) {
            console.error(error instanceof Error ? error.message : error);
          }
        }
      );
      [code] = await Promise.all([waitForExit(child), healthy]);
      if (!slot.restarting) break;
      console.log(`[bugbash startApp] SIGUSR2: restarting the app server on port ${port}`);
    }
  } finally {
    fs.rmSync(appControlPath(port), { force: true });
  }
  return code;
}

/** The built renderer's file for a URL path, or null when the path leaves `dist`. */
export function distFile(dist: string, urlPath: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const file = path.resolve(dist, `.${rel === "/" ? "/index.html" : rel}`);
  return file === dist || file.startsWith(`${dist}${path.sep}`) ? file : null;
}

/**
 * `--electron`: the app of the Electron story target. The seeded XUM_ROOT stays, and no `xum
 * server` serves it: Xum Electron (tests/stories/electronProvider.ts) runs the backend in its
 * main process. This process serves the built renderer on 127.0.0.1:`port` (Electron's
 * XUM_DEVSERVER_PORT, and the target's app URL that e2e polls), after it wrote the control file
 * (appControl.ts) that tells the provider the root, the port and the app switches. Not the Vite
 * dev server: it writes node_modules/.vite, which the sandbox mounts read-only. Not file://: e2e
 * needs an http app URL. Returns once SIGINT or SIGTERM came.
 */
async function serveElectronApp(
  slot: ServerSlot,
  port: number,
  root: string,
  switches: Record<string, string>
): Promise<void> {
  const dist = path.join(REPO_ROOT, "dist");
  const stopped = new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  });
  if (slot.stopping) return; // a signal during the seed
  writeElectronControl({ pid: process.pid, port, root, switches, ready: true });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const file = distFile(dist, new URL(request.url).pathname);
      if (file == null) return new Response("not found", { status: 404 });
      const found = Bun.file(file);
      // A client-side route: the renderer's own router resolves it.
      return (await found.exists())
        ? new Response(found)
        : new Response(Bun.file(path.join(dist, "index.html")));
    },
  });
  console.log(`[bugbash startApp] serving ${dist} for Xum Electron on 127.0.0.1:${port}`);
  try {
    await stopped;
  } finally {
    await server.stop(true);
    fs.rmSync(electronControlPath(), { force: true });
  }
}

async function main(): Promise<void> {
  const port = parsePort(process.argv.slice(2));
  const mcpApps = process.argv.includes("--mcp-apps");
  const electron = process.argv.includes("--electron");
  if (mcpApps && electron) fail("--mcp-apps and --electron do not combine");
  if (!fs.existsSync(SERVER_ENTRY) || !fs.existsSync(path.join(REPO_ROOT, "dist/index.html"))) {
    fail("dist/ is missing the server or the renderer: run `make build` first");
  }

  let ai: AiMode;
  try {
    ai = await resolveAiMode();
  } catch (error) {
    if (error instanceof AiModeError) fail(error.message);
    throw error;
  }
  // e2e writes this line to the target's command log.
  console.log(`[bugbash startApp] app AI: ${ai.mode} (${ai.reason})`);

  // BUGBASH_SCENARIO=bash-ai-proxy: instead of the mock, a loopback fake provider (fakeProvider.ts)
  // is the chat model and the upstream of Xum's bash AI proxy. On each agent turn the fake calls
  // the proxy itself with that workspace's key, so the proxy, the Cost tab and Analytics see
  // real traffic while agent tools stay off. Nothing leaves the machine. It replaces the mock,
  // so the explorer context (e2e.config.ts) must not describe a real model.
  // BUGBASH_SCENARIO=scripted-tools: the app runs with agent tools on, and its only model is the
  // loopback scripted model (scriptedModel.ts), which logs each request's tool block for
  // repros/toolBlockAcrossNudge.e2e.ts. Only in an exact-step job of the bug-bash sandbox: no
  // network, no provider proxy and no explorer model, so no model output reaches the app or the
  // test, and the script's two tool calls are the only ones that run.
  const scenario = (process.env.BUGBASH_SCENARIO ?? "") as Scenario;
  const refused = scenarioRefusal(scenario, ai.mode);
  if (refused != null) fail(refused);
  // A model-driven job (the sandbox launcher sets this): a model reads every reply and page, so
  // the app gets all three switches in both AI modes.
  const modelDriven = process.env.BUGBASH_MODEL_DRIVEN === "1";
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xum-bugbash-"));
  const xumRoot = path.join(tempRoot, "xum");
  const fakeProvider =
    scenario === "bash-ai-proxy"
      ? await startFakeProvider(xumRoot)
      : scenario === "scripted-tools"
        ? await startScriptedModel(scriptedModelLogPath(port))
        : undefined;
  const home = path.join(tempRoot, "home");
  const projectPath = path.join(tempRoot, PROJECT_NAME);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    XUM_ROOT: xumRoot,
    // Real mode: a real model answers in the app on this host. It gets no tools, and the explorer
    // gets no terminal or project init hooks, so injected text in a reply that the explorer
    // follows cannot run host commands through them (see the header).
    ...appSwitches(ai.mode, scenario, modelDriven),
    // Bug-bash clicks are not product usage.
    XUM_DISABLE_TELEMETRY: "1",
    // Git inside the app must not read or write the user's real ~/.gitconfig.
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
  };
  const unguarded = modelDrivenGuard(env);
  if (unguarded != null) fail(`${unguarded}: the app does not start`);

  const slot: ServerSlot = { current: null, stopping: false, serving: false, restarting: false };
  handleSignals(slot);

  let code: number | null = null;
  try {
    fs.mkdirSync(home, { recursive: true });
    if (ai.mode === "real") writeNoToolAgents(xumRoot);
    createDemoRepo(projectPath, env);
    const sourcesRoot = path.join(tempRoot, "plugin-sources");
    // Hook fixtures, then the install-method fixtures (Claude plugin, marketplace, skills repo):
    // plugin-sources.md lists both.
    const pluginSources = new Map([
      ...writePluginSources(sourcesRoot, env),
      ...writeInstallSources(sourcesRoot, env),
    ]);
    if (mcpApps) writeMcpConfig(xumRoot);

    const seedPort = await getFreePort();
    const seedServer = startServer(seedPort, env);
    slot.current = seedServer;
    let workspaceId: string;
    try {
      await waitForHealth(`http://127.0.0.1:${seedPort}`, seedServer);
      workspaceId = await seed(
        `http://127.0.0.1:${seedPort}`,
        projectPath,
        xumRoot,
        seedServer,
        ai,
        fakeProvider?.origin,
        scenario !== "scripted-tools",
        pluginSources,
        env,
        electron
      );
    } finally {
      seedServer.kill("SIGTERM");
      await waitForExit(seedServer);
    }
    if (mcpApps) seedMcpChat(xumRoot, workspaceId);

    if (electron) {
      // XUM_MOCK_AI and the three kill switches: what the server env got from appSwitches.
      const switches = Object.fromEntries(
        ["XUM_MOCK_AI", ...SWITCHES].flatMap((name) =>
          env[name] == null ? [] : [[name, env[name]]]
        )
      ) as Record<string, string>;
      await serveElectronApp(slot, port, xumRoot, switches);
    } else {
      // Every restart serves this same env, XUM_ROOT included: the temp root goes only below.
      code = await serve(slot, port, () => startServer(port, env));
    }
  } finally {
    fakeProvider?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  process.exit(code ?? 0);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  });
}
