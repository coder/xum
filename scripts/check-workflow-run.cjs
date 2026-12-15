// Runs a scripted workflow (no agent step) through a running xum server's REST API and checks
// that it completes. Workflows run in QuickJS, whose wasm the server must ship next to its glue
// code: /health passes without it, because the QuickJS module loads only when a workflow or a
// plugin hook first runs. The Docker smoke test runs this inside the server image.
//
// Usage: XUM_SERVER_AUTH_TOKEN=<token> node scripts/check-workflow-run.cjs <server url>
// Also works from stdin: docker exec -i <container> node - <url> < check-workflow-run.cjs
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const baseUrl = process.argv[2];
const token = process.env.XUM_SERVER_AUTH_TOKEN;
if (baseUrl == null || token == null || token === "") {
  console.error("usage: XUM_SERVER_AUTH_TOKEN=<token> node check-workflow-run.cjs <server url>");
  process.exit(2);
}

const SCRIPT_PATH = "workflows/smoke.js";
const SCRIPT_SOURCE =
  "export default function workflow({ args }) { return { reportMarkdown: `sum=${args.a + args.b}` }; }\n";

async function call(procedure, input) {
  const response = await fetch(new URL(`/api/${procedure}`, baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${procedure} returned HTTP ${response.status}: ${text}`);
  }
  return text === "" ? undefined : JSON.parse(text);
}

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-run-check-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  fs.mkdirSync(path.join(dir, path.dirname(SCRIPT_PATH)));
  fs.writeFileSync(path.join(dir, SCRIPT_PATH), SCRIPT_SOURCE);
  git("add", ".");
  git("-c", "user.name=check", "-c", "user.email=check@example.com", "commit", "-m", "init");
  return dir;
}

async function main() {
  const projectPath = makeProject();
  const project = await call("projects/create", { projectPath });
  if (!project.success) {
    throw new Error(`projects.create failed: ${JSON.stringify(project)}`);
  }
  await call("projects/setTrust", { projectPath, trusted: true });
  const workspace = await call("workspace/create", {
    projectPath,
    branchName: "workflow-run-check",
    trunkBranch: "main",
  });
  if (!workspace.success) {
    throw new Error(`workspace.create failed: ${JSON.stringify(workspace)}`);
  }
  const run = await call("workflows/start", {
    workspaceId: workspace.metadata.id,
    scriptPath: SCRIPT_PATH,
    args: { a: 2, b: 3 },
  });
  if (run.status !== "completed" || run.result?.reportMarkdown !== "sum=5") {
    throw new Error(`workflow did not complete with sum=5: ${JSON.stringify(run)}`);
  }
  console.log(`workflow run OK: ${run.runId}`);
}

main().catch((error) => {
  console.error(`workflow run check failed: ${error.message}`);
  process.exit(1);
});
