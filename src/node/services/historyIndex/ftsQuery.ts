// A term must hold a letter or digit: the tokenizer drops everything else, and a phrase with no
// tokens matches nothing on its own.
const SEARCHABLE = /[\p{L}\p{N}]/u;

function quote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/**
 * What an agent types, as an FTS5 MATCH expression that cannot fail to parse, or null when it
 * holds no searchable term. FTS5 reads `.`, `-`, `:`, parentheses and bare AND/OR/NOT as syntax
 * (`server.lock` fails with `fts5: syntax error near "."`), so each whitespace-separated term
 * becomes a double-quoted phrase of the tokens it holds. A phrase the agent quoted stays one
 * phrase, and a trailing `*` stays a prefix search. Terms are ANDed (FTS5's implicit operator).
 */
export function toFtsMatchQuery(text: string): string | null {
  const terms: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|(\S+)/gu)) {
    const quoted = match[1];
    const bare = match[2] ?? "";
    const word = quoted ?? bare.replace(/\*+$/u, "");
    if (!SEARCHABLE.test(word)) continue;
    const prefix = quoted == null && word.length < bare.length;
    terms.push(prefix ? `${quote(word)}*` : quote(word));
  }
  return terms.length > 0 ? terms.join(" ") : null;
}
