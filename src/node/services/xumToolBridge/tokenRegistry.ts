import { createHash, randomBytes } from "node:crypto";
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
  /** The bash tool call that minted the token; with messageId it keys the call's side-log rows. */
  readonly toolCallId: string;
  /** The assistant message holding that bash call. */
  readonly messageId: string;
  readonly agentId: string;
  /**
   * The tools the workspace's latest turn attempt sent the model; the tools block never changes
   * within a chat, so they are the set this call's turn got. Read at request time. Throws
   * AnotherAgentsTools once a turn of another agent published its tools: a process the old turn
   * left running must not gain the new agent's tools.
   */
  readonly turnTools: () => Readonly<Record<string, Tool>>;
  /** Aborts when the token is revoked, so an open bridge request stops with it. */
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
  private taken = false;
  /** What the result's media hold so far, against its budget. */
  private mediaParts = 0;
  private mediaBytes = 0;

  /** True once bash gave the model its result. */
  get closed(): boolean {
    return this.taken;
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
    if (this.taken) return undefined;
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

  /** The calls that ended so far, in the order they ended; closes the take. */
  take(): BashResultCall[] {
    this.taken = true;
    const ended = this.ended;
    this.ended = [];
    return ended;
  }
}

/**
 * A workspace's bridge from one revocation to the next. Its turns mint into it and publish their
 * tools to it, so the workspace keeps one tool map alive however many tokens its bash calls hold.
 */
export interface BridgeGeneration {
  /** The latest attempt's tools and its agent; undefined until a turn publishes. */
  published: { agentId: string; tools: Readonly<Record<string, Tool>> } | undefined;
}

export class AnotherAgentsTools extends Error {
  constructor(tokenAgentId: string, currentAgentId: string) {
    super(
      `this bash call ran under the ${tokenAgentId} agent, and the workspace now runs ${currentAgentId}: ` +
        `its tools are served only to bash calls of a ${currentAgentId} turn`
    );
  }
}

function toolsFor(generation: BridgeGeneration, agentId: string): Readonly<Record<string, Tool>> {
  const published = generation.published;
  if (published === undefined) return {};
  if (published.agentId !== agentId) throw new AnotherAgentsTools(agentId, published.agentId);
  return published.tools;
}

interface Entry {
  readonly call: BridgeCall;
  readonly revoke: AbortController;
  /** Background processes this call became or started (banner Terminate revokes by them). */
  readonly processIds: Set<string>;
}

const TOKEN_PREFIX = "xumtool_";

function digestOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * In-memory bridge tokens, one per bash call (the contract is in xumToolBridgeService.ts).
 * Entries are keyed by the token's digest, so a lookup never compares secrets character by
 * character.
 */
export class BridgeTokenRegistry {
  private readonly byDigest = new Map<string, Entry>();
  private readonly digestsByWorkspace = new Map<string, Set<string>>();
  /** Revocation ends a generation: a turn that holds an ended one mints nothing. */
  private readonly generations = new Map<string, BridgeGeneration>();

  generationOf(workspaceId: string): BridgeGeneration {
    let generation = this.generations.get(workspaceId);
    if (generation === undefined) {
      generation = { published: undefined };
      this.generations.set(workspaceId, generation);
    }
    return generation;
  }

  /** A new token, unless the workspace's tokens were revoked since `generation` was read. */
  mint(
    input: BridgeCallInput,
    generation: BridgeGeneration
  ): { token: string; call: BridgeCall } | undefined {
    if (this.generations.get(input.workspaceId) !== generation) return undefined;
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const digest = digestOf(token);
    const revoke = new AbortController();
    const processIds = new Set<string>();
    const call: BridgeCall = {
      ...input,
      turnTools: () => toolsFor(generation, input.agentId),
      revoked: revoke.signal,
      processIds,
      resultTake: new BashCallResultTake(),
    };
    this.byDigest.set(digest, { call, revoke, processIds });
    let digests = this.digestsByWorkspace.get(input.workspaceId);
    if (digests === undefined) {
      digests = new Set();
      this.digestsByWorkspace.set(input.workspaceId, digests);
    }
    digests.add(digest);
    return { token, call };
  }

  /** The call a live token belongs to, if it was minted for this workspace. */
  resolve(token: string | undefined, workspaceId: string): BridgeCall | undefined {
    if (token === undefined) return undefined;
    const call = this.byDigest.get(digestOf(token))?.call;
    return call?.workspaceId === workspaceId ? call : undefined;
  }

  /** Records that the call's command now runs as background process `processId`. */
  bindProcess(token: string, processId: string): void {
    this.byDigest.get(digestOf(token))?.processIds.add(processId);
  }

  /** User Stop and workspace stop: every token of the workspace, and every later mint of a turn
   * that started before it. */
  revokeWorkspace(workspaceId: string): void {
    this.generations.delete(workspaceId);
    for (const digest of [...(this.digestsByWorkspace.get(workspaceId) ?? [])]) {
      this.revokeDigest(digest);
    }
  }

  /** Banner Terminate: the token of the bash call that runs as this background process. */
  revokeProcess(workspaceId: string, processId: string): void {
    for (const digest of [...(this.digestsByWorkspace.get(workspaceId) ?? [])]) {
      if (this.byDigest.get(digest)?.processIds.has(processId) === true) this.revokeDigest(digest);
    }
  }

  /** Shutdown: every token of the process. */
  revokeAll(): void {
    this.generations.clear();
    for (const digest of [...this.byDigest.keys()]) this.revokeDigest(digest);
  }

  private revokeDigest(digest: string): void {
    const entry = this.byDigest.get(digest);
    if (entry === undefined) return;
    this.byDigest.delete(digest);
    const digests = this.digestsByWorkspace.get(entry.call.workspaceId);
    digests?.delete(digest);
    if (digests?.size === 0) this.digestsByWorkspace.delete(entry.call.workspaceId);
    entry.revoke.abort();
  }
}
