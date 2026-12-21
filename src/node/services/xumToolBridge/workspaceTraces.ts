import { randomUUID } from "node:crypto";
import type { Tool } from "ai";
import {
  MAX_BASH_RESULT_MEDIA_BYTES,
  MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST,
} from "@/common/constants/imageAttachments";
import type { BridgeCallRecord, EndedBridgeCallRecord } from "@/common/types/stream";
import { isSupportedAttachmentMediaType } from "@/common/utils/attachments/supportedAttachmentMediaTypes";
import type { AISDKMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
import type { BashResultCall } from "@/node/services/tools/bashResultCalls";

/** A bash call's view of the bridge: everything a bridge request may act on. */
export interface BridgeCall {
  readonly workspaceId: string;
  /** The provider's bash call ID; with messageId it keys the call's side-log rows. */
  readonly toolCallId: string;
  /** The assistant message holding that bash call. */
  readonly messageId: string;
  readonly agentId: string;
  /** Only this attempt's published tools, never a later attempt's (even of the same agent). */
  readonly turnTools: () => Readonly<Record<string, Tool>>;
  /** Aborts when the workspace or process stops, so an open bridge request stops with it. */
  readonly revoked: AbortSignal;
  /** Background processes this call became or started, read at request time. */
  readonly processIds: ReadonlySet<string>;
  /** Shows a bridged call in the UI (XumToolBridgeTurn.emitBridgeCall). */
  readonly emitLive: (record: BridgeCallRecord) => void;
  /** The bridged calls the bash call's tool result takes (BashCallResultTake). */
  readonly resultTake: BashCallResultTake;
}

export type BridgeCallInput = Omit<
  BridgeCall,
  "turnTools" | "revoked" | "processIds" | "resultTake"
>;

/**
 * The bridged calls a bash call's tool result takes. Bash takes them once, when it gives the model
 * its result: at the foreground end or the move to the background. Calls that end later are only
 * in the side log.
 */
export class BashCallResultTake {
  private ended: BashResultCall[] = [];
  private sealed = false;
  /** What the result's media hold so far, against its budget. */
  private mediaParts = 0;
  private mediaBytes = 0;

  /** True once bash moved to the background or gave the model its result. */
  get closed(): boolean {
    return this.sealed;
  }

  /**
   * Adds an ended call with the media it offers the result. The result takes each part a request
   * sends as an attachment (it sends any other type as an omission note) while the part fits its
   * budget: a request carries at most MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST parts, and
   * MAX_BASH_RESULT_MEDIA_BYTES bounds the history row. Returns whether it took each offered part;
   * undefined when bash already took its result's calls.
   */
  add(
    record: EndedBridgeCallRecord,
    media: readonly AISDKMediaPart[]
  ): readonly boolean[] | undefined {
    if (this.sealed) return undefined;
    const takes = media.map((part) => this.takes(part));
    this.ended.push({ record, media: media.filter((_, index) => takes[index]) });
    return takes;
  }

  private takes(part: AISDKMediaPart): boolean {
    if (!isSupportedAttachmentMediaType(part.mediaType)) return false;
    if (this.mediaParts >= MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST) return false;
    if (this.mediaBytes + part.data.length > MAX_BASH_RESULT_MEDIA_BYTES) return false;
    this.mediaParts += 1;
    this.mediaBytes += part.data.length;
    return true;
  }

  // Background spawn can run the CLI before the process manager returns its ID. On migration
  // keep finished calls for the outgoing foreground result, but accept no more.
  seal(): void {
    this.sealed = true;
  }

  /** The calls that ended so far, in the order they ended; closes the take. */
  take(): BashResultCall[] {
    this.sealed = true;
    const ended = this.ended;
    this.ended = [];
    return ended;
  }
}

interface Entry {
  readonly attempt: number;
  pending: number;
  readonly call: BridgeCall;
  readonly revoke: AbortController;
  readonly foreground: AbortController;
  readonly processIds: Set<string>;
}

/** Stop retires the entire set, including calls still awaiting the shim or workspace binding. */
export class WorkspaceTraces {
  private readonly entries = new Map<string, Entry>();
  private attempts = 0;
  private published?: { attempt: number; tools: Readonly<Record<string, Tool>> };
  private retired = false;

  newAttempt(): number {
    return ++this.attempts;
  }

  publish(attempt: number, tools: Readonly<Record<string, Tool>>): void {
    // A slow assembly hook can finish after a retry has already published its tools.
    if (this.retired || (this.published && attempt < this.published.attempt)) return;
    this.published = { attempt, tools };
    for (const [id, entry] of this.entries) {
      if (entry.attempt === attempt) continue;
      entry.foreground.abort();
      if (!entry.pending) this.entries.delete(id);
    }
  }

  accepts(attempt: number): boolean {
    return !this.retired && (!this.published || this.published.attempt === attempt);
  }

  open(input: BridgeCallInput, attempt: number, startsInBackground: boolean) {
    if (!this.accepts(attempt)) return;
    // A provider can reuse a call ID across messages and retries. Each invocation has its
    // own result take, even when its workspace, message and provider ID are identical.
    const traceId = randomUUID();
    const revoke = new AbortController();
    const processIds = new Set<string>();
    const call: BridgeCall = {
      ...input,
      turnTools: () => (this.published?.attempt === attempt ? this.published.tools : {}),
      revoked: revoke.signal,
      processIds,
      resultTake: new BashCallResultTake(),
    };
    const foreground = new AbortController();
    const background = () => {
      foreground.abort();
      call.resultTake.seal();
    };
    if (startsInBackground) background();
    this.entries.set(traceId, { attempt, call, revoke, foreground, processIds, pending: 0 });
    return {
      traceId,
      bindProcess: (processId: string) => {
        background();
        processIds.add(processId);
      },
      takeResultCalls: () => {
        foreground.abort();
        return call.resultTake.take();
      },
    };
  }

  foregroundLifetime(traceId: string): AbortSignal | undefined {
    const entry = this.entries.get(traceId);
    if (entry && !entry.foreground.signal.aborted) return entry.foreground.signal;
  }

  /** Keep a superseded operation reachable by Stop and Terminate only until it settles. */
  acquire(traceId: string) {
    const entry = this.entries.get(traceId);
    if (!entry || !this.accepts(entry.attempt)) return;
    entry.pending++;
    return {
      call: entry.call,
      [Symbol.dispose]: () => {
        entry.pending--;
        if (!entry.pending && !this.accepts(entry.attempt)) this.entries.delete(traceId);
      },
    };
  }

  revokeProcess(processId: string): void {
    for (const [id, entry] of this.entries) {
      if (!entry.processIds.has(processId)) continue;
      this.entries.delete(id);
      entry.revoke.abort();
    }
  }

  retire(): void {
    this.retired = true;
    this.published = undefined;
    for (const entry of this.entries.values()) {
      entry.foreground.abort();
      entry.revoke.abort();
    }
    this.entries.clear();
  }
}
