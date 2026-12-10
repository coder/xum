/**
 * `xum tool`: calls the Xum tool bridge of the bash call it runs in (bash-only experiment). The
 * bash tool sets XUM_TOOL_URL and XUM_TOOL_TOKEN for each call; nothing here reads Xum's home.
 * Every bridged tool call starts this module, so it stays a thin HTTP client.
 */
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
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

/** Exit codes: 0 done, 1 the bridge failed or refused, 2 usage error. */
export async function main(
  args: readonly string[] = getArgsAfterSplice(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const [operation, ...rest] = args;
  if (operation === "--help" || operation === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (operation === undefined || !OPERATIONS.has(operation) || rest.length > 0) {
    const problem =
      operation === undefined ? "no operation given" : `unknown operation: ${args.join(" ")}`;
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
  let response: Response;
  try {
    response = await fetch(`${url}/${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`xum tool: cannot reach the bridge at ${url}: ${reason}\n`);
    return 1;
  }
  const answer = (await response.json().catch(() => undefined)) as BridgeAnswer | undefined;
  if (!response.ok || answer?.ok !== true) {
    const reason = answer?.error?.message ?? `the bridge answered HTTP ${response.status}`;
    process.stderr.write(`xum tool: ${reason}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(answer.result)}\n`);
  return 0;
}
