import { describe, expect, it } from "bun:test";

import { sanitizeUnknownForProviderOutput } from "./providerOutputSanitization";

describe("provider output sanitization", () => {
  it("keeps long tool output strings at full length and escapes a stray control in place", () => {
    // Persisted history replays tool results at the length the in-turn step sent them.
    const longText = "line\twith tab\r\n".repeat(2_000);
    const output = { success: true, content: longText };
    expect(sanitizeUnknownForProviderOutput(output)).toBe(output);

    // One NUL in 32,000 characters does not make the output binary-like: the model still reads it.
    const sanitized = sanitizeUnknownForProviderOutput({
      content: `${longText}\u0000`,
    }) as { content: string };
    expect(sanitized.content).toBe(`${longText}\\u{0}`);
  });

  it("strips color sequences from text and redacts dense control characters", () => {
    const colored = `\u001b[31m${"a".repeat(100)}\u001b[0m`;
    expect(sanitizeUnknownForProviderOutput(colored)).toBe("a".repeat(100));

    const dense = "\u001b\u007f\u000b".repeat(10);
    expect(sanitizeUnknownForProviderOutput(dense)).toStartWith(
      "[redacted binary-like provider-output; length=30, nul=0, control=30"
    );
  });

  it("judges density by code points, so a surrogate pair is one character", () => {
    // One NUL among 8 emoji is 1 in 9 code points, over a tenth; counted in UTF-16 units it
    // would be 1 in 17 and stay readable.
    expect(sanitizeUnknownForProviderOutput(`${"😀".repeat(8)}\u0000`)).toStartWith(
      "[redacted binary-like provider-output; length=9, nul=1, control=1, replacement=0;"
    );
    expect(sanitizeUnknownForProviderOutput(`${"😀".repeat(9)}\u0000`)).toBe(
      `${"😀".repeat(9)}\\u{0}`
    );
  });

  it("replaces lone surrogates with U+FFFD and counts them as replacements", () => {
    // Each half here is lone: a low after a low, a high before a high, a high before U+E000 (the
    // unit just past the low halves) and a high at the end of the text.
    expect(sanitizeUnknownForProviderOutput("\udc00\udc00\ud800\ud800\ue000\ud800")).toStartWith(
      "[redacted binary-like provider-output; length=6, nul=0, control=0, replacement=5;"
    );

    const sparse = `${"a".repeat(30)}\ud800${"b".repeat(30)}\udc00😀\ud83d`;
    expect(sanitizeUnknownForProviderOutput(sparse)).toBe(
      `${"a".repeat(30)}\ufffd${"b".repeat(30)}\ufffd😀\ufffd`
    );
  });

  it("preserves supported media payloads for attachment extraction", () => {
    const media = {
      type: "media",
      mediaType: "image/png",
      data: "a".repeat(20_000),
    };

    expect(sanitizeUnknownForProviderOutput(media)).toBe(media);
  });

  it("keeps unchanged tool output references", () => {
    const output = { ok: true, nested: ["still useful"] };

    expect(sanitizeUnknownForProviderOutput(output)).toBe(output);
  });

  it("does not coerce non-plain objects into records", () => {
    const date = new Date("2026-05-14T00:00:00Z");

    expect(sanitizeUnknownForProviderOutput(date)).toBe(date);
  });

  it("recursively sanitizes nested tool output strings", () => {
    const sanitized = sanitizeUnknownForProviderOutput({
      ok: false,
      error: "bad\u0000body",
      nested: [{ message: "still useful" }],
    });

    expect(typeof sanitized).toBe("object");
    expect(sanitized).not.toBeNull();
    const sanitizedRecord = sanitized as {
      ok?: unknown;
      error?: unknown;
      nested?: unknown;
    };
    expect(sanitizedRecord.ok).toBe(false);
    expect(sanitizedRecord.error).not.toBe("bad\u0000body");
    expect(sanitizedRecord.error).toEqual(expect.stringContaining("nul=1"));
    expect(sanitizedRecord.nested).toEqual([{ message: "still useful" }]);
  });
});
