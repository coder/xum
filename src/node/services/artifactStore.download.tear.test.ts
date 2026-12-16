// Property test (tear pbt under bun test) for the Artifacts panel's Download: a read made by
// buildArtifactReadResult (through toArtifactReadOutcome), sent over the wire, offered by
// downloadableArtifact and saved through artifactToBlob. It lives under node/ because node/ may
// import the panel's browser code, and browser/ may not import the read.
// Authority: decisions by Thomas Kosiewski, 2026-12-06 (a download saves exactly the file's bytes;
// a file whose bytes reach the panel exactly is downloadable, text whose bytes are not valid UTF-8
// is not) and 2026-12-07 (binary and too_large reads are never offered; the download type law);
// artifactDownload.ts downloadableArtifact ("downloading would re-encode that string and save
// different bytes than the file on disk, so such files are not downloadable here") and mimeTypeFor
// ("the browser must never sniff them into HTML"); artifactKind.ts IMAGE_EXTENSION_TO_MIME.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  artifactToBlob,
  downloadableArtifact,
} from "@/browser/features/RightSidebar/ArtifactsTab/artifactDownload";
import { ArtifactReadOutcomeSchema } from "@/common/orpc/schemas/artifacts";
import type { ArtifactKind } from "@/common/utils/artifactKind";
import { toArtifactReadOutcome } from "./artifactStore";

const SEED = 1;
const TEXT_TYPE = "text/plain;charset=utf-8";

interface ArtifactFile {
  path: string;
  /** The `artifact` tool's kind override, else null. */
  override: ArtifactKind | null;
  /** The override, else the kind the extension gives. */
  kind: ArtifactKind;
  /** The Blob type a download owes. */
  type: string;
}
const text = (path: string, kind: ArtifactKind, override: ArtifactKind | null = null) => ({
  path,
  override,
  kind,
  type: TEXT_TYPE,
});
const FILES: readonly ArtifactFile[] = [
  text("notes.txt", "text"),
  text("Makefile", "text"),
  text("review-system.html", "html"),
  text("README.md", "markdown"),
  text("events.jsonl", "json"),
  text("plan.canvas.json", "canvas"),
  text("table.tsv", "csv"),
  text("logo.svg", "svg"),
  text("fix.patch", "diff"),
  text("flow.mmd", "mermaid"),
  { path: "shots/photo.png", override: null, kind: "image", type: "image/png" },
  { path: "Screen.JPG", override: null, kind: "image", type: "image/jpeg" },
  { path: "cat.jpeg", override: null, kind: "image", type: "image/jpeg" },
  { path: "spinner.gif", override: null, kind: "image", type: "image/gif" },
  { path: "hero.webp", override: null, kind: "image", type: "image/webp" },
  { path: "paper.pdf", override: null, kind: "pdf", type: "application/pdf" },
  { path: "Report.PDF", override: null, kind: "pdf", type: "application/pdf" },
  // A kind override wins over the extension; an image extension that names no MIME type saves
  // as application/octet-stream.
  { path: "frame.bin", override: "image", kind: "image", type: "application/octet-stream" },
  { path: "scan.dat", override: "pdf", kind: "pdf", type: "application/pdf" },
  text("page.txt", "html", "html"),
  text("photo.png", "text", "text"),
];
const fileAt = (path: string): number => FILES.findIndex((file) => file.path === path);
// "utf8 for text kinds, base64 for images" (schemas/artifacts.ts); a PDF travels as base64 too.
const travelsAsBase64 = (file: ArtifactFile) => file.kind === "image" || file.kind === "pdf";

// Stretches of a file: text of any code point, a literal U+FFFD, a BOM, NUL, each ill-formed
// UTF-8 sequence Unicode's Table 3-7 rejects, and raw bytes.
const PIECES: Readonly<Record<string, readonly number[]>> = {
  "U+FFFD": [0xef, 0xbf, 0xbd],
  BOM: [0xef, 0xbb, 0xbf],
  NUL: [0x00],
  "lone continuation": [0x80],
  overlong: [0xc0, 0xaf],
  "overlong in three bytes": [0xe0, 0x80, 0xaf],
  "encoded surrogate": [0xed, 0xa0, 0x80],
  truncated: [0xe2, 0x82],
  "above U+10FFFF": [0xf4, 0x90, 0x80, 0x80],
  "Windows-1252 é": [0xe9],
  CRLF: [0x0d, 0x0a],
  "decomposed é": [0x65, 0xcc, 0x81],
};
const encode = (value: string): number[] => [...new TextEncoder().encode(value)];
const pieceGen = gen.frequency<readonly number[]>([
  [4, gen.string({ maxLength: 8 }).map(encode)],
  [3, gen.constantFrom(...Object.values(PIECES))],
  [1, gen.array(gen.int(0, 0xff), { maxLength: 6 })],
]);
const bytesGen = gen.array(pieceGen, { maxLength: 5 }).map((pieces) => pieces.flat());

