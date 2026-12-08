const PREVIEW_MAX_CODE_POINTS = 64;
const MARKER_PREFIX = "[redacted binary-like provider-output; ";

// Anything that sends a string down the slow path: a C0 control other than tab, LF and CR (ESC,
// which opens every CSI sequence, included), DEL, a C1 control, U+FFFD, or a lone surrogate. A
// regex scan, because in-turn steps run this over every tool result of the request on every step.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const NEEDS_WORK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]|\p{Cs}/u;
// An ECMA-48 CSI sequence: ESC [, parameter bytes, intermediate bytes, one final byte. SGR colors
// and erase-line sequences are the common ones in tool output.
// eslint-disable-next-line no-control-regex -- matching ESC is the point
const CSI_SEQUENCE = /\u001b\[[\u0030-\u003f]*[\u0020-\u002f]*[\u0040-\u007e]/g;

/** NUL, the C0 controls other than tab, LF and CR, DEL, and the C1 controls. */
function isControl(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f)
  );
}

/** U+FFFD, or a lone surrogate: iterating by code point yields a pair as one two-unit character. */
function isReplacement(char: string): boolean {
  const code = char.charCodeAt(0);
  return code === 0xfffd || (char.length === 1 && code >= 0xd800 && code <= 0xdfff);
}

function escapeCode(code: number): string {
  return `\\u{${code.toString(16)}}`;
}

/** One code point as the marker's preview writes it: everything outside printable text escaped. */
function previewOf(char: string): string {
  if (char === "\t") return "\\t";
  if (char === "\n") return "\\n";
  if (char === "\r") return "\\r";
  // Controls, U+FFFD and lone surrogates are single UTF-16 units.
  return isControl(char.charCodeAt(0)) || isReplacement(char)
    ? escapeCode(char.charCodeAt(0))
    : char;
}

/** The marker's preview: the longest prefix of `text` that fits, escapes counted, none cut. */
function formatPreview(text: string): string {
  let preview = "";
  let used = 0;
  for (const char of text) {
    const piece = previewOf(char);
    // A printable character is one code point; an escape is ASCII, one per UTF-16 unit.
    const size = piece === char ? 1 : piece.length;
    if (used + size > PREVIEW_MAX_CODE_POINTS) break;
    preview += piece;
    used += size;
  }
  return preview;
}

/** What sanitizeString found in a string's text, CSI sequences already removed. */
interface UnsafeCounts {
  /** Code points: a surrogate pair is one. */
  length: number;
  nul: number;
  control: number;
  /** U+FFFD and lone surrogates. */
  replacement: number;
  /** Lone surrogates, the replacements that change. */
  lone: number;
}

/** One pass over UTF-16 units; it builds nothing, so a binary-like string costs only the count. */
function countUnsafe(text: string): UnsafeCounts {
  const counts: UnsafeCounts = { length: text.length, nul: 0, control: 0, replacement: 0, lone: 0 };
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // Printable ASCII first: almost every unit of a tool output.
    if (code >= 0x20 && code < 0x7f) continue;
    if (isControl(code)) {
      counts.control += 1;
      if (code === 0) counts.nul += 1;
    } else if (code === 0xfffd) {
      counts.replacement += 1;
    } else if (isSurrogate(code)) {
      index += countSurrogate(text, index, counts);
    }
  }
  return counts;
}

function isSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

/**
 * Counts the surrogate at `index`. A high one with its low half is one code point, so it returns
 * 1 and the caller skips the low half; a lone one is a replacement, and it returns 0.
 */
function countSurrogate(text: string, index: number, counts: UnsafeCounts): number {
  const code = text.charCodeAt(index);
  const next = text.charCodeAt(index + 1);
  if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    counts.length -= 1;
    return 1;
  }
  counts.replacement += 1;
  counts.lone += 1;
  return 0;
}

// The units the readable text rewrites: controls (NUL, C0 other than tab, LF and CR, DEL, C1) and
// lone surrogates (a pair is one code point in a `u` regex, so \p{Cs} matches only a lone half).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const REWRITTEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\p{Cs}/gu;

function rewrite(char: string): string {
  const code = char.charCodeAt(0);
  return isControl(code) ? escapeCode(code) : "\ufffd";
}

/**
 * One tool output string, readable or as one marker. Every CSI sequence goes first; the rest is
 * the text. Its controls (NUL, C0 other than tab, LF and CR, DEL, C1) and replacements (U+FFFD and
 * lone surrogates) are its unsafe characters. When they are more than a tenth of the text's code
 * points, the string is binary-like and becomes the marker. Otherwise each control is written
 * `\u{hex}` and each lone surrogate becomes U+FFFD, in place. A lone surrogate counts because a
 * second pass cannot tell the U+FFFD it became from one the tool wrote, and both passes must
 * agree. The counts come first and build nothing, so the readable text is built only for a string
 * that keeps it: building it for a binary-like one cost 100 to 280 ns per character (#8309's
 * verification).
 */
function sanitizeString(value: string): string {
  if (!NEEDS_WORK.test(value)) return value;
  const text = value.replace(CSI_SEQUENCE, "");
  const counts = countUnsafe(text);
  if (10 * (counts.control + counts.replacement) > counts.length) {
    return `${MARKER_PREFIX}length=${counts.length}, nul=${counts.nul}, control=${counts.control}, replacement=${counts.replacement}; preview="${formatPreview(text)}"]`;
  }
  return counts.control + counts.lone === 0 ? text : text.replace(REWRITTEN, rewrite);
}

