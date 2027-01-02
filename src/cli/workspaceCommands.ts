import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ORPCError } from "@orpc/client";
import { Command } from "commander";
import type {
  CliReceipt,
  CliRunInput,
  CliSendInput,
  CliWorkspace,
} from "@/common/orpc/schemas/workspaceCli";
import { getArgsAfterSplice, WORKSPACE_COMMANDS } from "./argv";
import { connectWorkspaceCli, type WorkspaceConnection } from "./workspaceClient";

interface OutputOptions {
  json?: boolean;
  quiet?: boolean;
}

async function requireServer() {
  const connection = await connectWorkspaceCli();
  if (!connection) throw new Error("No running Xum server for this root.");
  return connection;
}

// Ctrl-C disconnects just this observer, never the accepted work.
export async function connected(action: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  try {
    return await action(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

// Only readers enter this loop. A lost acknowledgment is not permission to submit again.
async function reconnect<T>(
  initial: WorkspaceConnection,
  signal: AbortSignal,
  read: (connection: WorkspaceConnection) => Promise<T>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read(attempt === 0 ? initial : await requireServer());
    } catch (error) {
      if (
        attempt >= 2 ||
        (error instanceof ORPCError &&
          error.code !== "UNAUTHORIZED" &&
          error.code !== "SERVICE_UNAVAILABLE")
      )
        throw error;
      await delay(250 * (attempt + 1), undefined, { signal });
    }
  }
}

function isPending(receipt: CliReceipt) {
  return receipt.state === "running" || receipt.state === "queued";
}

function reportReceipt(requestId: string, receipt: CliReceipt, options: OutputOptions) {
  if (receipt.requestId !== requestId) throw new Error("Unexpected workspace receipt.");
  if (!options.quiet) console.error(`Workspace: ${receipt.workspaceId} (${receipt.state})`);
}

function printReceipt(receipt: CliReceipt, options: OutputOptions, wait: boolean) {
  if (options.json) console.log(JSON.stringify(receipt));
  if ("error" in receipt) {
    console.error(`${receipt.state}: ${receipt.error}`);
    return 1;
  }
  if (!options.json) {
    if (wait && receipt.state === "completed") console.log(receipt.answer);
    else console.log(receipt.workspaceId);
  }
  return 0;
}

async function followRequest(
  connection: WorkspaceConnection,
  requestId: string,
  signal: AbortSignal,
  traceId?: string
) {
  return reconnect(connection, signal, async ({ client }) => {
    const events = await client.follow({ requestId, traceId }, { signal });
    for await (const event of events) {
      if (event.requestId !== requestId) throw new Error("Unexpected workspace receipt.");
      if (!isPending(event)) return event;
    }
    throw new Error(`Lost connection. Recover with xum wait --request ${requestId}.`);
  });
}

export async function submit(
  connection: WorkspaceConnection,
  input: Omit<CliRunInput, "requestId"> | Omit<CliSendInput, "requestId">,
  wait: boolean,
  options: OutputOptions,
  signal: AbortSignal
): Promise<number> {
  const requestId = randomUUID();
  console.error(`Request: ${requestId}`);
  const { client } = connection;
  let receipt: CliReceipt;
  try {
    receipt =
      "workspaceId" in input
        ? await client.send(
            { ...input, requestId, traceId: wait ? connection.traceId : undefined },
            { signal }
          )
        : await client.run({ ...input, requestId }, { signal });
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    throw new Error(
      `Submission outcome unknown. Check xum logs --request ${requestId} before retrying.`
    );
  }
  reportReceipt(requestId, receipt, options);
  if (wait && isPending(receipt)) {
    // Passive logs viewers do not release the sender's scheduler slot.
    receipt = await followRequest(connection, requestId, signal, connection.traceId);
  }
  return printReceipt(receipt, options, wait);
}

interface WorkspaceOptions extends OutputOptions {
  archived?: boolean;
  all?: boolean;
  request?: string;
  follow?: boolean;
  wait?: boolean;
  yes?: boolean;
}

function workspaceProgram(command: string) {
  const program = new Command()
    .name(`xum ${command}`)
    .description(WORKSPACE_COMMANDS[command])
    .allowExcessArguments(false)
    .option("--json", "print JSON (one record per line for chat logs)")
    .option("-q, --quiet", "only print results and request IDs");
  switch (command) {
    case "ls":
      program
        .option("--archived", "list only archived workspaces")
        .option("--all", "include archived workspaces");
      break;
    case "send":
      program
        .argument("<workspace>")
        .argument("<message...>")
        .option("--wait", "wait for this request's answer");
      break;
    case "wait":
      program
        .argument("[workspace]", "workspace that xum run started")
        .option("--request <id>", "wait for this run or send instead");
      break;
    case "stop":
    case "archive":
    case "unarchive":
      program.argument("<workspace>");
      break;
    case "rm":
      program.argument("<workspace>").option("--yes", "confirm removal of this workspace");
      break;
    case "logs":
      program
        .argument("[workspace]")
        .option("-f, --follow", "follow new messages or wait for a request")
        .option("--request <id>", "read the result of a run or send");
      break;
  }
  return program;
}

function parseWorkspaceCommand() {
  const [command, ...args] = getArgsAfterSplice();
  const program = workspaceProgram(command).parse(args, { from: "user" });
  const options = program.opts<WorkspaceOptions>();
  const [workspaceId, ...message] = program.args;
  if (options.archived && options.all) throw new Error("Specify either --archived or --all.");
  if (
    (command === "logs" || command === "wait") &&
    Boolean(workspaceId) === Boolean(options.request)
  ) {
    throw new Error("Specify either a workspace or --request <id>.");
  }
  if (command === "rm" && !options.yes)
    throw new Error("Removal requires explicit confirmation with --yes.");
  return { command, options, workspaceId, message: message.join(" ") };
}

function printWorkspaces(workspaces: CliWorkspace[], options: OutputOptions) {
  if (options.json) {
    console.log(JSON.stringify(workspaces));
    return;
  }
  for (const item of workspaces) {
    console.log(
      options.quiet
        ? item.workspaceId
        : [item.workspaceId, item.status, item.title ?? item.name, item.projectPath].join("\t")
    );
  }
}

async function readRequest(
  connection: WorkspaceConnection,
  requestId: string,
  options: WorkspaceOptions,
  signal: AbortSignal
) {
  const receipt = options.follow
    ? await followRequest(connection, requestId, signal)
    : await connection.client.status({ requestId }, { signal });
  reportReceipt(requestId, receipt, options);
  return printReceipt(receipt, options, true);
}

/** Level-triggered: a run that already ended returns its saved answer at once. */
async function waitForAnswer(
  connection: WorkspaceConnection,
  workspaceId: string,
  options: WorkspaceOptions,
  signal: AbortSignal
) {
  const requestId =
    options.request ?? (await connection.client.runRequest({ workspaceId }, { signal })).requestId;
  // The trace lends the caller's scheduler slot, and tells the server who reads the answer, so a
  // detached run does not also wake that agent.
  const receipt = await followRequest(connection, requestId, signal, connection.traceId);
  reportReceipt(requestId, receipt, options);
  return printReceipt(receipt, options, true);
}

function readLogs(
  connection: WorkspaceConnection,
  workspaceId: string,
  options: WorkspaceOptions,
  signal: AbortSignal
) {
  if (options.request) return readRequest(connection, options.request, options, signal);
  let after: number | undefined;
  return reconnect(connection, signal, async ({ client }) => {
    const logs = await client.logs({ workspaceId, follow: options.follow, after }, { signal });
    for await (const line of logs) {
      if (after != null && line.sequence <= after) continue;
      console.log(
        options.json
          ? JSON.stringify(line)
          : options.quiet
            ? line.text
            : `${line.fromWorkspaceId ?? line.role}: ${line.text}`
      );
      after = line.sequence;
    }
    if (options.follow) throw new Error("Lost connection to the workspace logs.");
    return 0;
  });
}

async function mutateWorkspace(
  client: WorkspaceConnection["client"],
  command: "stop" | "archive" | "unarchive" | "rm",
  workspaceId: string,
  options: OutputOptions,
  signal: AbortSignal
) {
  const result =
    command === "rm"
      ? await client.remove({ workspaceId, confirmed: true }, { signal })
      : await client[command]({ workspaceId }, { signal });
  if (options.json) console.log(JSON.stringify(result));
  else if (!options.quiet) console.log(workspaceId);
  return 0;
}

export async function main(): Promise<number> {
  const { command, options, workspaceId, message } = parseWorkspaceCommand();
  return connected(async (signal) => {
    const connection = await requireServer();
    switch (command) {
      case "send":
        return submit(connection, { workspaceId, message }, Boolean(options.wait), options, signal);
      case "ls":
      case "ps": {
        const workspaces = await connection.client.list(
          options.archived || options.all
            ? { scope: options.archived ? "archived" : "all" }
            : { activeOnly: command === "ps" },
          { signal }
        );
        printWorkspaces(workspaces, options);
        break;
      }
      case "logs":
        return readLogs(connection, workspaceId, options, signal);
      case "wait":
        return waitForAnswer(connection, workspaceId, options, signal);
      case "stop":
      case "archive":
      case "unarchive":
      case "rm":
        return mutateWorkspace(connection.client, command, workspaceId, options, signal);
    }
    return 0;
  });
}
