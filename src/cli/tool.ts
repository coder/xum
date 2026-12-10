/**
 * `xum tool`: calls the Xum tools of the bash call it runs in, through that call's tool bridge
 * (bash-only experiment). The bash tool sets XUM_TOOL_URL and XUM_TOOL_TOKEN for each call. The
 * tool list, the schemas and the input check live in the bridge: this keeps no schema of its own.
 * Every bridged tool call starts this module, so it stays a thin HTTP client.
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import type {
  BridgeErrorBody,
  BridgedToolCallAnswer,
  BridgedToolCallRequest,
  BridgedToolDescription,
  BridgedToolOutputPart,
  BridgedToolSummary,
} from "@/common/types/xumToolBridge";
import { getErrorMessage } from "@/common/utils/errors";
import { getArgsAfterSplice } from "./argv";
import {
  parseJsonObject,
  parseToolArgs,
  toolHelpText,
  ToolArgsError,
  type JsonSource,
} from "./toolInput";

const USAGE = `Usage:
  xum tool list                List the tools this bash call can call
  xum tool <name> --help       Show a tool's flags
  xum tool <name> [flags] [--json <object|-|@file>] [--output json]
  xum tool whoami              Print the workspace and the bash tool call this command runs for

Calls the Xum tools of the bash call this command runs in.
`;

/** Where the command reads and writes; the process's own streams outside tests. */
export interface ToolCliIo {
  stdout: Pick<NodeJS.WritableStream, "write">;
  stderr: Pick<NodeJS.WritableStream, "write">;
  stdin: AsyncIterable<Buffer | string> | Iterable<Buffer | string>;
}

/** Exit codes: 0 done, 1 the tool or the bridge failed, 2 a usage or input error. */
class CliExit extends Error {
  constructor(
    readonly code: 1 | 2,
    message: string
  ) {
    super(message);
  }
}

interface Bridge {
  url: string;
  token: string;
}

interface BridgeReply {
  status: number;
  answer?: { ok?: boolean; result?: unknown; error?: BridgeErrorBody };
}

function parseAnswer(body: Buffer): BridgeReply["answer"] {
  try {
    return JSON.parse(body.toString("utf8")) as BridgeReply["answer"];
  } catch {
    return undefined;
  }
}

/**
 * One bridge request. node:http, not fetch: fetch's default headers timeout (5 minutes in Node)
 * would end a call that blocks longer.
 */
function post(bridge: Bridge, op: string, body: unknown): Promise<BridgeReply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      `${bridge.url}/${op}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const answer = parseAnswer(Buffer.concat(chunks));
          resolve({
            status: response.statusCode ?? 0,
            ...(answer !== undefined ? { answer } : {}),
          });
        });
      }
    );
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

function invalidInputText(error: BridgeErrorBody, tool: string | undefined): string {
  const issues = (error.issues ?? []).map(
    (issue) => `  ${issue.pointer === "" ? "(input)" : issue.pointer}: ${issue.message}`
  );
  const hint = `Run \`xum tool ${tool ?? "<name>"} --help\` for its input.`;
  return [error.message, ...issues, hint].join("\n");
}

/** A refused request as the exit it causes; an invalid input lists each problem. */
function refusal(reply: BridgeReply, tool: string | undefined): CliExit {
  const error = reply.answer?.error;
  if (error === undefined) return new CliExit(1, `the bridge answered HTTP ${reply.status}`);
  if (error.kind === "invalid_input") return new CliExit(2, invalidInputText(error, tool));
  return new CliExit(error.kind === "unknown_tool" ? 2 : 1, error.message);
}

async function callBridge(
  bridge: Bridge,
  op: string,
  body: { name?: string } & Record<string, unknown>
): Promise<unknown> {
  let reply: BridgeReply;
  try {
    reply = await post(bridge, op, body);
  } catch (error) {
    throw new CliExit(1, `cannot reach the bridge at ${bridge.url}: ${getErrorMessage(error)}`);
  }
  if (reply.answer?.ok === true) return reply.answer.result;
  throw refusal(reply, body.name);
}

function listText(rows: readonly BridgedToolSummary[]): string {
  const width = Math.min(32, Math.max(0, ...rows.map((row) => row.name.length)));
  const lines = rows.map((row) => `${row.name.padEnd(width)}  ${row.summary}`.trimEnd());
  return `${lines.join("\n")}\n\nRun \`xum tool <name> --help\` for a tool's flags.\n`;
}

async function readJsonSource(source: JsonSource, io: ToolCliIo): Promise<string> {
  if (source.kind === "inline") return source.text;
  if (source.kind === "stdin") {
    const chunks: Buffer[] = [];
    for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }
  try {
    return await fs.readFile(source.path, "utf8");
  } catch (error) {
    throw new ToolArgsError(`--json @${source.path}: ${getErrorMessage(error)}`);
  }
}

