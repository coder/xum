/**
 * `xum tool`: calls the Xum tools of the bash call it runs in, through that call's tool bridge
 * (bash-only experiment). The tool list, the schemas and the input check live in the bridge: this
 * keeps no schema of its own.
 * Every bridged tool call starts this module, so it stays a thin HTTP client.
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  XUM_TOOL_NOTICES_MEDIA_TYPE,
  XUM_TOOL_TOKEN_ENV,
  XUM_TOOL_URL_ENV,
} from "@/common/constants/xumToolBridge";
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
  xum tool <name> [flags] [--json <object|-|@file>] [--output json] [--no-attach]
  xum tool whoami              Print the workspace and the bash tool call this command runs for

Calls the Xum tools of the bash call this command runs in.
`;

export interface ToolCliIo {
  stdout: Pick<NodeJS.WritableStream, "write">;
  stderr: Pick<NodeJS.WritableStream, "write">;
  stdin: AsyncIterable<Buffer | string> | Iterable<Buffer | string>;
}

const EXIT = { done: 0, failed: 1, badInput: 2 } as const;
type ExitCode = (typeof EXIT)[keyof typeof EXIT];

class CliExit extends Error {
  constructor(
    readonly code: Exclude<ExitCode, typeof EXIT.done>,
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
  answer?: { ok?: boolean; result?: unknown; error?: BridgeErrorBody; status?: number };
}

function parseAnswer(body: string): BridgeReply["answer"] {
  try {
    return JSON.parse(body) as BridgeReply["answer"];
  } catch {
    return undefined;
  }
}

/** The body, or with notices (XUM_TOOL_NOTICES_MEDIA_TYPE) its last line, each notice told. */
async function readAnswer(
  response: http.IncomingMessage,
  onNotice: (text: string) => void
): Promise<string> {
  if (response.headers["content-type"] !== XUM_TOOL_NOTICES_MEDIA_TYPE) {
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  let answer = "";
  for await (const line of readline.createInterface({ input: response, crlfDelay: Infinity })) {
    const notice = (parseAnswer(line) as { notice?: unknown } | undefined)?.notice;
    if (typeof notice === "string") onNotice(notice);
    else answer = line;
  }
  return answer;
}

/**
 * node:http, not fetch: fetch's default headers timeout (5 minutes in Node) would end a call that
 * blocks longer.
 */
function post(
  bridge: Bridge,
  op: string,
  body: unknown,
  onNotice: (text: string) => void
): Promise<BridgeReply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      `${bridge.url}/${op}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
          accept: `${XUM_TOOL_NOTICES_MEDIA_TYPE}, application/json`,
        },
      },
      (response) => {
        readAnswer(response, onNotice).then((text) => {
          const answer = parseAnswer(text);
          resolve({
            status: answer?.status ?? response.statusCode ?? 0,
            ...(answer !== undefined ? { answer } : {}),
          });
        }, reject);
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

function refusal(reply: BridgeReply, tool: string | undefined): CliExit {
  const error = reply.answer?.error;
  if (error === undefined)
    return new CliExit(EXIT.failed, `the bridge answered HTTP ${reply.status}`);
  if (error.kind === "invalid_input")
    return new CliExit(EXIT.badInput, invalidInputText(error, tool));
  return new CliExit(error.kind === "unknown_tool" ? EXIT.badInput : EXIT.failed, error.message);
}

async function callBridge(
  bridge: Bridge,
  op: string,
  body: { name?: string } & Record<string, unknown>,
  onNotice: (text: string) => void = () => undefined
): Promise<unknown> {
  let reply: BridgeReply;
  try {
    reply = await post(bridge, op, body, onNotice);
  } catch (error) {
    throw new CliExit(
      EXIT.failed,
      `cannot reach the bridge at ${bridge.url}: ${getErrorMessage(error)}`
    );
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

async function readInput(
  description: BridgedToolDescription,
  args: readonly string[],
  io: ToolCliIo
): Promise<{ help: true } | Omit<BridgedToolCallRequest, "name">> {
  try {
    const parsed = parseToolArgs(description, args);
    if (parsed.help) return { help: true };
    const json =
      parsed.json !== undefined ? parseJsonObject(await readJsonSource(parsed.json, io)) : {};
    return { input: { ...json, ...parsed.flags }, output: parsed.output, attach: parsed.attach };
  } catch (error) {
    if (!(error instanceof ToolArgsError)) throw error;
    throw new CliExit(
      EXIT.badInput,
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
    lines.push(
      part.attached
        ? `[${part.mediaType} saved to ${file} and attached to this bash call's result]`
        : `[${part.mediaType} saved to ${file}]`
    );
  }
  const text = lines.join("\n");
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

async function writeAnswer(
  answer: BridgedToolCallAnswer,
  io: ToolCliIo,
  env: NodeJS.ProcessEnv
): Promise<ExitCode> {
  if (answer.format === "json") {
    io.stdout.write(`${JSON.stringify(answer.value, null, 2)}\n`);
  } else {
    (answer.isError ? io.stderr : io.stdout).write(await outputText(answer.parts, env));
  }
  return answer.isError ? EXIT.failed : EXIT.done;
}

async function runTool(
  bridge: Bridge,
  name: string,
  args: readonly string[],
  context: { io: ToolCliIo; env: NodeJS.ProcessEnv }
): Promise<ExitCode> {
  const description = (await callBridge(bridge, "describe", { name })) as BridgedToolDescription;
  const input = await readInput(description, args, context.io);
  if ("help" in input) {
    context.io.stdout.write(toolHelpText(description));
    return EXIT.done;
  }
  // A notice tells how the call fares while it runs (a task waiting for a parallel slot).
  const notice = (text: string) => context.io.stderr.write(`xum tool ${name}: ${text}\n`);
  const answer = (await callBridge(
    bridge,
    "call",
    { name, ...input },
    notice
  )) as BridgedToolCallAnswer;
  return writeAnswer(answer, context.io, context.env);
}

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
): Promise<ExitCode> {
  const [command, ...rest] = args;
  if (command === "list") {
    const rows = (await callBridge(bridge, "list", {})) as BridgedToolSummary[];
    context.io.stdout.write(listText(rows));
    return EXIT.done;
  }
  if (command === "whoami") {
    context.io.stdout.write(`${JSON.stringify(await callBridge(bridge, "whoami", {}))}\n`);
    return EXIT.done;
  }
  return runTool(bridge, command, rest, context);
}

export async function main(
  args: readonly string[] = getArgsAfterSplice(),
  env: NodeJS.ProcessEnv = process.env,
  io: ToolCliIo = process
): Promise<ExitCode> {
  if (args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(USAGE);
    return EXIT.done;
  }
  const problem = usageProblem(args);
  if (problem !== undefined) {
    io.stderr.write(`xum tool: ${problem}\n\n${USAGE}`);
    return EXIT.badInput;
  }
  const bridge = bridgeOf(env);
  if (bridge === undefined) {
    io.stderr.write(
      `xum tool: ${XUM_TOOL_URL_ENV} and ${XUM_TOOL_TOKEN_ENV} are not set; run this in a Xum bash call with the tool bridge\n`
    );
    return EXIT.failed;
  }
  try {
    return await run(bridge, args, { io, env });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    io.stderr.write(`xum tool ${args[0]}: ${error.message}\n`);
    return error.code;
  }
}
