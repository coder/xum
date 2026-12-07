// Strict, and with a leading byte-order mark kept as U+FEFF, which the write encodes again.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type EditableText = { success: true; text: string } | { success: false; error: string };

/**
 * A file's bytes as the text an edit reads and writes back as UTF-8. Only UTF-8 survives that
 * round trip byte for byte: a lenient decode would turn each invalid byte of a Latin-1 file into
 * U+FFFD and drop a leading BOM, and the write would keep both changes, on lines the edit never
 * touched and the diff does not show. So a file that is not UTF-8 is refused instead.
 */
export function decodeEditableText(bytes: Uint8Array): EditableText {
  try {
    return { success: true, text: UTF8.decode(bytes) };
  } catch {
    return {
      success: false,
      error:
        "File is not valid UTF-8 text, so an edit would rewrite the bytes it cannot read. Use bash to change it (for example with sed, or iconv to convert it to UTF-8 first).",
    };
  }
}
