import { createHash, randomBytes } from "node:crypto";
import type { Tool } from "ai";

/** A bash call's view of the bridge: everything a bridge request may act on. */
export interface BridgeCall {
  readonly workspaceId: string;
  /** The bash tool call that minted the token; with messageId it keys the call's side-log rows. */
  readonly toolCallId: string;
  /** The assistant message holding that bash call. */
  readonly messageId: string;
  /**
   * The tools as built for the bash call's turn attempt, the set the model was sent. Read at
   * request time: the attempt fills it in after the bash tool was created.
   */
  readonly turnTools: () => Readonly<Record<string, Tool>>;
  /** Aborts when the token is revoked, so an open bridge request stops with it. */
  readonly revoked: AbortSignal;
}

export type BridgeCallInput = Omit<BridgeCall, "revoked">;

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
  /** Bumped by every workspace revocation; a turn that saw an older value mints nothing. */
  private readonly epochs = new Map<string, number>();

  epochOf(workspaceId: string): number {
    return this.epochs.get(workspaceId) ?? 0;
  }

  /** A new token, unless the workspace's tokens were revoked since `epoch` was read. */
  mint(input: BridgeCallInput, epoch: number): { token: string; call: BridgeCall } | undefined {
    if (this.epochOf(input.workspaceId) !== epoch) return undefined;
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const digest = digestOf(token);
    const revoke = new AbortController();
    const call: BridgeCall = { ...input, revoked: revoke.signal };
    this.byDigest.set(digest, { call, revoke, processIds: new Set() });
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
    this.epochs.set(workspaceId, this.epochOf(workspaceId) + 1);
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
