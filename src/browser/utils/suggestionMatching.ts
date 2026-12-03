/**
 * Case-insensitive prefix match against a hyphenated name.
 *
 * Returns true when `partial` is a prefix of the full name or any segment
 * delimited by `-` or `:` (so `tdd` matches the plugin skill `pstack:tdd`).
 * Empty or whitespace-only partials match everything.
 */
export function matchesNameBySegmentPrefix(name: string, partial: string): boolean {
  const normalizedPartial = partial.trim().toLowerCase();
  const normalizedName = name.toLowerCase();

  return (
    normalizedPartial.length === 0 ||
    normalizedName.startsWith(normalizedPartial) ||
    normalizedName.split(/[-:]/).some((segment) => segment.startsWith(normalizedPartial))
  );
}

const WORD_SEPARATOR = /[^\p{L}\p{N}]+/u;

function splitIntoWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(WORD_SEPARATOR)
    .filter((word) => word.length > 0);
}

/**
 * Case-insensitive word-prefix match against free text such as a description.
 *
 * Returns true when every word of `partial` is a prefix of some word of `text`
 * (so `upload-screenshot` needs both words). A partial with no words matches
 * nothing. Word prefixes, not an fzf-style subsequence: over 153 real skill
 * descriptions, a subsequence match hit 87 skills for `screenshot` and 117 for
 * `linear`, while word prefixes hit 4 and 1.
 */
export function matchesTextByWordPrefix(text: string | undefined, partial: string): boolean {
  const partialWords = splitIntoWords(partial);
  if (text === undefined || partialWords.length === 0) {
    return false;
  }
  const textWords = splitIntoWords(text);
  return partialWords.every((partialWord) =>
    textWords.some((textWord) => textWord.startsWith(partialWord))
  );
}
