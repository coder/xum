import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ORPCError } from "@orpc/client";
import { Command } from "commander";
import type { CliReceipt, CliRunInput, CliSendInput } from "@/common/orpc/schemas/workspaceCli";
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
      if (event.state !== "queued" && event.state !== "running") return event;
    }
    throw new Error(`Lost connection. Recover with xum logs --request ${requestId}.`);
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
  if (receipt.requestId !== requestId) throw new Error("Unexpected workspace receipt.");
  if (!options.quiet) console.error(`Workspace: ${receipt.workspaceId} (${receipt.state})`);
  if (wait && (receipt.state === "running" || receipt.state === "queued")) {
    // Passive logs viewers do not release the sender's scheduler slot.
    receipt = await followRequest(connection, requestId, signal, connection.traceId);
  }
  return printReceipt(receipt, options, wait);
}

interface WorkspaceOptions extends OutputOptions {
  request?: string;
  follow?: boolean;
  wait?: boolean;
  yes?: boolean;
}

export async function main(): Promise<number> {
  const [command, ...args] = getArgsAfterSplice();
  const program = new Command()
    .name(`xum ${command}`)
    .description(WORKSPACE_COMMANDS[command])
    .allowExcessArguments(false)
    .option("--json", "print JSON (one record per line for chat logs)")
    .option("-q, --quiet", "only print results and request IDs");
  switch (command) {
    case "send":
      program
        .argument("<workspace>")
        .argument("<message...>")
        .option("--wait", "wait for this request's answer");
      break;
    case "stop":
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
  program.parse(args, { from: "user" });
  const options = program.opts<WorkspaceOptions>();
  const [workspaceId, ...message] = program.args;
  if (command === "logs" && Boolean(workspaceId) === Boolean(options.request)) {
    throw new Error("Specify either a workspace or --request <id>.");
  }
  if (command === "rm" && !options.yes)
    throw new Error("Removal requires explicit confirmation with --yes.");
  return connected(async (signal) => {
    const connection = await requireServer();
    const { client } = connection;
    switch (command) {
      case "send":
        return submit(
          connection,
          { workspaceId, message: message.join(" ") },
          Boolean(options.wait),
          options,
          signal
        );
      case "ls":
      case "ps": {
        const workspaces = await client.list({ activeOnly: command === "ps" }, { signal });
        if (options.json) console.log(JSON.stringify(workspaces));
        else
          for (const item of workspaces) {
            console.log(
              options.quiet
                ? item.workspaceId
                : [item.workspaceId, item.status, item.title ?? item.name, item.projectPath].join(
                    "\t"
                  )
            );
          }
        break;
      }
      case "logs": {
        if (options.request) {
          const requestId = options.request;
          const receipt = options.follow
            ? await followRequest(connection, requestId, signal)
            : await client.status({ requestId }, { signal });
          if (receipt.requestId !== requestId) throw new Error("Unexpected workspace receipt.");
          if (!options.quiet) console.error(`Workspace: ${receipt.workspaceId} (${receipt.state})`);
          return printReceipt(receipt, options, true);
        }
        let after: number | undefined;
        await reconnect(connection, signal, async ({ client: reader }) => {
          const logs = await reader.logs(
            { workspaceId, follow: options.follow, after },
            { signal }
          );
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
        });
        break;
      }
      case "stop":
      case "rm": {
        const result =
          command === "stop"
            ? await client.stop({ workspaceId }, { signal })
            : await client.remove({ workspaceId, confirmed: true }, { signal });
        if (options.json) console.log(JSON.stringify(result));
        else if (!options.quiet) console.log(workspaceId);
        break;
      }
    }
    return 0;
  });
}
