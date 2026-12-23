import type { AssistantModelMessage, ModelMessage, ToolResultPart } from "ai";
import type { MuxMessage, MuxToolPart } from "@/common/types/message";
import { stripEncryptedContent } from "@/common/utils/messages/stripEncryptedContent";

/**
 * Anthropic server tools (#5887). A native web search sits between thinking blocks, and every
 * thinking block is bound to everything before it, so the next turn can replay that thinking
 * only if it sends the search back exactly as the API returned it: a `server_tool_use` block
 * and a `web_search_tool_result` block whose results keep their `encrypted_content` (the API
 * fails a request with missing or modified ciphertext). StreamManager stores such a search with
 * `providerExecuted: true` and its full output; convertToModelMessages turns that part back into
 * the provider-executed call and result inside the assistant message, the form the turn's own
 * steps sent.
 *
 * A search the API answered with an error object (`web_search_tool_result_error`) is stored
 * with the error beside the transcript's output (`errorText`), marked `nativeServerToolError`
 * instead of `providerExecuted`: builds before the mark hand a `providerExecuted` part's output
 * to the SDK's result conversion, which throws on the error object, and read the marked part as
 * the client tool pair they store a failed search as. The request build marks it
 * `providerExecuted` again (anthropicServerToolsForClient) and sends the error as the SDK's
 * error-json output, which the Anthropic provider turns back into the error block.
 *
 * A search the API deferred past a parallel client call has its result at the start of the next
 * step's response. Its part is stored at the call, marked `deferredResult`, and the request
 * moves the result to where the turn sent it (placeDeferredServerToolResults). A turn that ended
 * before that result came sent the call open; the rebuild drops it (decision D2: anything after
 * the tool results while it is open is a 400) but keeps the step's results as the turn sent them.
 *
 * Anything else (a server tool other than web search, a result the SDK's replay schema or the API
 * rejects, such as an untitled one) is stored as a client tool part without ciphertext, and the
 * stream-time receipt (turnReplayOffAfterServerTool) keeps the thinking after it out. Nothing
 * drops an untitled result within the turn: beside a client call, the next step fails to build
 * (the SDK's replay schema requires the title key), as before #5887, so no request sends it. The
 * rebuild sends the client pair.
 */
export function isReplayableWebSearch(toolName: string, input: unknown, output: unknown): boolean {
  return (
    toolName === "web_search" &&
    isPlainObject(input) &&
    Array.isArray(output) &&
    output.every(isReplayableWebSearchResult)
  );
}

/**
 * A web search the API failed, as the SDK streams its error (a tool-error part whose error is
 * `{ type: "web_search_tool_result_error", errorCode }`). The SDK replays it from error-json and
 * reads only `errorCode` (its extractErrorValue): without one it would send "unavailable".
 */
export function isReplayableWebSearchError(
  toolName: string,
  input: unknown,
  error: unknown
): boolean {
  return (
    toolName === "web_search" &&
    isPlainObject(input) &&
    isPlainObject(error) &&
    error.type === "web_search_tool_result_error" &&
    typeof error.errorCode === "string"
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A result that can replay natively: it has the fields the SDK's replay schema requires
 * (webSearch_20250305OutputSchema; a missing one makes request conversion throw) and a string
 * title, though that schema allows null. The API rejects a result whose title is null or
 * missing with a 400, and the SDK streams a null title as no key, so no request both repeats
 * such a result and is accepted (decision F2).
 */
function isReplayableWebSearchResult(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  return (
    item.type === "web_search_result" &&
    typeof item.url === "string" &&
    typeof item.encryptedContent === "string" &&
    typeof item.title === "string" &&
    (item.pageAge === null || typeof item.pageAge === "string")
  );
}

type MuxPart = MuxMessage["parts"][number];

/** A native server tool's stored part: a search, open or answered, or its error. */
export function isNativeServerToolPart(part: MuxPart): part is MuxToolPart {
  return (
    part.type === "dynamic-tool" &&
    (part.providerExecuted === true ||
      (part.state === "output-available" && part.nativeServerToolError === true))
  );
}

/**
 * The messages as `provider`'s client can send them. Native server-tool parts replay as the
 * blocks the API returned only on the Anthropic Messages wire (the "anthropic" options
 * namespace: the direct API or a passthrough gateway), a failed search's part marked
 * `providerExecuted` again; any other client gets their client form. Request-only; parts stay
 * 1:1.
 */
export function anthropicServerToolsForClient(
  messages: MuxMessage[],
  provider: string,
  optionsNamespace: string | undefined
): MuxMessage[] {
  const anthropicMessagesClient =
    provider === "anthropic" && (optionsNamespace ?? "anthropic") === "anthropic";
  const form = anthropicMessagesClient ? nativeForm : clientForm;
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => (isNativeServerToolPart(part) ? form(part) : part)),
  }));
}

