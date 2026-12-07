/**
 * This oracle owns the Artifacts panel's Download promise: a download saves exactly the file's
 * bytes, and every read that can give them offers it. It is checked on the Blob that
 * `artifactToBlob` makes from `downloadableArtifact(read)`, after the read crosses the wire. It
 * owns `buildArtifactReadResult` (artifactStore.ts), `downloadableArtifact` and `artifactToBlob`.
 *
 * ```ts
 * downloadableArtifact(buildArtifactReadResult(path, bytes, mtime, maxBytes))
 *   // → the read, when bytes fit the cap and the kind is an image or a PDF
 *   // → the read, when bytes fit the cap and are valid UTF-8 text without NUL, U+FFFD included
 *   // → null, when the text is not valid UTF-8, holds NUL, or the file passed the cap
 * await artifactToBlob(offered).arrayBuffer() // → bytes, exactly
 * artifactToBlob(offered).type // → "text/plain;charset=utf-8" for every text kind
 * ```
 *
 * A text read travels as a string: `bytes.toString("utf8")` puts U+FFFD where bytes are not
 * UTF-8, and `new Blob([content])` encodes the string again, so a lossy decode saves other bytes.
 * So why is `content.includes("\uFFFD")` the wrong test for a lossy read? A minified HTML entity
 * decoder holds U+FFFD as a literal character, the three bytes EF BF BD: the file is valid UTF-8,
 * its string encodes back to exactly its bytes, and that test withholds it anyway. Only the bytes
 * tell a replaced sequence from a literal U+FFFD.
 *
 * Three parts make the behavior. The transport: image and PDF kinds travel as base64, which holds
 * any bytes, and every other kind as decoded text. The faithful read: one whose content gives the
 * file's bytes back, which for text means its bytes are well-formed UTF-8. The cap: the reader
 * stops at maxBytes + 1 bytes, and a file past the cap reads as `too_large`, with no content.
 *
 * "Exact bytes": for every artifact file whose read the panel offers for download, the downloaded
 * bytes equal the file's bytes. "Faithful files are offered": for every read of a file that fits
 * the cap, Download is offered for image and PDF kinds, and for text kinds exactly when the bytes
 * are valid UTF-8 (RFC 3629; the WHATWG decoder's error-free input), whatever they decode to,
 * U+FFFD and a BOM included, unless a NUL byte makes the read `binary`; a file past the cap is
 * never offered. "Download type": an offered download is typed `text/plain;charset=utf-8` for
 * every text kind, so the browser never sniffs it into HTML, `application/pdf` for a PDF, and its
 * extension's image type for an image (`application/octet-stream` when the extension names none,
 * as under a kind override). When "exact bytes" breaks, the user saves a file that differs from
 * the one on disk and is not told; when "faithful files are offered" breaks, Download is greyed
 * out on a file the panel could save.
 *
 * The model reads only the plan: the file's bytes for "exact bytes", Unicode's table of
 * well-formed UTF-8 sequences (Table 3-7, written out here), the NUL byte and the cap for
 * "faithful files are offered", and a table of paths with each one's kind and download type. The
 * histories build a file from pieces (text of any code point, a literal U+FFFD, a BOM, NUL, each
 * ill-formed sequence the table rejects, and raw bytes) under every kind and kind override, with
 * a cap above, at or below the file's size. Constructed histories put into every campaign an HTML
 * page whose bundled entity decoder holds U+FFFD, a leading BOM, CRLF and a decomposed é (which
 * a string transform would change), each ill-formed sequence, NUL text, image and PDF bytes, an
 * empty file, and files at, over and grown past the cap. The driver hands `toArtifactReadOutcome`
 * what the reader returns: the bytes of a file that fits the cap, `too_large` for one the
 * reader's stat saw past it, and for one that grew while read the maxBytes + 1 bytes that
 * `buildArtifactReadResult` takes as its overflow probe. It sends the outcome through JSON and
 * `ArtifactReadOutcomeSchema` as the read route does, and records whether `downloadableArtifact`
 * offers the read, the bytes of the Blob that `artifactToBlob` makes, and its type. The type is
 * read without awaiting the bytes, so the work bound judges `artifactToBlob` there: a test that
 * awaits a Blob's bytes is not judged for work.
 *
 * Limits: text whose bytes are not valid UTF-8 is not downloadable, because its bytes never reach
 * the browser. The driver stops at the Blob, since the anchor click that saves it is the
 * browser's. Files hold a few dozen bytes; size matters only against the cap.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type GeneratedHistories,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  artifactToBlob,
  downloadableArtifact,
} from "@/browser/features/RightSidebar/ArtifactsTab/artifactDownload";
import { ArtifactReadOutcomeSchema } from "@/common/orpc/schemas/artifacts";
import type { ArtifactKind } from "@/common/utils/artifactKind";
import { toArtifactReadOutcome } from "@/node/services/artifactStore";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
// The same maintainer widened "exact bytes" past the cap, made "faithful files are offered" cover
// binary and too_large reads, and adopted "download type".
const WIDENING_DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
// The panel's rule for lossy text, in artifactDownload.ts downloadableArtifact.
const EXACT_BYTES_RULE =
  'artifactDownload.ts downloadableArtifact: "downloading would re-encode that string and save different bytes than the file on disk, so such files are not downloadable here".';

// ---------------------------------------------------------------------------------------------
// Files: a path, the kind it reads as, and the type its download owes.
// ---------------------------------------------------------------------------------------------

interface ArtifactFile {
  path: string;
  /** The `artifact` tool's kind override (ArtifactReadOptions.kind), else null. */
  override: ArtifactKind | null;
  /** The override, else the kind artifactKind.ts has "derived from the file extension only". */
  kind: ArtifactKind;
  /** The Blob type a download owes ("download type"). */
  type: string;
}

