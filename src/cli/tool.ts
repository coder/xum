/**
 * `xum tool`: calls the Xum tool bridge of the bash call it runs in (bash-only experiment). The
 * bash tool sets XUM_TOOL_URL and XUM_TOOL_TOKEN for each call; nothing here reads Xum's home.
 * Every bridged tool call starts this module, so it stays a thin HTTP client.
 */
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import { getErrorMessage } from "@/common/utils/errors";
import { getArgsAfterSplice } from "./argv";

const USAGE = `Usage: xum tool <operation>

Calls the Xum tool bridge of the bash call this command runs in.

Operations:
  whoami   Print the workspace and the bash tool call this command runs for
`;

const OPERATIONS = new Set(["whoami"]);

interface BridgeAnswer {
  ok?: boolean;
  result?: unknown;
  error?: { message?: string };
}

type Parsed = { operation: string } | { exitCode: number; stdout?: string; stderr?: string };

function parseArgs(args: readonly string[]): Parsed {
  const [operation, ...rest] = args;
  if (operation === "--help" || operation === "-h") return { exitCode: 0, stdout: USAGE };
  if (operation !== undefined && OPERATIONS.has(operation) && rest.length === 0) {
    return { operation };
  }
  const problem =
    operation === undefined ? "no operation given" : `unknown operation: ${args.join(" ")}`;
  return { exitCode: 2, stderr: `xum tool: ${problem}\n\n${USAGE}` };
}

/** The operation's result, or the reason the call failed. */
async function callBridge(
  url: string,
  token: string,
  operation: string
): Promise<{ result: unknown } | { error: string }> {
  let response: Response;
  try {
    response = await fetch(`${url}/${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
  } catch (error) {
    return { error: `cannot reach the bridge at ${url}: ${getErrorMessage(error)}` };
  }
  const answer = (await response.json().catch(() => undefined)) as BridgeAnswer | undefined;
  if (response.ok && answer?.ok === true) return { result: answer.result };
  return { error: answer?.error?.message ?? `the bridge answered HTTP ${response.status}` };
}

/** Exit codes: 0 done, 1 the bridge failed or refused, 2 usage error. */
export async function main(
  args: readonly string[] = getArgsAfterSplice(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const parsed = parseArgs(args);
  if ("exitCode" in parsed) {
    process.stdout.write(parsed.stdout ?? "");
    process.stderr.write(parsed.stderr ?? "");
    return parsed.exitCode;
  }
  const url = env[XUM_TOOL_URL_ENV];
  const token = env[XUM_TOOL_TOKEN_ENV];
  if (!url || !token) {
    process.stderr.write(
      `xum tool: ${XUM_TOOL_URL_ENV} and ${XUM_TOOL_TOKEN_ENV} are not set; run this in a Xum bash call with the tool bridge\n`
    );
    return 1;
  }
  const outcome = await callBridge(url, token, parsed.operation);
  if ("error" in outcome) {
    process.stderr.write(`xum tool: ${outcome.error}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
  return 0;
}