/** The call's input: the `--json` object with the flags over it. */
async function readInput(
  description: BridgedToolDescription,
  args: readonly string[],
  io: ToolCliIo
): Promise<Pick<BridgedToolCallRequest, "input" | "output">> {
  try {
    const parsed = parseToolArgs(description, args);
    const json =
      parsed.json !== undefined ? parseJsonObject(await readJsonSource(parsed.json, io)) : {};
    return { input: { ...json, ...parsed.flags }, output: parsed.output };
  } catch (error) {
    if (!(error instanceof ToolArgsError)) throw error;
    throw new CliExit(
      2,
      `${error.message}\nRun \`xum tool ${description.name} --help\` for its flags.`
    );
  }
}

function mediaExtension(mediaType: string): string {
  const subtype =
    mediaType
      .split("/")[1]
      ?.split("+")[0]
      ?.replace(/[^A-Za-z0-9]/g, "") ?? "";
  return subtype !== "" ? subtype.toLowerCase() : "bin";
}

/** Text parts as they are; media saved to files, their paths printed. */
async function outputText(
  parts: readonly BridgedToolOutputPart[],
  env: NodeJS.ProcessEnv
): Promise<string> {
  let mediaDir: string | undefined;
  const lines: string[] = [];
  for (const part of parts) {
    if (part.type !== "media") {
      lines.push(part.type === "text" ? part.text : part.url);
      continue;
    }
    mediaDir ??= await fs.mkdtemp(path.join(env.XUM_SCRATCH_DIR ?? os.tmpdir(), "xum-tool-"));
    const file = path.join(mediaDir, `${lines.length + 1}.${mediaExtension(part.mediaType)}`);
    await fs.writeFile(file, Buffer.from(part.data, "base64"));
    lines.push(`[${part.mediaType} saved to ${file}]`);
  }
  const text = lines.join("\n");
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

async function writeAnswer(
  answer: BridgedToolCallAnswer,
  io: ToolCliIo,
  env: NodeJS.ProcessEnv
): Promise<number> {
  if (answer.format === "json") {
    io.stdout.write(`${JSON.stringify(answer.value, null, 2)}\n`);
  } else {
    (answer.isError ? io.stderr : io.stdout).write(await outputText(answer.parts, env));
  }
  return answer.isError ? 1 : 0;
}

async function runTool(
  bridge: Bridge,
  name: string,
  args: readonly string[],
  context: { io: ToolCliIo; env: NodeJS.ProcessEnv }
): Promise<number> {
  const description = (await callBridge(bridge, "describe", { name })) as BridgedToolDescription;
  if (args.includes("--help") || args.includes("-h")) {
    context.io.stdout.write(toolHelpText(description));
    return 0;
  }
  const request = { name, ...(await readInput(description, args, context.io)) };
  const answer = (await callBridge(bridge, "call", request)) as BridgedToolCallAnswer;
  return writeAnswer(answer, context.io, context.env);
}

/** What is wrong with the command line before any tool is named, if anything. */
function usageProblem(args: readonly string[]): string | undefined {
  const [command, ...rest] = args;
  if (command === undefined) return "no tool given";
  const bare = command === "list" || command === "whoami";
  return command.startsWith("-") || (bare && rest.length > 0)
    ? `unexpected arguments: ${args.join(" ")}`
    : undefined;
}

function bridgeOf(env: NodeJS.ProcessEnv): Bridge | undefined {
  const url = env[XUM_TOOL_URL_ENV];
  const token = env[XUM_TOOL_TOKEN_ENV];
  return url && token ? { url, token } : undefined;
}

async function run(
  bridge: Bridge,
  args: readonly string[],
  context: { io: ToolCliIo; env: NodeJS.ProcessEnv }
): Promise<number> {
  const [command, ...rest] = args;
  if (command === "list") {
    const rows = (await callBridge(bridge, "list", {})) as BridgedToolSummary[];
    context.io.stdout.write(listText(rows));
    return 0;
  }
  if (command === "whoami") {
    context.io.stdout.write(`${JSON.stringify(await callBridge(bridge, "whoami", {}))}\n`);
    return 0;
  }
  return runTool(bridge, command, rest, context);
}

export async function main(
  args: readonly string[] = getArgsAfterSplice(),
  env: NodeJS.ProcessEnv = process.env,
  io: ToolCliIo = process
): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(USAGE);
    return 0;
  }
  const problem = usageProblem(args);
  if (problem !== undefined) {
    io.stderr.write(`xum tool: ${problem}\n\n${USAGE}`);
    return 2;
  }
  const bridge = bridgeOf(env);
  if (bridge === undefined) {
    io.stderr.write(
      `xum tool: ${XUM_TOOL_URL_ENV} and ${XUM_TOOL_TOKEN_ENV} are not set; run this in a Xum bash call with the tool bridge\n`
    );
    return 1;
  }
  try {
    return await run(bridge, args, { io, env });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    io.stderr.write(`xum tool ${args[0]}: ${error.message}\n`);
    return error.code;
  }
}
