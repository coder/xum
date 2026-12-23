/** Correlation only. Workspace access comes from the authenticated oRPC context. */
export const XUM_TOOL_CALL_ID_ENV = "XUM_TOOL_CALL_ID";

/**
 * The instance API token, which agent commands do not get where Xum can keep it from them
 * (sandboxed commands, bash with the bridge): that API answers consent routes (sandbox approvals,
 * questions, trust) that an agent must never answer.
 */
export const SERVER_AUTH_TOKEN_ENV_NAMES = [
  "XUM_SERVER_AUTH_TOKEN",
  "MUX_SERVER_AUTH_TOKEN",
] as const;
