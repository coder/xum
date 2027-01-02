import { resolve } from "node:path";
import { Command, Option } from "commander";
import { resolveXumEnvironmentEntry } from "@/common/compat/xumEnv";
import { ServiceTierSchema, type ServiceTier } from "@/common/config/schemas/providersConfig";
import type { ExperimentId } from "@/common/constants/experiments";
import type { CliRunCall } from "@/common/orpc/schemas/workspaceCli";
import { DEFAULT_THINKING_LEVEL, THINKING_DISPLAY_LABELS } from "@/common/types/thinking";
import { AGENT_SPEEDS, type AgentSpeed } from "@/common/utils/ai/modelEffortSlug";
import { defaultModel } from "@/common/utils/ai/models";
import { getParseOptions } from "./argv";
import { collectHeadlessExperiments } from "./headlessExperiments";
import {
  assertWorkspaceCliAllowed,
  connectWorkspaceCli,
  type WorkspaceConnection,
} from "./workspaceClient";
import { connected, submit } from "./workspaceCommands";

// Display labels for CLI help (OFF, LOW, MED, HIGH, MAX).
// Deduplicate because xhigh and max both display as "MAX" for default/Anthropic
// models; the distinction only matters at the provider boundary (OpenAI / Opus 4.7+).
export const THINKING_LABELS_LIST = [...new Set(Object.values(THINKING_DISPLAY_LABELS))].join(", ");

export async function gatherMessageFromStdin(
  stdin: AsyncIterable<unknown> & { isTTY?: boolean } = process.stdin
): Promise<string> {
  if (stdin.isTTY) {
    return "";
  }

  const chunks: Uint8Array[] = [];
  for await (const chunk of stdin) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString("utf-8");
}

interface MCPServerEntry {
  name: string;
  command: string;
}

function collectMcpServers(value: string, previous: MCPServerEntry[]): MCPServerEntry[] {
  const eqIndex = value.indexOf("=");
  if (eqIndex === -1) {
    throw new Error(`Invalid --mcp format: "${value}". Expected: name=command`);
  }
  const name = value.slice(0, eqIndex).trim();
  const command = value.slice(eqIndex + 1).trim();
  if (!name) {
    throw new Error(`Invalid --mcp format: "${value}". Server name is required`);
  }
  if (!command) {
    throw new Error(`Invalid --mcp format: "${value}". Command is required`);
  }
  return [...previous, { name, command }];
}