/** Well-formed UTF-8: the WHATWG decoder's error-free input (RFC 3629). */
function isWellFormedUtf8(bytes: readonly number[]): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
    return true;
  } catch {
    return false;
  }
}

/**
 * The read as the panel holds it: the reader hands over the bytes of a file that fits the cap,
 * `too_large` for one its stat saw past the cap, and for one that grew while read the
 * maxBytes + 1 bytes buildArtifactReadResult takes as its overflow probe; the outcome crosses
 * the wire as JSON and the client parses the route's schema.
 */
function readOf(file: ArtifactFile, bytes: readonly number[], maxBytes: number, grew: boolean) {
  const modifiedMs = 1_700_000_000_000;
  const reader =
    bytes.length <= maxBytes || grew
      ? { status: "ok" as const, bytes: Buffer.from(bytes.slice(0, maxBytes + 1)), modifiedMs }
      : { status: "too_large" as const, size: bytes.length, modifiedMs };
  const outcome = ArtifactReadOutcomeSchema.parse(
    JSON.parse(
      JSON.stringify(toArtifactReadOutcome(file.path, reader, maxBytes, file.override ?? undefined))
    )
  );
  if (!outcome.success) throw new Error(`the read failed: ${outcome.error}`);
  return outcome.data;
}

propTest(
  "Download is offered for every faithful read, saves the file's bytes and owes its type",
  { seed: SEED },
  property(
    gen.int(0, FILES.length - 1),
    bytesGen,
    gen.int(-2, 2),
    gen.bool(),
    async (fileIndex, bytes, capSlack, grew, cx) => {
      const file = FILES[fileIndex];
      // The cap is a positive integer (readArtifactBytesFromDir asserts it).
      const maxBytes = Math.max(1, bytes.length + capSlack);
      const fits = bytes.length <= maxBytes;
      const faithful = travelsAsBase64(file) || (!bytes.includes(0) && isWellFormedUtf8(bytes));
      cx.collect(!fits ? "past the cap" : faithful ? "faithful" : "not faithful");
      const offered = downloadableArtifact(readOf(file, bytes, maxBytes, grew));
      // "faithful files are offered": a read past the cap holds no content; base64 holds any
      // bytes; text gives the file back exactly when its bytes are well-formed UTF-8, and NUL
      // makes the read binary.
      expect(offered !== null, "offered-iff-fits-and-faithful").toBe(fits && faithful);
      if (offered === null) return;
      const blob = artifactToBlob(offered);
      expect(blob.type, "download-type").toBe(file.type);
      expect(Buffer.from(await blob.arrayBuffer()).toString("hex"), "exact-bytes").toBe(
        Buffer.from(bytes).toString("hex")
      );
    }
  )
    // A minified entity decoder in a bundled HTML page holds literal U+FFFD: valid UTF-8.
    .example([
      fileAt("review-system.html"),
      [...encode('<script>c="'), ...PIECES["U+FFFD"], ...encode('";d=e||"'), ...PIECES["U+FFFD"]],
      1,
      false,
    ])
    .example([fileAt("table.tsv"), [...PIECES.BOM, ...encode("id,name\n")], 1, false])
    .example([fileAt("notes.txt"), [...encode("id\r\n1,caf"), ...PIECES["decomposed é"]], 2, false])
    .example([fileAt("README.md"), [...encode("caf"), ...PIECES["encoded surrogate"]], 1, false])
    .example([fileAt("logo.svg"), [...encode("caf"), ...PIECES["Windows-1252 é"]], 1, false])
    .example([fileAt("fix.patch"), [...encode("a"), ...PIECES.NUL, ...encode("b")], 1, false])
    // The PNG signature, NUL in its header; a PDF header with its binary marker comment.
    .example([
      fileAt("Screen.JPG"),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x0d, 0x49],
      1,
      false,
    ])
    .example([
      fileAt("Report.PDF"),
      [...encode("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x00],
      1,
      false,
    ])
    .example([fileAt("frame.bin"), [0xff, 0xd8, 0xff, 0xe0], 1, false])
    .example([fileAt("scan.dat"), [...encode("%PDF-1.4")], 0, false])
    .example([fileAt("page.txt"), encode("<p>ok</p>"), 1, false])
    .example([fileAt("photo.png"), encode("not an image"), 1, false])
    .example([fileAt("cat.jpeg"), [], 1, false])
    // At the cap, past it, and grown past it while read.
    .example([fileAt("events.jsonl"), encode("ok\n"), 0, false])
    .example([fileAt("hero.webp"), encode("too big\n"), -1, false])
    .example([fileAt("flow.mmd"), encode("grown\n"), -2, true])
    .example([fileAt("paper.pdf"), encode("grown\n"), -1, true])
);
