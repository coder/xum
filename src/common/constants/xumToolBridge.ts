/**
 * The `xum tool` bridge (bash-only experiment): the bash tool hands each call a loopback URL and a
 * token, and the `xum tool` CLI in that call sends its requests there.
 */
export const XUM_TOOL_URL_ENV = "XUM_TOOL_URL";
export const XUM_TOOL_TOKEN_ENV = "XUM_TOOL_TOKEN";

/**
 * Bash with the bridge does not get the instance API token: that API answers consent routes
 * (sandbox approvals, questions, trust) that an agent must never answer.
 */
export const XUM_TOOL_BRIDGE_UNSET_ENV = [
  "XUM_SERVER_AUTH_TOKEN",
  "MUX_SERVER_AUTH_TOKEN",
] as const;