function parseRunOptions(argv: string[]) {
  const program = new Command();

  program
    .name("xum run")
    .description("Start an agent in a new workspace and print the workspace ID.")
    .argument("[message...]", "instruction for the agent (can also be piped via stdin)")
    .option("--standalone", "run privately without a server, and wait for the result")
    .option("--parent-id <id>", "use this workspace as the source for the new workspace")
    .option("--wait", "wait for the answer and print it instead of the workspace ID")
    .option("--detach", "return once the server accepts the work (the default)")
    .option("--agent <id>", "agent to use in the new workspace")
    .option("--isolation <type>", "checkout isolation: fork or none")
    .option("--title <text>", "workspace title")
    .option("-d, --dir <path>", "project directory", process.cwd())
    .option(
      "-m, --model <model>",
      "model: alias, provider:model-id or <model>-<effort>[-fast] (default shown for standalone)",
      defaultModel
    )
    .option(
      "-r, --runtime <runtime>",
      "runtime type: local, worktree, 'ssh <host>', or 'docker <image>'",
      "local"
    )
    .option("--mode <mode>", "agent mode: plan or exec", "exec")
    // No commander default: it would hide the effort in a standalone run's model slug.
    .option(
      "-t, --thinking <level>",
      `thinking level: ${THINKING_LABELS_LIST} (default for standalone: ${THINKING_DISPLAY_LABELS[DEFAULT_THINKING_LEVEL]})`
    )
    .addOption(
      new Option(
        "--speed <speed>",
        "speed: standard or fast (fast costs about 2x; models without it run at standard)"
      ).choices(AGENT_SPEEDS)
    )
    .option("-v, --verbose", "show info-level logs (default: errors only)")
    .option("--hide-costs", "hide cost summary at end of run")
    .option("--log-level <level>", "set log level: error, warn, info, debug")
    .option("--json", "print a JSON receipt, or NDJSON with --standalone")
    .option("-q, --quiet", "only output final result")
    .option("--mcp <server>", "MCP server as name=command (can be repeated)", collectMcpServers, [])
    .option("--no-mcp-config", "ignore global + repo MCP config files (use only --mcp servers)")
    .option(
      "-e, --experiment <id>",
      "enable experiment (can be repeated)",
      collectHeadlessExperiments,
      []
    )
    .option("-b, --budget <usd>", "stop when session cost exceeds budget (USD)", parseFloat)
    .option("--goal <objective>", "drive an ephemeral CLI Goal Run until complete")
    .option("--goal-budget <budget>", "goal budget, e.g. $5, 5.00, or 500c")
    .option("--goal-turns <turns>", "maximum automatic goal continuation turns")
    .option(
      "--service-tier <tier>",
      // Derived from the schema so new tiers (e.g. ultrafast) cannot drift from the help text.
      `OpenAI service tier: ${ServiceTierSchema.options.join(", ")}`
    )
    .option("--use-1m", "enable 1M context window for supported Anthropic models")
    .option(
      "--keep-background-processes",
      "do not terminate background processes on exit (for CI/bench)"
    )
    .option(
      "--output-schema <schema>",
      "JSON Schema (inline JSON or @file) of a structured result: the agent submits it with agent_report and the run prints it"
    )
    .addHelpText(
      "after",
      `
A run needs a Xum server, which keeps working after this command returns. Use
xum wait <id> to get the answer later, or --wait to get it from this command.
Without a server, use --standalone. Headless options such as --budget, --goal,
--output-schema and --mcp also require it. Other runs use workspace defaults.

Examples:
  $ xum run "Fix the failing tests"
  $ id=$(xum run "Fix the failing tests"); xum wait "$id" > answer.txt
  $ xum run --wait --json "Which test failed?" | jq -r .answer
  $ xum run --parent-id P --agent exec "Review this"
  $ xum run --dir /path/to/project "Add authentication"
  $ xum run --model claude-opus-5-5-xhigh-fast "Find the race condition"
  $ xum run --standalone --runtime "ssh user@host" "Deploy changes"
  $ xum run --standalone --goal "Fix tests and verify they pass"
  $ xum run --standalone --goal "Ship the refactor" --goal-budget 5.00 --goal-turns 10
  $ xum run --mode plan "Refactor the auth module"
  $ xum run --standalone --budget 1.50 "Quick code review"
  $ echo "Add logging" | xum run
  $ xum run --standalone --json "List all files" | jq '.type'
  $ xum run --standalone --quiet --output-schema @verdict.schema.json "Review the diff"
  $ xum run --standalone --mcp "memory=npx -y @modelcontextprotocol/server-memory" "Remember this"
  $ xum run --standalone --mcp "chrome=npx chrome-devtools-mcp" --mcp "fs=npx @anthropic/mcp-fs" "Take a screenshot"

In standalone mode a goal the agent creates with set_goal is adopted and driven like --goal.
`
    );

  program.parse(argv, getParseOptions());

  return program;
}

export interface RunOptions {
  standalone?: boolean;
  parentId?: string;
  wait?: boolean;
  detach?: boolean;
  agent?: string;
  isolation?: string;
  title?: string;
  dir: string;
  model: string;
  runtime: string;
  mode: string;
  thinking?: string;
  speed?: AgentSpeed;
  verbose?: boolean;
  hideCosts?: boolean;
  logLevel?: string;
  json?: boolean;
  quiet?: boolean;
  mcp: MCPServerEntry[];
  mcpConfig: boolean;
  experiment: ExperimentId[];
  budget?: number;
  goal?: string;
  goalBudget?: string;
  goalTurns?: string;
  serviceTier?: ServiceTier;
  use1m?: boolean;
  keepBackgroundProcesses?: boolean;
  outputSchema?: string;
}

// Only explicitly passed values override workspace defaults. All other options
// belong to the private runner and must not be silently dropped when connected.
const CONNECTED_OPTIONS = new Set([
  "dir",
  "model",
  "runtime",
  "mode",
  "thinking",
  "speed",
  "parentId",
  "agent",
  "isolation",
  "title",
  "wait",
  "detach",
  "json",
  "quiet",
]);

