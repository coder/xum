/**
 * The `xum tool` bridge (bash-only experiment): the bash tool hands each call a loopback URL and a
 * token, and the `xum tool` CLI in that call sends its requests there.
 */
export const XUM_TOOL_URL_ENV = "XUM_TOOL_URL";
export const XUM_TOOL_TOKEN_ENV = "XUM_TOOL_TOKEN";

/**
 * The `accept` type of a CLI that prints notices while its call runs: the bridge then answers
 * with a `{"notice": text}` line per notice, and the answer as the last line with its `status`.
 * A client that does not ask gets the answer alone, as JSON.
 */
export const XUM_TOOL_NOTICES_MEDIA_TYPE = "application/x-ndjson";

/**
 * The instance API token, which agent commands do not get where Xum can keep it from them
 * (sandboxed commands, bash with the bridge): that API answers consent routes (sandbox approvals,
 * questions, trust) that an agent must never answer.
 */
export const SERVER_AUTH_TOKEN_ENV_NAMES = [
  "XUM_SERVER_AUTH_TOKEN",
  "MUX_SERVER_AUTH_TOKEN",
] as const;
