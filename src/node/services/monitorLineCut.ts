import { splitsSurrogatePair } from "@/common/utils/tools/pageToolText";

/**
 * A line's first `maxChars` UTF-16 units, one more when the cut would split a surrogate pair: the
 * head never ends in half a character, and a cut line (whose head is whole) keeps the same head.
 */
export function lineHead(line: string, maxChars: number): string {
  return line.slice(0, splitsSurrogatePair(line, maxChars) ? maxChars + 1 : maxChars);
}

/**
 * A line cut to its lineHead, with a mark that says so: whoever reads it can tell a cut line from
 * a whole one. A cut line comes back unchanged, so cutting twice is safe.
 */
export function cutLine(line: string, maxChars: number): string {
  const head = lineHead(line, maxChars);
  if (head.length === line.length) return line;
  return `${head} … [line cut at ${maxChars} characters]`;
}
