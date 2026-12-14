import { describe, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import * as fs from "fs/promises";
import * as path from "path";
import type { BlobRef } from "@/common/types/durableEvent";
import { REFINEMENT_INVERSE_BLOB_QUOTA_BYTES } from "@/common/types/refinement";
import { log } from "@/node/services/log";
import { DisposableTempDir } from "@/node/services/tempDir";
import { DurableEventJournal } from "./durableEventJournal";
import { reclaimRetiredKindBlobs } from "./blobReclamation";
import { reclaimExcessRefinementInverseBlobs } from "@/node/services/refinement/refinementJournal";

let oldRowSeq = 1_000;

/**
 * Append a row the way an older build did (one JSON line written to the journal file), with its
 * blob put in the store. Builds with the code_execution sandbox wrote result-handle and
 * sandbox-vars-snapshot rows; no current build does.
 */
async function appendOldRow(
  journal: DurableEventJournal,
  dir: string,
  content: string,
  row: (ref: BlobRef) => { kind: string; data: Record<string, unknown> }
): Promise<BlobRef> {
  const { ref } = await journal.blobs.put(content);
  const line = {
    v: 1,
    seq: oldRowSeq++,
    id: crypto.randomUUID(),
    ts: Date.now(),
    workspaceId: "ws-old",
    ...row(ref),
  };
  await fs.appendFile(path.join(dir, "durable-events.jsonl"), `${JSON.stringify(line)}\n`, "utf-8");
  return ref;
}

const handleRow = (ref: BlobRef) => ({
  kind: "result-handle",
  data: { handle: "vars.__h1", preview: "p", blobHash: ref, size: 10 },
});
const snapshotRow = (ref: BlobRef) => ({
  kind: "sandbox-vars-snapshot",
  data: { scopeKey: "ws-old", blobHash: ref, size: 10 },
});
const resetTombstoneRow = (ref: BlobRef) => ({
  kind: "sandbox-vars-snapshot",
  data: { scopeKey: "ws-old", blobHash: ref, size: 2, reset: true },
});

/** Publish `content` as a blob-backed refinement restore-files inverse row. */
async function publishInverseRow(journal: DurableEventJournal, content: string): Promise<BlobRef> {
  return await journal.withBlobLock(async () => {
    const { ref } = await journal.blobs.put(content);
    await journal.append({
      workspaceId: "ws-old",
      kind: "refinement",
      data: {
        kind: "memory",
        action: { op: "str_replace", path: "/memories/global/notes.md" },
        inverse: { op: "restore-files", files: [{ path: "/m/notes.md", blobRef: ref }] },
        evidence: { workspaceId: "ws-old", toolName: "test" },
      },
    });
    return ref;
  });
}

/** A refinement row another process (the debug rollback CLI) appended for `ref`. */
const foreignInverseRow = (ref: BlobRef) => ({
  kind: "refinement",
  data: {
    kind: "memory",
    action: { op: "str_replace", path: "/memories/global/notes.md" },
    inverse: { op: "restore-files", files: [{ path: "/m/notes.md", blobRef: ref }] },
    evidence: { workspaceId: "ws-old", toolName: "cli-rollback" },
  },
});

describe("retired sandbox kinds in an old journal", () => {
  test("result-handle and vars-snapshot rows read without a warning", async () => {
    using tmp = new DisposableTempDir("blob-reclamation-test");
    const writer = new DurableEventJournal(tmp.path);
    await appendOldRow(writer, tmp.path, "handle-bytes", handleRow);
    await appendOldRow(writer, tmp.path, "vars-bytes", snapshotRow);
    await appendOldRow(writer, tmp.path, "{}", resetTombstoneRow);

    const warn = spyOn(log, "warn");
    try {
      const events = await new DurableEventJournal(tmp.path).read();
      expect(events.map((event) => event.kind)).toEqual([
        "result-handle",
        "sandbox-vars-snapshot",
        "sandbox-vars-snapshot",
      ]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("the sweep deletes their blobs and keeps blobs a live kind still retains", async () => {
    using tmp = new DisposableTempDir("blob-reclamation-test");
    const journal = new DurableEventJournal(tmp.path);
    const handle = await appendOldRow(journal, tmp.path, "handle-bytes", handleRow);
    const snapshot = await appendOldRow(journal, tmp.path, "vars-bytes", snapshotRow);
    // Same bytes as a turn envelope's prompt: replay purity keeps it for the session.
    const { ref: prompt } = await journal.publishWithBlob("prompt-bytes", (blobHash) => ({
      workspaceId: "ws-old",
      kind: "turn-envelope",
      data: {
        systemPromptHash: blobHash,
        toolsetManifest: [{ name: "bash", schemaHash: "abc" }],
        modelString: "anthropic:claude-test",
        providerOptionsHash: "opts",
        thinkingLevel: "medium",
      },
    }));
    expect(await appendOldRow(journal, tmp.path, "prompt-bytes", snapshotRow)).toBe(prompt);
    // Same bytes as a refinement inverse the refinement quota still retains.
    const shared = await publishInverseRow(journal, "inverse-bytes");
    expect(await appendOldRow(journal, tmp.path, "inverse-bytes", handleRow)).toBe(shared);
    await reclaimExcessRefinementInverseBlobs(journal, []);

    await reclaimRetiredKindBlobs(journal);
    expect(await journal.blobs.has(handle)).toBe(false);
    expect(await journal.blobs.has(snapshot)).toBe(false);
    expect(await journal.blobs.has(prompt)).toBe(true);
    expect(await journal.blobs.has(shared)).toBe(true);

    // Refinement quota pressure evicts the shared hash: the handle mention
    // no longer retains it, so the refinement pass deletes it.
    await reclaimExcessRefinementInverseBlobs(journal, [
      { ref: `sha256:${"a".repeat(64)}`, size: REFINEMENT_INVERSE_BLOB_QUOTA_BYTES },
    ]);
    expect(await journal.blobs.has(shared)).toBe(false);

    // A second sweep over the same rows is a no-op.
    await reclaimRetiredKindBlobs(journal);
    expect(await journal.blobs.has(prompt)).toBe(true);
  });

  test("a refinement quota that has not run this process retains a shared hash", async () => {
    using tmp = new DisposableTempDir("blob-reclamation-test");
    const journal = new DurableEventJournal(tmp.path);
    const shared = await publishInverseRow(journal, "conservative");
    await appendOldRow(journal, tmp.path, "conservative", handleRow);

    await reclaimRetiredKindBlobs(journal);
    expect(await journal.blobs.has(shared)).toBe(true);
  });

  test("a foreign refinement append re-arms retention before the sweep decides", async () => {
    using tmp = new DisposableTempDir("blob-reclamation-test");
    const journal = new DurableEventJournal(tmp.path);
    const shared = await appendOldRow(journal, tmp.path, "foreign-shared", handleRow);
    // The refinement quota has run since: its retained set is current and
    // holds nothing, so on its own it would release the hash.
    await reclaimExcessRefinementInverseBlobs(journal, []);

    // The debug rollback CLI, in another process, journals a refinement row
    // retaining the same hash. This process's retained set knows nothing about it.
    await appendOldRow(journal, tmp.path, "foreign-shared", foreignInverseRow);

    await reclaimRetiredKindBlobs(journal);
    expect(await journal.blobs.has(shared)).toBe(true);

    // Once the refinement quota re-derives its set from the journal, the
    // rollback payload stays retained.
    await reclaimExcessRefinementInverseBlobs(journal, []);
    await reclaimRetiredKindBlobs(journal);
    expect(await journal.blobs.has(shared)).toBe(true);
  });
});