type Container = unknown[] | Record<string, unknown>;

/** An array, or a record whose prototype is Object.prototype or null. */
function isContainer(value: unknown): value is Container {
  return (
    typeof value === "object" &&
    value !== null &&
    (Array.isArray(value) || isPlainPrototype(Object.getPrototypeOf(value)))
  );
}

function isPlainPrototype(prototype: unknown): boolean {
  return prototype === Object.prototype || prototype === null;
}

/** A container being walked: its keys (a record's), how far the walk got, and what changed. */
interface Frame {
  container: Container;
  /** A record's own enumerable keys, in order; an array has none. */
  keys: string[] | undefined;
  size: number;
  next: number;
  /** Every value from the first one that is not its child itself; undefined while all are. */
  values: unknown[] | undefined;
  /** The container maps to itself in outputs (markOpen). */
  open: boolean;
}

function openFrame(container: Container): Frame {
  const keys = Array.isArray(container) ? undefined : Object.keys(container);
  return {
    container,
    keys,
    size: keys === undefined ? (container as unknown[]).length : keys.length,
    next: 0,
    values: undefined,
    open: false,
  };
}

/** A hole in an array reads as undefined, so an output array has none. */
function childAt(frame: Frame, index: number): unknown {
  return frame.keys === undefined
    ? (frame.container as unknown[])[index]
    : (frame.container as Record<string, unknown>)[frame.keys[index]];
}

/**
 * While the walk is inside a container, the container maps to itself: a cycle's back edge. Only a
 * container with a container child can be on a cycle, so it maps to itself from the first one
 * the walk meets (before that child is looked up, which ends a self-reference), and a container
 * of leaves enters outputs only when it changes.
 */
function markOpen(frame: Frame, outputs: Map<object, unknown>): void {
  if (frame.open) return;
  outputs.set(frame.container, frame.container);
  frame.open = true;
}

/** Records the value of the frame's next child; a frame copies only once a value differs. */
function take(frame: Frame, child: unknown, value: unknown): void {
  if (frame.values === undefined) {
    // Object.is, because NaN is a leaf that never changes.
    if (Object.is(value, child)) {
      frame.next += 1;
      return;
    }
    frame.values = [];
    for (let index = 0; index < frame.next; index += 1) frame.values.push(childAt(frame, index));
  }
  frame.values.push(value);
  frame.next += 1;
}

/** A record's keys sanitized; undefined while none changes, so a clean record copies none. */
function sanitizeKeys(keys: string[]): string[] | undefined {
  let sanitizedKeys: string[] | undefined;
  for (let index = 0; index < keys.length; index += 1) {
    const sanitized = sanitizeString(keys[index]);
    if (sanitizedKeys === undefined && sanitized !== keys[index]) {
      sanitizedKeys = keys.slice(0, index);
    }
    sanitizedKeys?.push(sanitized);
  }
  return sanitizedKeys;
}

function closeFrame(frame: Frame): unknown {
  const { keys, values } = frame;
  if (keys === undefined) return values ?? frame.container;
  const sanitizedKeys = sanitizeKeys(keys);
  if (values === undefined && sanitizedKeys === undefined) return frame.container;
  const outputKeys = sanitizedKeys ?? keys;
  // fromEntries defines own properties, so a `__proto__` key stays a key; two keys that sanitize
  // alike keep the first one's place and the last one's value.
  return Object.fromEntries(
    outputKeys.map((key, index) => [
      key,
      values === undefined ? childAt(frame, index) : values[index],
    ])
  );
}

/**
 * Provider-bound tool output: every string, key or value, at any depth, is readable or one
 * marker (see sanitizeString). Both paths that send a tool result call this, with the same input
 * (the tool's output value, unwrapped from the SDK's { type, value } container):
 * applyToolOutputRedaction when the next turn rebuilds history, and StreamManager's in-turn steps
 * (stripWorkflowRunRecordsFromModelMessages). The next turn must repeat the exact bytes the
 * previous turn's steps sent, or the Anthropic prompt cache misses from that tool result on, so a
 * second pass changes nothing.
 *
 * No length cut and no depth cap: a cut ran on the rebuild only and broke the cache prefix at the
 * next turn, and a cap dropped clean data. The walk keeps its own stack, so a deep tree cannot
 * overflow the call stack. Plain records and arrays are copied only when something in them
 * changes; other objects pass as they are, because persisted history is JSON. A container met
 * again maps to its output, so shared ones stay shared and a cycle ends. A container of leaves
 * that does not change is not recorded, so a clean tree costs no map entry per record; meeting
 * it again walks it again, which gives the container itself.
 */
export function sanitizeUnknownForProviderOutput(value: unknown): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (!isContainer(value)) return value;
  const outputs = new Map<object, unknown>();
  const stack: Frame[] = [openFrame(value)];
  for (;;) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.size) {
      stack.pop();
      const output = closeFrame(frame);
      if (output !== frame.container) outputs.set(frame.container, output);
      if (stack.length === 0) return output;
      take(stack[stack.length - 1], frame.container, output);
      continue;
    }
    const child = childAt(frame, frame.next);
    if (isContainer(child)) {
      markOpen(frame, outputs);
      // A container met again maps to its output; one met first, or a clean container of leaves
      // met again, maps to undefined and is walked.
      const output = outputs.get(child);
      if (output === undefined) stack.push(openFrame(child));
      else take(frame, child, output);
    } else {
      take(frame, child, typeof child === "string" ? sanitizeString(child) : child);
    }
  }
}
