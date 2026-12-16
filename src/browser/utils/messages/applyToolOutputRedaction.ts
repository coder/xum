/**
 * Strip UI-only tool output before sending to providers.
 * Produces a cloned array safe for sending to providers without touching persisted history/UI.
 */
import type { MuxMessage, MuxToolPart } from "@/common/types/message";
import {
  sanitizeString,
  sanitizeUnknownForProviderOutput,
} from "@/common/utils/providerOutputSanitization";
import { attachModelOnlyToolNotifications } from "@/common/utils/tools/internalToolResultFields";
import { stripToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import { stripWorkflowRunRecordForModel } from "@/common/utils/workflowRunMessages";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The image tools #3419 removed (3ea1af51e). Their rows keep the bounded thumbnails and the
 * resolved source path the transcript showed, and their toModelOutput sent each result without
 * them (stripImageToolOutputForModel), so the rebuild sends it the same way. Every other tool's
 * result went out whole and replays whole, also where it is shaped like theirs: stripping such a
 * result changed bytes the provider had cached (requestPrefixParity.tear.test.ts).
 */
const LEGACY_IMAGE_TOOLS: ReadonlySet<string> = new Set(["image_generate", "image_edit"]);

/** `value` without `key`; a value that is no record (a corrupt row) stays as it is. */
function withoutKey(value: unknown, key: string): unknown {
  if (!isRecord(value)) return value;
  const { [key]: _omitted, ...rest } = value;
  return rest;
}

/**
 * A removed image tool's result as its turn sent it. Their results are flat records, and only a
 * success holds `images`. image_generate has no `source`: the key it gets here is undefined, which
 * the request's JSON drops (the AI SDK's toJSONValue goes through JSON.stringify).
 */
function legacyImageToolOutputForModel(toolName: string, output: unknown): unknown {
  if (!LEGACY_IMAGE_TOOLS.has(toolName) || !isRecord(output) || !Array.isArray(output.images)) {
    return output;
  }
  return {
    ...output,
    images: output.images.map((image) => withoutKey(image, "thumbnail")),
    source: withoutKey(output.source, "resolvedPath"),
  };
}

function stripWorkflowRunAttachment(part: MuxToolPart): MuxToolPart {
  if (part.workflowRun == null) {
    return part;
  }

  if (part.state === "input-available") {
    const { workflowRun: _workflowRun, ...stripped } = part;
    return stripped;
  }
  if (part.state === "output-available") {
    const { workflowRun: _workflowRun, ...stripped } = part;
    return stripped;
  }

  const { workflowRun: _workflowRun, ...stripped } = part;
  return stripped;
}

function withModelOnlyNotes(output: unknown, notes: string[] | undefined): unknown {
  return notes === undefined ? output : attachModelOnlyToolNotifications(output, notes);
}

/**
 * The tool parts as projections of what a provider receives keep them (compaction sizing, memory
 * harvesting): redactToolOutputsForModel, then the fields convertToModelMessages never reads,
 * which a request therefore skips: no workflow run attachment (UI only), and each nested call's
 * output as the model would see it.
 */
export function applyToolOutputRedaction(messages: MuxMessage[]): MuxMessage[] {
  return redactToolOutputsForModel(messages).map((msg) =>
    msg.role === "assistant"
      ? {
          ...msg,
          parts: msg.parts.map((part) =>
            part.type === "dynamic-tool"
              ? redactNestedCalls(stripWorkflowRunAttachment(part))
              : part
          ),
        }
      : msg
  );
}

function redactNestedCalls(part: MuxToolPart): MuxToolPart {
  if (part.state !== "output-available" || part.nestedCalls == null) return part;
  const nestedCalls = part.nestedCalls.map((nestedCall) => {
    if (nestedCall.state !== "output-available") {
      return nestedCall;
    }
    const nestedOutputWithoutUiOnly = stripWorkflowRunRecordForModel(
      nestedCall.toolName,
      stripToolOutputUiOnly(nestedCall.output)
    );
    return {
      ...nestedCall,
      output: sanitizeUnknownForProviderOutput(
        legacyImageToolOutputForModel(nestedCall.toolName, nestedOutputWithoutUiOnly)
      ),
    };
  });
  return { ...part, nestedCalls };
}

/** A call whose result the turn sent: the only part that holds an output. */
type AnsweredToolPart = Extract<MuxToolPart, { state: "output-available" }>;

/**
 * Each tool output as the turn sent it to the model. A request needs no workflow run strip:
 * convertToModelMessages never reads a tool part's `workflowRun`. Every row is copied: only
 * assistant rows hold tool parts, so the others keep their parts.
 */
export function redactToolOutputsForModel(messages: MuxMessage[]): MuxMessage[] {
  return messages.map((msg) => {
    const newParts = msg.parts.map((anyPart) => {
      // Only a dynamic-tool part has a `state` of output-available (a text, reasoning or file
      // part has none), so this one test finds every answered call.
      if ((anyPart as { state?: unknown }).state !== "output-available") return anyPart;
      const part = anyPart as AnsweredToolPart;

      // The in-turn result carried these notes at its end, so the rebuild sends the same bytes.
      const { modelOnlyNotifications, ...partWithoutNotes } = part;
      const outputWithoutUiOnly = stripWorkflowRunRecordForModel(
        part.toolName,
        stripToolOutputUiOnly(withModelOnlyNotes(part.output, modelOnlyNotifications))
      );
      const strippedOutput = legacyImageToolOutputForModel(part.toolName, outputWithoutUiOnly);
      // An MCP output stays raw here: the replay converts it with mcpToModelOutput first and
      // sanitizes after, in the in-turn order (prepareMcpReplay).
      const sanitizedOutput =
        part.mcpServer != null ? strippedOutput : sanitizeUnknownForProviderOutput(strippedOutput);
      return {
        ...partWithoutNotes,
        output: sanitizedOutput,
        // A thrown tool's error text is the result the model saw (see prepareMcpReplay): the
        // same sanitizer as the in-turn error-text value, before the envelope neutralizer.
        ...(part.errorText != null ? { errorText: sanitizeString(part.errorText) } : {}),
      };
    });

    return {
      ...msg,
      parts: newParts,
    } satisfies MuxMessage;
  });
}
