/**
 * Offsets of every occurrence of needle in content, ascending, with overlapping occurrences counted
 * ("aa" in "aaa" occurs twice). Both strings can be untrusted model input (a memory file and its
 * old_str, or a file and the needle of a failed edit), so this is
 * Knuth-Morris-Pratt over UTF-16 code units, linear in both lengths. A loop of
 * `indexOf(needle, index + 1)` is not: each overlapping hit re-compares most of the needle, so a
 * 50 KiB run of "a" searched in a 100 KiB file cost about 1.7 s per pass.
 */
export function findOccurrenceOffsets(content: string, needle: string): number[] {
  return [...occurrenceOffsets(content, needle)];
}

/**
 * The same offsets, found as they are read: a caller that stops early skips the rest of the
 * search and never holds one offset per copy (a 1 MiB run of "a" holds a million). The content
 * can also be UTF-16 units in an array, which a caller can build without one string per piece.
 */
export function* occurrenceOffsets(
  content: string | Uint16Array,
  needle: string
): Generator<number, void> {
  // No occurrence fits, and the border table below would be as large as the needle.
  if (needle.length > content.length) return;
  const borders = borderTable(needle);
  let matched = 0;
  // mutation-equivalent: i === content.length reads NaN or undefined, which matches no needle unit
  for (let i = 0; i < content.length; i++) {
    const unit = typeof content === "string" ? content.charCodeAt(i) : content[i];
    while (matched > 0 && unit !== needle.charCodeAt(matched)) matched = borders[matched - 1];
    if (unit === needle.charCodeAt(matched)) matched += 1;
    if (matched === needle.length) {
      yield i - needle.length + 1;
      // Fall back to the longest border: the next occurrence can start inside this one.
      matched = borders[matched - 1];
    }
  }
}

/** borders[i] is the length of the longest proper prefix of needle[0..i] that is also its suffix. */
function borderTable(needle: string): Int32Array {
  // Callers refuse an empty needle: it would match at every offset.
  if (needle.length === 0) throw new Error("needle must not be empty");
  const borders = new Int32Array(needle.length);
  let length = 0;
  // mutation-equivalent: i === needle.length reads NaN, and a write past the Int32Array is ignored
  for (let i = 1; i < needle.length; i++) {
    const unit = needle.charCodeAt(i);
    while (length > 0 && unit !== needle.charCodeAt(length)) length = borders[length - 1];
    if (unit === needle.charCodeAt(length)) length += 1;
    borders[i] = length;
  }
  return borders;
}
