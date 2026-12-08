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

/**
 * One tool output string, readable or as one marker. Every CSI sequence goes first; the rest is
 * the text. Its controls (NUL, C0 other than tab, LF and CR, DEL, C1) and replacements (U+FFFD and
 * lone surrogates) are its unsafe characters. When they are more than a tenth of the text's code
 * points, the string is binary-like and becomes the marker. Otherwise each control is written
 * `\u{hex}` and each lone surrogate becomes U+FFFD, in place. A lone surrogate counts because a
 * second pass cannot tell the U+FFFD it became from one the tool wrote, and both passes must
 * agree.
 */
function sanitizeString(value: string): string {
  if (!NEEDS_WORK.test(value)) return value;
  const text = value.replace(CSI_SEQUENCE, "");
  let length = 0;
  let nul = 0;
  let control = 0;
  let replacement = 0;
  let readable = "";
  for (const char of text) {
    // An astral character's first unit is a high surrogate, never a control.
    const code = char.charCodeAt(0);
    length += 1;
    if (isControl(code)) {
      control += 1;
      if (code === 0) nul += 1;
      readable += escapeCode(code);
    } else if (isReplacement(char)) {
      replacement += 1;
      readable += "\ufffd";
    } else {
      readable += char;
    }
  }
  if (10 * (control + replacement) <= length) return readable;
  return `${MARKER_PREFIX}length=${length}, nul=${nul}, control=${control}, replacement=${replacement}; preview="${formatPreview(text)}"]`;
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

/** A container being walked: its children, how far the walk got, and what it made of them. */
interface Frame {
  container: Container;
  /** A record's own enumerable keys, in order; an array has none. */
  keys: string[] | undefined;
  children: unknown[];
  next: number;
  values: unknown[];
  /** Every value so far is its child itself. */
  same: boolean;
}

function openFrame(container: Container, outputs: Map<object, unknown>): Frame {
  // While the walk is inside a container, the container maps to itself: a cycle's back edge.
  outputs.set(container, container);
  const keys = Array.isArray(container) ? undefined : Object.keys(container);
  return {
    container,
    keys,
    // Array.from keeps every position of an array; a hole reads as undefined.
    children:
      keys === undefined
        ? Array.from(container as unknown[])
        : keys.map((key) => (container as Record<string, unknown>)[key]),
    next: 0,
    values: [],
    same: true,
  };
}

function closeFrame(frame: Frame): unknown {
  const { keys } = frame;
  if (keys === undefined) return frame.same ? frame.container : frame.values;
  const sanitizedKeys = keys.map(sanitizeString);
  if (frame.same && sanitizedKeys.every((key, index) => key === keys[index])) {
    return frame.container;
  }
  // fromEntries defines own properties, so a `__proto__` key stays a key; two keys that sanitize
  // alike keep the first one's place and the last one's value.
  return Object.fromEntries(sanitizedKeys.map((key, index) => [key, frame.values[index]]));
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
 * again maps to its output, so shared ones stay shared and a cycle ends.
 */
export function sanitizeUnknownForProviderOutput(value: unknown): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (!isContainer(value)) return value;
  const outputs = new Map<object, unknown>();
  const stack: Frame[] = [openFrame(value, outputs)];
  for (;;) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.children.length) {
      stack.pop();
      const output = closeFrame(frame);
      if (stack.length === 0) return output;
      outputs.set(frame.container, output);
      continue;
    }
    const child = frame.children[frame.next];
    if (isContainer(child) && !outputs.has(child)) {
      // Walk the child first; this child is read again once it is done.
      stack.push(openFrame(child, outputs));
      continue;
    }
    frame.next += 1;
    const sanitized =
      typeof child === "string"
        ? sanitizeString(child)
        : isContainer(child)
          ? outputs.get(child)
          : child;
    frame.values.push(sanitized);
    // Object.is, because NaN is a leaf that never changes.
    frame.same &&= Object.is(sanitized, child);
  }
}
