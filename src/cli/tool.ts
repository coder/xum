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

interface BridgeAnswer {
  ok?: boolean;
  result?: unknown;
  error?: BridgeErrorBody;
}

/**
 * One bridge request. node:http, not fetch: fetch's default headers timeout (5 minutes in Node)
 * would end a call that blocks longer.
 */
function post(
  bridge: Bridge,
  op: string,
  body: unknown
): Promise<{ status: number; answer?: BridgeAnswer }> {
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
          let answer: BridgeAnswer | undefined;
          try {
            answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BridgeAnswer;
          } catch {
            answer = undefined;
          }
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

async function callBridge(bridge: Bridge, op: string, body: unknown): Promise<unknown> {
  let reply: { status: number; answer?: BridgeAnswer };
  try {
    reply = await post(bridge, op, body);
  } catch (error) {
    throw new CliExit(1, `cannot reach the bridge at ${bridge.url}: ${getErrorMessage(error)}`);
  }
  if (reply.answer?.ok === true) return reply.answer.result;
  const error = reply.answer?.error;
  const message = error?.message ?? `the bridge answered HTTP ${reply.status}`;
  if (error?.kind === "invalid_input") {
    const name = (body as { name: string }).name;
    const issues = (error.issues ?? []).map(
      (issue) => `  ${issue.pointer === "" ? "(input)" : issue.pointer}: ${issue.message}`
    );
    throw new CliExit(
      2,
      [message, ...issues, `Run \`xum tool ${name} --help\` for its input.`].join("\n")
    );
  }
  throw new CliExit(error?.kind === "unknown_tool" ? 2 : 1, message);
}

function listText(rows: readonly BridgedToolSummary[]): string {
  const width = Math.min(32, Math.max(0, ...rows.map((row) => row.name.length)));
  const lines = rows.map((row) => `${row.name.padEnd(width)}  ${row.summary}`.trimEnd());
  return `${lines.join("\n")}\n\nRun \`xum tool <name> --help\` for a tool's flags.\n`;
}

async function readJsonSource(source: JsonSource): Promise<string> {
  switch (source.kind) {
    case "inline":
      return source.text;
    case "stdin": {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    }
    case "file":
      try {
        return await fs.readFile(source.path, "utf8");
      } catch (error) {
        throw new ToolArgsError(`--json @${source.path}: ${getErrorMessage(error)}`);
      }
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
    if (part.type === "text") {
      lines.push(part.text);
    } else if (part.type === "url") {
      lines.push(part.url);
    } else {
      mediaDir ??= await fs.mkdtemp(path.join(env.XUM_SCRATCH_DIR ?? os.tmpdir(), "xum-tool-"));
      const file = path.join(mediaDir, `${lines.length + 1}.${mediaExtension(part.mediaType)}`);
      await fs.writeFile(file, Buffer.from(part.data, "base64"));
      lines.push(`[${part.mediaType} saved to ${file}]`);
    }
  }
  const text = lines.join("\n");
  return text.endsWith("\n") || text === "" ? text : `${text}\n`;
}

async function runTool(
  bridge: Bridge,
  name: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<number> {
  const description = (await callBridge(bridge, "describe", { name })) as BridgedToolDescription;
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(toolHelpText(description));
    return 0;
  }
  let input: Record<string, unknown>;
  let output: BridgedToolCallRequest["output"];
  try {
    const parsed = parseToolArgs(description, args);
    const json =
      parsed.json !== undefined ? parseJsonObject(await readJsonSource(parsed.json)) : {};
    input = { ...json, ...parsed.flags };
    output = parsed.output;
  } catch (error) {
    if (!(error instanceof ToolArgsError)) throw error;
    throw new CliExit(2, `${error.message}\nRun \`xum tool ${name} --help\` for its flags.`);
  }
  const request: BridgedToolCallRequest = { name, input, output };
  const answer = (await callBridge(bridge, "call", request)) as BridgedToolCallAnswer;
  if (answer.format === "json") {
    process.stdout.write(`${JSON.stringify(answer.value, null, 2)}\n`);
  } else {
    (answer.isError ? process.stderr : process.stdout).write(await outputText(answer.parts, env));
  }
  return answer.isError ? 1 : 0;
}

export async function main(
  args: readonly string[] = getArgsAfterSplice(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  const bare = command === "list" || command === "whoami";
  if (command === undefined || command.startsWith("-") || (bare && rest.length > 0)) {
    const problem =
      command === undefined ? "no tool given" : `unexpected arguments: ${args.join(" ")}`;
    process.stderr.write(`xum tool: ${problem}\n\n${USAGE}`);
    return 2;
  }
  const url = env[XUM_TOOL_URL_ENV];
  const token = env[XUM_TOOL_TOKEN_ENV];
  if (!url || !token) {
    process.stderr.write(
      `xum tool: ${XUM_TOOL_URL_ENV} and ${XUM_TOOL_TOKEN_ENV} are not set; run this in a Xum bash call with the tool bridge\n`
    );
    return 1;
  }
  const bridge = { url, token };
  try {
    if (command === "list") {
      process.stdout.write(
        listText((await callBridge(bridge, "list", {})) as BridgedToolSummary[])
      );
      return 0;
    }
    if (command === "whoami") {
      process.stdout.write(`${JSON.stringify(await callBridge(bridge, "whoami", {}))}\n`);
      return 0;
    }
    return await runTool(bridge, command, rest, env);
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    process.stderr.write(`xum tool ${command}: ${error.message}\n`);
    return error.code;
  }
}
