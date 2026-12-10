/**
 * What the `xum tool` CLI and the tool bridge send each other (bash-only experiment). Types only:
 * the CLI starts once per bridged tool call and imports nothing heavy.
 */

/** A JSON Schema as the bridge serves it: a server's or a converted zod schema, unchecked. */
export type ToolInputJsonSchema = Record<string, unknown>;

/** `list`: one row per tool this bash call's turn may call through the bridge. */
export interface BridgedToolSummary {
  name: string;
  /** The description's first sentence. */
  summary: string;
}

/** `describe` answers with the tool as the bridge serves it. */
export interface BridgedToolDescription {
  name: string;
  description: string;
  inputSchema: ToolInputJsonSchema;
}

export interface BridgedToolDescribeRequest {
  name: string;
}

/** "text": what the model would see as the tool result; "json": the whole result. */
export type BridgedToolOutputFormat = "text" | "json";

export interface BridgedToolCallRequest {
  name: string;
  input: unknown;
  output: BridgedToolOutputFormat;
}

export type BridgedToolOutputPart =
  | { type: "text"; text: string }
  /** Base64 data the CLI saves to a file. */
  | { type: "media"; mediaType: string; data: string }
  | { type: "url"; url: string };

export type BridgedToolCallAnswer =
  | { format: "text"; isError: boolean; parts: BridgedToolOutputPart[] }
  | { format: "json"; isError: boolean; value: unknown };

/** One problem with a call's input: a JSON Pointer into the input ("" is the whole input). */
export interface BridgedToolInputIssue {
  pointer: string;
  message: string;
}

/** The `error` of a refused bridge request. */
export interface BridgeErrorBody {
  message: string;
  kind?: "unknown_tool" | "invalid_input";
  issues?: BridgedToolInputIssue[];
}