function assertStandaloneOptions(opts: RunOptions): void {
  if (
    opts.parentId != null ||
    opts.detach ||
    opts.agent != null ||
    opts.isolation != null ||
    opts.title != null
  ) {
    throw new Error(
      "--parent-id, --detach, --agent, --isolation and --title require a running server and cannot be used with --standalone."
    );
  }
}

function clearWorkspaceBinding(env: NodeJS.ProcessEnv): void {
  // Do not pass a parent workspace's binding or trace through the private runner.
  for (const key of ["WORKSPACE_ID", "WORKSPACE_ROOT", "SERVER_AUTH_TOKEN_FILE", "TOOL_CALL_ID"]) {
    let entry = resolveXumEnvironmentEntry(key, env);
    while (entry) {
      delete env[entry.name];
      entry = resolveXumEnvironmentEntry(key, env);
    }
  }
}

function assertConnectedOptions(program: Command, opts: RunOptions): void {
  for (const option of program.options) {
    const key = option.attributeName();
    if (program.getOptionValueSource(key) === "cli" && !CONNECTED_OPTIONS.has(key)) {
      throw new Error(`${option.long ?? key} requires --standalone.`);
    }
  }
  if (opts.wait && opts.detach) throw new Error("Specify either --wait or --detach.");
  if (opts.agent != null && program.getOptionValueSource("mode") === "cli")
    throw new Error("Specify either --mode or --agent.");
  if (!["exec", "plan"].includes(opts.mode)) throw new Error("--mode must be plan or exec.");
}

function connectedPlacement(
  runtime: string | undefined,
  isolation: string | undefined
): Pick<CliRunCall, "runtime" | "isolation"> {
  if (runtime != null && runtime !== "local" && runtime !== "worktree")
    throw new Error(
      "Connected runs require a local or worktree runtime. Use --standalone for other runtimes."
    );
  if (isolation != null && isolation !== "fork" && isolation !== "none")
    throw new Error("--isolation must be fork or none.");
  return { runtime, isolation };
}

function connectedRunOptions(
  program: Command,
  opts: RunOptions,
  connection: WorkspaceConnection
): Omit<CliRunCall, "requestId" | "message"> {
  assertConnectedOptions(program, opts);
  const explicit = <K extends keyof RunOptions>(key: K) =>
    program.getOptionValueSource(key) === "cli" ? opts[key] : undefined;
  const placement = connectedPlacement(explicit("runtime"), opts.isolation);
  const parentId = opts.parentId ?? connection.parentId;
  if (parentId != null && !parentId.trim())
    throw new Error("A workspace parent ID must be nonempty.");
  return {
    parentId,
    ...(!parentId || explicit("dir") != null ? { dir: resolve(opts.dir) } : {}),
    ...placement,
    model: explicit("model"),
    thinking: explicit("thinking"),
    speed: explicit("speed"),
    agentId: opts.agent ?? opts.mode,
    title: opts.title,
    detach: !opts.wait,
    // Only an agent's bash call has a trace. A person in a workspace terminal did not ask for
    // that workspace's agent to start a turn when the run ends.
    // Left out otherwise: an older server rejects a key it does not know.
    ...(!opts.wait && connection.traceId != null ? { notify: true } : {}),
  };
}

export async function main(argv = process.argv): Promise<number> {
  const program = parseRunOptions(argv);
  const opts = program.opts<RunOptions>();
  const messageArg = program.args.join(" ");
  assertWorkspaceCliAllowed(process.env);
  if (opts.standalone) {
    assertStandaloneOptions(opts);
    clearWorkspaceBinding(process.env);
    // eslint-disable-next-line no-restricted-syntax -- connected runs must not load providers or private services
    const { runStandalone } = await import("./run");
    return runStandalone(opts, messageArg);
  }
  const connection = await connectWorkspaceCli();
  // No private fallback: the same command would print an ID on one machine and an answer on another.
  if (!connection) {
    throw new Error(
      "No running Xum server for this root. Start Xum, or add --standalone to run privately and wait for the result."
    );
  }
  const options = connectedRunOptions(program, opts, connection);
  const message = messageArg.trim() || (await gatherMessageFromStdin()).trim();
  if (!message) throw new Error("No message provided. Pass as argument or pipe via stdin.");
  return connected((signal) =>
    submit(connection, { ...options, message }, Boolean(opts.wait), opts, signal)
  );
}