const TEXT_TYPE = "text/plain;charset=utf-8";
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
  // artifactKind.ts IMAGE_EXTENSION_TO_MIME, read from the extension in any case.
  { path: "shots/photo.png", override: null, kind: "image", type: "image/png" },
  { path: "Screen.JPG", override: null, kind: "image", type: "image/jpeg" },
  { path: "cat.jpeg", override: null, kind: "image", type: "image/jpeg" },
  { path: "spinner.gif", override: null, kind: "image", type: "image/gif" },
  { path: "hero.webp", override: null, kind: "image", type: "image/webp" },
  { path: "paper.pdf", override: null, kind: "pdf", type: "application/pdf" },
  { path: "Report.PDF", override: null, kind: "pdf", type: "application/pdf" },
  // Kind overrides: the read takes the override's kind whatever the extension says.
  { path: "frame.bin", override: "image", kind: "image", type: "application/octet-stream" },
  { path: "scan.dat", override: "pdf", kind: "pdf", type: "application/pdf" },
  text("page.txt", "html", "html"),
  text("photo.png", "text", "text"),
];
const fileOf = (path: string): number => FILES.findIndex((file) => file.path === path);
const filesWhere = (keep: (file: ArtifactFile) => boolean): number[] =>
  FILES.flatMap((file, index) => (keep(file) ? [index] : []));

// The kinds whose bytes travel base64-encoded: artifactKind.ts isBinaryArtifactKind, "Kinds whose
// bytes travel base64-encoded (binary formats)"; schemas/artifacts.ts: "utf8 for text kinds,
// base64 for images".
const BASE64_KINDS: ReadonlySet<ArtifactKind> = new Set(["image", "pdf"]);
const TEXT_FILES = filesWhere((file) => !BASE64_KINDS.has(file.kind));
const IMAGE_FILES = filesWhere((file) => file.kind === "image");
const PDF_FILES = filesWhere((file) => file.kind === "pdf");

// ---------------------------------------------------------------------------------------------
// Well-formed UTF-8: Unicode Table 3-7, which RFC 3629 section 4 states as ABNF and the WHATWG
// UTF-8 decoder accepts without error. Each row is a lead byte range and its sequence's length;
// every byte after the lead is 80..BF, and a row whose second byte has a narrower range names
// the fault a byte outside it makes.
// ---------------------------------------------------------------------------------------------

type Utf8Fault =
  | "a lone continuation byte"
  | "an overlong encoding"
  | "an encoded surrogate"
  | "a truncated sequence"
  | "a code point above U+10FFFF";

interface Utf8Row {
  first: number;
  last: number;
  length: number;
  second?: { min: number; max: number; outside: Utf8Fault };
}

const WELL_FORMED: readonly Utf8Row[] = [
  { first: 0x00, last: 0x7f, length: 1 },
  { first: 0xc2, last: 0xdf, length: 2 },
  {
    first: 0xe0,
    last: 0xe0,
    length: 3,
    second: { min: 0xa0, max: 0xbf, outside: "an overlong encoding" },
  },
  { first: 0xe1, last: 0xec, length: 3 },
  {
    first: 0xed,
    last: 0xed,
    length: 3,
    second: { min: 0x80, max: 0x9f, outside: "an encoded surrogate" },
  },
  { first: 0xee, last: 0xef, length: 3 },
  {
    first: 0xf0,
    last: 0xf0,
    length: 4,
    second: { min: 0x90, max: 0xbf, outside: "an overlong encoding" },
  },
  { first: 0xf1, last: 0xf3, length: 4 },
  {
    first: 0xf4,
    last: 0xf4,
    length: 4,
    second: { min: 0x80, max: 0x8f, outside: "a code point above U+10FFFF" },
  },
];