/**
 * The part as the SDK replays it natively: provider-executed, a failed search's error included.
 * Every native part but a failed search's is stored provider-executed already. A failed search
 * keeps its mark, which changes nothing on a provider-executed part.
 */
function nativeForm(part: MuxToolPart): MuxToolPart {
  return { ...part, providerExecuted: true };
}

/**
 * The client form of a native server-tool part, for a request to another provider: no
 * `providerExecuted`, no ciphertext, no native error. That provider never saw the native
 * blocks, so it gets the tool call and result Xum sent before #5887. Only a part with a result
 * has an output and a native error. Any other part (an open call) comes out with an `output` key
 * of undefined, which the SDK never reads off a part without a result, so the form needs no
 * branch on the part's state.
 */
function clientForm(part: MuxToolPart): MuxToolPart {
  const read: MuxToolPart &
    Partial<Record<"errorText" | "nativeServerToolError" | "output", unknown>> = part;
  const {
    providerExecuted: _native,
    errorText: _nativeError,
    nativeServerToolError: _failed,
    ...clientPart
  } = read;
  // Bound before the return: an open call's form keeps that undefined `output`, which the
  // return's excess-property check would reject on the pending member.
  const client = { ...clientPart, output: stripEncryptedContent(clientPart.output) };
  return client;
}

/**
 * The native calls whose result is not where convertToModelMessages puts it (right after the
 * call): `deferred`, its result opened the next step's response; `open`, the turn ended before
 * that result came (decision D2: the rebuild drops the call).
 */
export type ServerToolResultPlacement = ReadonlyMap<string, "deferred" | "open">;

export function serverToolResultPlacement(
  messages: readonly MuxMessage[]
): ServerToolResultPlacement {
  const placement = new Map<string, "deferred" | "open">();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool" || part.providerExecuted !== true) continue;
      if (part.state === "input-available") placement.set(part.toolCallId, "open");
      else if (part.deferredResult) placement.set(part.toolCallId, "deferred");
    }
  }
  return placement;
}

/**
 * Request-only: an open call converts with an empty result beside it, as a deferred one does,
 * so the transforms see the step as the turn sent it: a call still open, whose step's tool
 * results carry their media (holdsDeferredProviderToolCall). placeDeferredServerToolResults
 * then drops the call and that result.
 */
export function holdOpenServerToolCalls(
  messages: MuxMessage[],
  placement: ServerToolResultPlacement
): MuxMessage[] {
  if (![...placement.values()].includes("open")) return messages;
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) =>
      part.type === "dynamic-tool" && placement.get(part.toolCallId) === "open"
        ? { ...part, state: "output-available" as const, output: [] }
        : part
    ),
  }));
}

/**
 * Request-only: a deferred result goes where the turn sent it. convertToModelMessages puts a
 * provider-executed part's result right after its call (it emits both from one part); the turn
 * sent the call in its step's assistant message and the result first in the next step's. Each
 * `deferred` result moves, in order, to the start of the next assistant message, or into a new
 * one before the next message that is not the step's tool results. An `open` call leaves with
 * its stand-in result.
 */
export function placeDeferredServerToolResults(
  messages: ModelMessage[],
  placement: ServerToolResultPlacement
): ModelMessage[] {
  if (placement.size === 0) return messages;
  const placed: ModelMessage[] = [];
  let carried: ToolResultPart[] = [];
  const flush = () => {
    if (carried.length > 0) placed.push({ role: "assistant", content: carried });
    carried = [];
  };
  for (const message of messages) {
    if (message.role === "assistant" && typeof message.content !== "string") {
      const { kept, moved } = splitDeferredResults(message.content, placement);
      const content = [...carried, ...kept];
      if (content.length > 0) placed.push({ ...message, content });
      carried = moved;
      continue;
    }
    if (message.role !== "tool") flush();
    placed.push(message);
  }
  flush();
  return placed;
}

type AssistantContent = Exclude<AssistantModelMessage["content"], string>;

function splitDeferredResults(content: AssistantContent, placement: ServerToolResultPlacement) {
  const fate = (part: AssistantContent[number]) =>
    part.type === "tool-result" || part.type === "tool-call"
      ? placement.get(part.toolCallId)
      : undefined;
  const moves = (part: AssistantContent[number]): part is ToolResultPart =>
    part.type === "tool-result" && fate(part) === "deferred";
  return {
    kept: content.filter((part) => fate(part) !== "open" && !moves(part)),
    moved: content.filter(moves),
  };
}
