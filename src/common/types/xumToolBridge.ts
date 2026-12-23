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
  /** False (`--no-attach`): the media the call returns stay out of its bash call's result. */
  attach: boolean;
}

export type BridgedToolOutputPart =
  | { type: "text"; text: string }
  /** Base64 data the CLI saves to a file; `attached`: it also goes with the bash call's result. */
  | { type: "media"; mediaType: string; data: string; attached: boolean }
  | { type: "url"; url: string };

export type BridgedToolCallAnswer =
  | { format: "text"; isError: boolean; parts: BridgedToolOutputPart[] }
  /** `value`: the model output's; each media part of a content result has `attached` too. */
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

/** One stream per invocation. Notices precede exactly one answer. */
export type BridgeAnswer =
  | { ok: true; result: unknown }
  | { ok: false; status: number; error: BridgeErrorBody };
export type BridgeEvent = { notice: string } | BridgeAnswer;