const isContinuation = (byte: number | undefined): boolean =>
  byte !== undefined && byte >= 0x80 && byte <= 0xbf;

/** Why the sequence at `start` is ill-formed, or null when it is a well-formed character. */
function sequenceFault(bytes: readonly number[], start: number, row: Utf8Row): Utf8Fault | null {
  for (let offset = 1; offset < row.length; offset++) {
    const byte = bytes[start + offset];
    if (!isContinuation(byte)) return "a truncated sequence";
    if (
      offset === 1 &&
      row.second !== undefined &&
      (byte < row.second.min || byte > row.second.max)
    )
      return row.second.outside;
  }
  return null;
}

/**
 * The faults in `bytes`, each ill-formed sequence named by why the table rejects it, resuming
 * at the next byte as a decoder does. Empty exactly when the bytes are well-formed UTF-8. A lead
 * byte no row starts is a continuation byte (80..BF), the start of an overlong two-byte form
 * (C0, C1), or past the last code point (F5..FF).
 */
function utf8Faults(bytes: readonly number[]): ReadonlySet<Utf8Fault> {
  const faults = new Set<Utf8Fault>();
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index];
    const row = WELL_FORMED.find((candidate) => lead >= candidate.first && lead <= candidate.last);
    if (row === undefined) {
      faults.add(
        lead <= 0xbf
          ? "a lone continuation byte"
          : lead <= 0xc1
            ? "an overlong encoding"
            : "a code point above U+10FFFF"
      );
      index += 1;
      continue;
    }
    const fault = sequenceFault(bytes, index, row);
    if (fault === null) {
      index += row.length;
    } else {
      faults.add(fault);
      index += 1;
    }
  }
  return faults;
}

// ---------------------------------------------------------------------------------------------
// Histories: a file, built from pieces, and how its size stands against the read cap.
// ---------------------------------------------------------------------------------------------

/** One stretch of the file: `text` and `raw` are read only by the forms that use them. */
interface Piece {
  form: number;
  text: string;
  raw: readonly number[];
}

interface ReadHistory {
  file: number;
  pieces: readonly Piece[];
  /** maxBytes minus the file's size: under the cap at 1 or more, at it at 0, past it below. */
  capSlack: number;
  /** For a file past the cap: it grew while read, so the reader's stat saw it under the cap. */
  grew: boolean;
}

const PIECE_FORMS: readonly { name: string; bytes: (piece: Piece) => readonly number[] }[] = [
  // Any code point but a lone surrogate, controls and U+0000 included, encoded as UTF-8.
  { name: "text", bytes: (piece) => [...new TextEncoder().encode(piece.text)] },
  { name: "U+FFFD", bytes: () => [0xef, 0xbf, 0xbd] },
  { name: "BOM", bytes: () => [0xef, 0xbb, 0xbf] },
  { name: "NUL", bytes: () => [0x00] },
  { name: "lone continuation", bytes: () => [0x80] },
  // "/" in two and in three bytes, the shortest form being 2F.
  { name: "overlong", bytes: () => [0xc0, 0xaf] },
  { name: "overlong in three bytes", bytes: () => [0xe0, 0x80, 0xaf] },
  // U+D800 encoded as if it were a code point.
  { name: "encoded surrogate", bytes: () => [0xed, 0xa0, 0x80] },
  // The first two bytes of U+20AC.
  { name: "truncated", bytes: () => [0xe2, 0x82] },
  // U+110000.
  { name: "above U+10FFFF", bytes: () => [0xf4, 0x90, 0x80, 0x80] },
  { name: "raw", bytes: (piece) => piece.raw },
];
const formOf = (name: string): number => PIECE_FORMS.findIndex((form) => form.name === name);
const piece = (name: string, value: { text?: string; raw?: readonly number[] } = {}): Piece => ({
  form: formOf(name),
  text: value.text ?? "",
  raw: value.raw ?? [],
});

const readHistory: fc.Arbitrary<ReadHistory> = fc.record({
  file: fc.nat({ max: FILES.length - 1 }),
  pieces: fc.array(
    fc.record({
      // Twice as often one of the first three forms (text, U+FFFD, a BOM), so that random files
      // are often valid UTF-8 and not only ill-formed.
      form: fc.oneof(
        { weight: 2, arbitrary: fc.nat({ max: 2 }) },
        { weight: 1, arbitrary: fc.nat({ max: PIECE_FORMS.length - 1 }) }
      ),
      text: fc.string({ unit: "binary", maxLength: 12 }),
      raw: fc.array(fc.nat({ max: 0xff }), { maxLength: 8 }),
    }),
    { maxLength: 6 }
  ),
  capSlack: fc.integer({ min: -2, max: 2 }),
  grew: fc.boolean(),
});

interface ReadPlan {
  file: ArtifactFile;
  /** The file's bytes. */
  bytes: readonly number[];
  maxBytes: number;
  /** What the reader returns (ArtifactBytesOutcome), which toArtifactReadOutcome shapes. */
  reader: { status: "ok"; bytes: readonly number[] } | { status: "too_large"; size: number };
}

function resolveRead(history: ReadHistory): ReadPlan {
  const bytes = history.pieces.flatMap((part) => [...PIECE_FORMS[part.form].bytes(part)]);
  // The cap is a positive integer (readArtifactBytesFromDir asserts it).
  const maxBytes = Math.max(1, bytes.length + history.capSlack);
  // A file the reader's stat saw past the cap is `too_large` before any byte is read. One that
  // grew while read arrives as the overflow probe buildArtifactReadResult documents: "`bytes`
  // may hold up to maxBytes + 1 bytes", the reader having read at most that many.
  const reader: ReadPlan["reader"] =
    bytes.length <= maxBytes || history.grew
      ? { status: "ok", bytes: bytes.slice(0, maxBytes + 1) }
      : { status: "too_large", size: bytes.length };
  return { file: FILES[history.file], bytes, maxBytes, reader };
}

// ---------------------------------------------------------------------------------------------
// Reach: the states a law needs, read from the plan.
// ---------------------------------------------------------------------------------------------

const READ_STATES = [
  "valid UTF-8 text holding U+FFFD",
  "valid UTF-8 text with a leading BOM",
  "valid UTF-8 text with CRLF line endings",
  "valid UTF-8 text not in NFC",
  "text with a lone continuation byte",
  "text with an overlong encoding",
  "text with an encoded surrogate",
  "text with a truncated sequence",
  "text with a code point above U+10FFFF",
  "text with a NUL byte",
  "an image",
  "a PDF",
  "an image or PDF that is not valid UTF-8",
  "an image whose extension names no MIME type",
  "a kind override",
  "an empty file",
  "a file exactly at the cap",
  "a file over the cap",
  "a file that grew past the cap while read",
] as const;
type ReadState = (typeof READ_STATES)[number];
const FAULT_STATES: Readonly<Record<Utf8Fault, ReadState>> = {
  "a lone continuation byte": "text with a lone continuation byte",
  "an overlong encoding": "text with an overlong encoding",
  "an encoded surrogate": "text with an encoded surrogate",
  "a truncated sequence": "text with a truncated sequence",
  "a code point above U+10FFFF": "text with a code point above U+10FFFF",
};

const startsWith = (bytes: readonly number[], prefix: readonly number[]): boolean =>
  prefix.every((byte, index) => bytes[index] === byte);
const holds = (bytes: readonly number[], run: readonly number[]): boolean =>
  bytes.some((_, index) => startsWith(bytes.slice(index), run));

function readReached(plan: ReadPlan): ReadState[] {
  const states: ReadState[] = [];
  const fits = plan.bytes.length <= plan.maxBytes;
  const faults = utf8Faults(plan.bytes);
  const nul = plan.bytes.includes(0);
  if (BASE64_KINDS.has(plan.file.kind)) {
    states.push(plan.file.kind === "image" ? "an image" : "a PDF");
    if (faults.size > 0) states.push("an image or PDF that is not valid UTF-8");
    if (plan.file.type === "application/octet-stream")
      states.push("an image whose extension names no MIME type");
  } else if (nul) {
    states.push("text with a NUL byte");
  } else if (faults.size === 0) {
    if (holds(plan.bytes, [0xef, 0xbf, 0xbd])) states.push("valid UTF-8 text holding U+FFFD");
    if (startsWith(plan.bytes, [0xef, 0xbb, 0xbf]))
      states.push("valid UTF-8 text with a leading BOM");
    if (holds(plan.bytes, [0x0d, 0x0a])) states.push("valid UTF-8 text with CRLF line endings");
    const decoded = new TextDecoder().decode(Uint8Array.from(plan.bytes));
    if (decoded.normalize("NFC") !== decoded) states.push("valid UTF-8 text not in NFC");
  } else {
    for (const fault of faults) states.push(FAULT_STATES[fault]);
  }
  if (plan.file.override !== null) states.push("a kind override");
  if (plan.bytes.length === 0) states.push("an empty file");
  if (plan.bytes.length === plan.maxBytes) states.push("a file exactly at the cap");
  if (!fits)
    states.push(
      plan.reader.status === "too_large"
        ? "a file over the cap"
        : "a file that grew past the cap while read"
    );
  return states;
}

// ---------------------------------------------------------------------------------------------
// Constructed histories: each enters one state the laws need. Texts are fixed (a generated text
// may hold U+0000 or U+FFFD and leave the state); the file and the slack come from the base where
// any value keeps the state.
// ---------------------------------------------------------------------------------------------

const underCap = (base: ReadHistory): number => Math.max(1, base.capSlack);
const pick = (files: readonly number[], base: ReadHistory): number =>
  files[base.file % files.length];

const CONSTRUCTED: readonly {
  name: string;
  enters: readonly ReadState[];
  build: (base: ReadHistory) => ReadHistory;
}[] = [
  {
    // The report: a minified entity decoder in a bundled HTML page holds literal U+FFFD.
    name: "review-system.html with a bundled entity decoder",
    enters: ["valid UTF-8 text holding U+FFFD"],
    build: (base) => ({
      file: fileOf("review-system.html"),
      pieces: [
        piece("text", { text: '<script>c="' }),
        piece("U+FFFD"),
        piece("U+FFFD"),
        piece("text", { text: '";d=e||"' }),
        piece("U+FFFD"),
        piece("U+FFFD"),
      ],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "U+FFFD in any text kind",
    enters: ["valid UTF-8 text holding U+FFFD"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "caf" }), piece("U+FFFD")],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "a leading BOM",
    enters: ["valid UTF-8 text with a leading BOM"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("BOM"), piece("text", { text: "id,name\n" })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    // Text a string transform would change: CRLF and LF line endings (a Blob's `endings:
    // "native"`), and an é written as e and U+0301 (String#normalize).
    name: "text a string transform would change",
    enters: ["valid UTF-8 text with CRLF line endings", "valid UTF-8 text not in NFC"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "id,name\r\n" }), piece("text", { text: "1,cafe\u0301\n" })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  ...(
    [
      ["lone continuation", "text with a lone continuation byte"],
      ["overlong", "text with an overlong encoding"],
      ["overlong in three bytes", "text with an overlong encoding"],
      ["encoded surrogate", "text with an encoded surrogate"],
      ["truncated", "text with a truncated sequence"],
      ["above U+10FFFF", "text with a code point above U+10FFFF"],
    ] as const
  ).map(([form, state]) => ({
    name: `text with ${form}`,
    enters: [state],
    build: (base: ReadHistory): ReadHistory => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "caf" }), piece(form), piece("text", { text: "!" })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  })),
  {
    // A file cut inside its last character.
    name: "text cut inside a character",
    enters: ["text with a truncated sequence"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "price: 5" }), piece("truncated")],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    // Windows-1252 "café": E9 is a lead byte with no continuation after it.
    name: "Windows-1252 text",
    enters: ["text with a truncated sequence"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "caf" }), piece("raw", { raw: [0xe9] })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "text with a NUL byte",
    enters: ["text with a NUL byte"],
    build: (base) => ({
      file: pick(TEXT_FILES, base),
      pieces: [piece("text", { text: "a" }), piece("NUL"), piece("text", { text: "b" })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    // The PNG signature: 89 is a continuation byte, and the header holds NUL.
    name: "an image's bytes",
    enters: ["an image", "an image or PDF that is not valid UTF-8"],
    build: (base) => ({
      file: pick(IMAGE_FILES, base),
      pieces: [
        piece("raw", { raw: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }),
        piece("NUL"),
        piece("raw", { raw: [0x0d, 0x49, 0x48, 0x44, 0x52] }),
      ],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    // A PDF header and its binary marker comment.
    name: "a PDF's bytes",
    enters: ["a PDF", "an image or PDF that is not valid UTF-8"],
    build: (base) => ({
      file: pick(PDF_FILES, base),
      pieces: [
        piece("text", { text: "%PDF-1.7\n%" }),
        piece("raw", { raw: [0xe2, 0xe3, 0xcf, 0xd3] }),
        piece("NUL"),
      ],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "an image read through a kind override",
    enters: ["an image", "an image whose extension names no MIME type", "a kind override"],
    build: (base) => ({
      file: fileOf("frame.bin"),
      pieces: [piece("raw", { raw: [0xff, 0xd8, 0xff, 0xe0] })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "text read through a kind override",
    enters: ["a kind override"],
    build: (base) => ({
      file: pick(
        filesWhere((file) => file.override !== null),
        base
      ),
      pieces: [piece("text", { text: "<p>ok</p>" })],
      capSlack: underCap(base),
      grew: base.grew,
    }),
  },
  {
    name: "an empty file",
    enters: ["an empty file"],
    build: (base) => ({ ...base, pieces: [], capSlack: underCap(base) }),
  },
  {
    name: "a file exactly at the cap",
    enters: ["a file exactly at the cap"],
    build: (base) => ({ ...base, pieces: [piece("text", { text: "ok\n" })], capSlack: 0 }),
  },
  {
    // The reader's stat saw the file past the cap; toArtifactReadOutcome shapes `too_large`
    // without a kind override, so the extension decides the kind.
    name: "a file over the cap",
    enters: ["a file over the cap"],
    build: (base) => ({
      file: pick(
        filesWhere((file) => file.override === null),
        base
      ),
      pieces: [piece("text", { text: "too big\n" })],
      capSlack: Math.min(-1, base.capSlack),
      grew: false,
    }),
  },
  {
    // The reader hands over maxBytes + 1 of the file's 2 + maxBytes bytes.
    name: "a file that grew past the cap while read",
    enters: ["a file that grew past the cap while read"],
    build: (base) => ({
      ...base,
      pieces: [piece("text", { text: "grown\n" })],
      capSlack: -2,
      grew: true,
    }),
  },
];

function readHistories(states: readonly ReadState[]): GeneratedHistories<ReadHistory> {
  return {
    arbitrary: readHistory,
    runs: 100,
    fixedSeeds: [1],
    states,
    measured: READ_STATES.filter((state) => !states.includes(state)),
    // Each construction names the states of this property that it enters; the rest are counted.
    constructed: CONSTRUCTED.flatMap((history) => {
      const enters = history.enters.filter((state) => states.includes(state));
      return enters.length === 0 ? [] : [{ ...history, enters }];
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// The driver: the read as the panel receives it, then the download the panel would save.
// ---------------------------------------------------------------------------------------------

// The read's mtime; no law reads it.
const MODIFIED_MS = 1_700_000_000_000;

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
const thrown = (error: unknown): { threw: string } => ({
  threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
});

/**
 * The read as the panel holds it, and whether the panel offers it: toArtifactReadOutcome shapes
 * the reader's outcome as host and runtime reads do, oRPC sends it as JSON, the client parses the
 * route's output schema, and the panel asks downloadableArtifact. Records `offered`.
 */
function offer(
  plan: ReadPlan,
  observe: (checkpoint: string, value: unknown) => void
): ReturnType<typeof downloadableArtifact> {
  try {
    const reader =
      plan.reader.status === "ok"
        ? { status: "ok" as const, bytes: Buffer.from(plan.reader.bytes), modifiedMs: MODIFIED_MS }
        : { status: "too_large" as const, size: plan.reader.size, modifiedMs: MODIFIED_MS };
    const outcome = ArtifactReadOutcomeSchema.parse(
      JSON.parse(
        JSON.stringify(
          toArtifactReadOutcome(
            plan.file.path,
            reader,
            plan.maxBytes,
            plan.file.override ?? undefined
          )
        )
      )
    );
    if (!outcome.success) throw new Error(`the read failed: ${outcome.error}`);
    const offered = downloadableArtifact(outcome.data);
    observe("offered", { returned: offered !== null });
    return offered;
  } catch (error) {
    observe("offered", thrown(error));
    return null;
  }
}

/** "faithful files are offered": whether the panel offers the read. */
function driveOffer(plan: ReadPlan, observe: (checkpoint: string, value: unknown) => void): void {
  offer(plan, observe);
}

/** "exact bytes": the bytes of the Blob the panel saves, in hex. */
async function driveBytes(
  plan: ReadPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const offered = offer(plan, observe);
  if (offered === null) return;
  try {
    const bytes = await artifactToBlob(offered).arrayBuffer();
    observe("download", { returned: Buffer.from(bytes).toString("hex") });
  } catch (error) {
    observe("download", thrown(error));
  }
}

/**
 * "download type": the Blob's type. It awaits nothing, so the work bound judges artifactToBlob in
 * these tests (it judges no test that awaits a Blob's bytes), and a loop that does more work than
 * it needs fails there.
 */
function driveType(plan: ReadPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const offered = offer(plan, observe);
  if (offered === null) return;
  try {
    observe("type", { returned: artifactToBlob(offered).type });
  } catch (error) {
    observe("type", thrown(error));
  }
}

/** The observation at `checkpoint`. */
function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

/** Whether the panel offered the read, or the verdict for a call that threw. */
function offeredOf(
  observations: readonly Observation[],
  law: string
): { offered: boolean } | { failed: Verdict } {
  const offered = observed(observations, "offered") as Outcome<boolean> | undefined;
  if (offered === undefined)
    return { failed: violation("offered", "the driver recorded no read", law) };
  if ("threw" in offered)
    return {
      failed: violation("offered", `the read or downloadableArtifact threw ${offered.threw}`, law),
    };
  return { offered: offered.returned };
}

/** What the driver recorded at `checkpoint` for an offered read, null when none was offered. */
function savedOf(
  observations: readonly Observation[],
  checkpoint: string,
  law: string
): { saved: string | null } | { failed: Verdict } {
  const offer = offeredOf(observations, law);
  if ("failed" in offer) return offer;
  if (!offer.offered) return { saved: null };
  const saved = observed(observations, checkpoint) as Outcome<string> | undefined;
  if (saved === undefined)
    return { failed: violation(checkpoint, "an offered read recorded no download", law) };
  if ("threw" in saved)
    return { failed: violation(checkpoint, `artifactToBlob threw ${saved.threw}`, law) };
  return { saved: saved.returned };
}

const hexOf = (bytes: readonly number[]): string =>
  bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A trace whose observation at `checkpoint` is `value`, added when the trace has none. */
const withObservation = (
  trace: readonly Observation[],
  checkpoint: string,
  value: unknown
): Observation[] => [
  ...trace.filter((observation) => observation.checkpoint !== checkpoint),
  { checkpoint, value },
];

// ---------------------------------------------------------------------------------------------
// "exact bytes"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "artifact-download-exact-bytes",
  owns: [
    "src/node/services/artifactStore.ts#buildArtifactReadResult",
    "src/browser/features/RightSidebar/ArtifactsTab/artifactDownload.ts#downloadableArtifact",
    "src/browser/features/RightSidebar/ArtifactsTab/artifactDownload.ts#artifactToBlob",
  ],
  law: {
    statement:
      "For every artifact file whose read the Artifacts panel offers for download, the downloaded bytes equal the file's bytes.",
    authority: `${DECISION}: a download saves exactly the file's bytes. ${WIDENING_DECISION}: the law holds for a file past the cap too. ${EXACT_BYTES_RULE}`,
    limits:
      "Checked on the Blob that artifactToBlob makes; the browser's anchor click that saves it is not driven. Files hold a few dozen bytes.",
  },
  work: { ratio: 1 },
  histories: readHistories(READ_STATES),
  resolve: resolveRead,
  reached: readReached,
  // The model: the file's bytes, whatever the read did with them.
  model: (plan) => hexOf(plan.bytes),
  driver: driveBytes,
  check: (_plan, observations, fileBytes) => {
    const law = "exact bytes";
    const seen = savedOf(observations, "download", law);
    if ("failed" in seen) return seen.failed;
    if (seen.saved === null) return pass;
    return (
      differs("download", law, seen.saved, fileBytes, "the download's bytes are not the file's") ??
      pass
    );
  },
  calibrations: [
    {
      // TextDecoder's default drops a leading BOM.
      name: "a BOM dropped from the download",
      law: "exact bytes",
      history: { constructed: "a leading BOM" },
      corrupt: (trace, plan) =>
        withObservation(trace, "download", { returned: hexOf(plan.bytes.slice(3)) }),
    },
    {
      // The defect the panel guards against: a lossy decode, encoded again and saved.
      name: "a lossy decode saved",
      law: "exact bytes",
      history: { constructed: "Windows-1252 text" },
      corrupt: (trace, plan) => {
        const decoded = new TextDecoder().decode(Uint8Array.from(plan.bytes));
        return withObservation(withObservation(trace, "offered", { returned: true }), "download", {
          returned: hexOf([...new TextEncoder().encode(decoded)]),
        });
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "faithful files are offered"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "artifact-download-faithful-files-are-offered",
  owns: [
    "src/node/services/artifactStore.ts#buildArtifactReadResult",
    "src/browser/features/RightSidebar/ArtifactsTab/artifactDownload.ts#downloadableArtifact",
  ],
  law: {
    statement:
      "For every read of an artifact file that fits the read cap, Download is offered for image and PDF kinds, and for text kinds exactly when the file's bytes are valid UTF-8 (RFC 3629 / WHATWG), whatever they decode to, U+FFFD and a BOM included, unless a NUL byte makes the read binary. A file past the cap (too_large) is never offered.",
    authority: `${DECISION}: a file whose bytes reach the panel exactly is downloadable; text whose bytes are not valid UTF-8 is not. ${WIDENING_DECISION}: binary and too_large reads are never offered. ${EXACT_BYTES_RULE} schemas/artifacts.ts: binary is "A non-image file containing NUL bytes", too_large "The file is larger than the read cap".`,
    limits:
      "Text whose bytes are not valid UTF-8 is not downloadable: its bytes never reach the browser. Text with a NUL byte and a file past the cap carry no content, so neither is offered.",
  },
  work: { ratio: 1 },
  histories: readHistories(READ_STATES),
  resolve: resolveRead,
  reached: readReached,
  // The model: a read past the cap holds no content; base64 holds any bytes; decoded text gives
  // the file back exactly when its bytes are well-formed UTF-8, and NUL makes the read binary.
  model: (plan) =>
    plan.bytes.length <= plan.maxBytes &&
    (BASE64_KINDS.has(plan.file.kind) ||
      (!plan.bytes.includes(0) && utf8Faults(plan.bytes).size === 0)),
  driver: driveOffer,
  check: (_plan, observations, offered) => {
    const law = "faithful files are offered";
    const seen = offeredOf(observations, law);
    if ("failed" in seen) return seen.failed;
    return (
      differs(
        "offered",
        law,
        seen.offered,
        offered,
        offered
          ? "Download is withheld from a file it could save"
          : "Download is offered for a read that cannot give the file"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "a faithful file withheld",
      law: "faithful files are offered",
      history: { constructed: "a leading BOM" },
      corrupt: (trace) => withObservation(trace, "offered", { returned: false }),
    },
    {
      name: "ill-formed text offered",
      law: "faithful files are offered",
      history: { constructed: "text with encoded surrogate" },
      corrupt: (trace) => withObservation(trace, "offered", { returned: true }),
    },
    {
      name: "a grown file offered",
      law: "faithful files are offered",
      history: { constructed: "a file that grew past the cap while read" },
      corrupt: (trace) => withObservation(trace, "offered", { returned: true }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "download type"
// ---------------------------------------------------------------------------------------------

const TYPE_STATES: readonly ReadState[] = [
  "valid UTF-8 text with a leading BOM",
  "an image",
  "a PDF",
  "an image whose extension names no MIME type",
  "a kind override",
];

oracleProperty({
  id: "artifact-download-type",
  owns: ["src/browser/features/RightSidebar/ArtifactsTab/artifactDownload.ts#artifactToBlob"],
  law: {
    statement:
      "For every download the Artifacts panel offers, the Blob is typed text/plain;charset=utf-8 for every text kind, application/pdf for a PDF, and its extension's image MIME type for an image (application/octet-stream when the extension names none).",
    authority: `${WIDENING_DECISION}: the download type law. artifactDownload.ts mimeTypeFor: "Text kinds download as plain text: the browser must never sniff them into HTML". artifactKind.ts IMAGE_EXTENSION_TO_MIME, "Image MIME types for kinds the renderer shows". openArtifactInNewWindow opens a PDF in "the browser's own PDF viewer".`,
    limits: "The type of a read that is not offered is not judged.",
  },
  work: { ratio: 1 },
  histories: readHistories(TYPE_STATES),
  resolve: resolveRead,
  reached: readReached,
  // The model: the type the path's table row owes.
  model: (plan) => plan.file.type,
  driver: driveType,
  check: (_plan, observations, type) => {
    const law = "download type";
    const seen = savedOf(observations, "type", law);
    if ("failed" in seen) return seen.failed;
    if (seen.saved === null) return pass;
    return differs("type", law, seen.saved, type, "the download has the wrong type") ?? pass;
  },
  calibrations: [
    {
      name: "text downloaded as HTML",
      law: "download type",
      history: { constructed: "a leading BOM" },
      corrupt: (trace) => withObservation(trace, "type", { returned: "text/html" }),
    },
    {
      name: "a PDF downloaded untyped",
      law: "download type",
      history: { constructed: "a PDF's bytes" },
      corrupt: (trace) => withObservation(trace, "type", { returned: "" }),
    },
  ],
});
