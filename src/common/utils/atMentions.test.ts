import { describe, expect, it } from "bun:test";

import { extractAtMentions, findAtMentionAtCursor } from "./atMentions";

describe("atMentions", () => {
  describe("extractAtMentions", () => {
    it("extracts basic @path mentions", () => {
      expect(extractAtMentions("see @src/foo.ts")).toEqual([
        {
          token: "src/foo.ts",
          path: "src/foo.ts",
        },
      ]);
    });

    it("strips trailing punctuation", () => {
      expect(extractAtMentions("see (@src/foo.ts), and @bar/baz.ts.")).toEqual([
        {
          token: "src/foo.ts",
          path: "src/foo.ts",
        },
        {
          token: "bar/baz.ts",
          path: "bar/baz.ts",
        },
      ]);
    });

    it("parses #L<start>-<end> ranges", () => {
      expect(extractAtMentions("check @src/foo.ts#L1-3")).toEqual([
        {
          token: "src/foo.ts#L1-3",
          path: "src/foo.ts",
          range: { startLine: 1, endLine: 3 },
        },
      ]);
    });

    it("records an error for unsupported fragments", () => {
      const mentions = extractAtMentions("check @src/foo.ts#anchor");
      expect(mentions).toHaveLength(1);
      expect(mentions[0]?.path).toBe("src/foo.ts");
      expect(mentions[0]?.range).toBeUndefined();
      expect(mentions[0]?.rangeError).toContain("expected #L<start>-<end>");
    });

    it("does not match email addresses", () => {
      expect(extractAtMentions("email foo@bar.com and see @src/foo.ts")).toEqual([
        {
          token: "src/foo.ts",
          path: "src/foo.ts",
        },
      ]);
    });

    it("splits mentions joined without a space, and keeps an @ inside a path", () => {
      const paths = extractAtMentions("@a.ts,@b.ts and @src/@types/x.d.ts").map((m) => m.path);
      expect(paths).toEqual(["a.ts", "b.ts", "src/@types/x.d.ts"]);
    });

    it("finds no mention in code, a URL or a non-ASCII email", () => {
      const text = "`@a.ts` https://x.com/@me josé@example.com\n```\n@b.ts\n```\nthen @c.ts";
      expect(extractAtMentions(text).map((m) => m.path)).toEqual(["c.ts"]);
    });

    it("strips Unicode punctuation and Markdown emphasis from a mention's end", () => {
      const tokens = extractAtMentions("**@a.ts** _@b.ts_ «@c.ts»。 ~~@d.ts~~").map((m) => m.token);
      expect(tokens).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    });

    it("reads #L<line> and #L<start>-L<end> as ranges", () => {
      expect(extractAtMentions("@a.ts#L10 @b.ts#l10-L20").map((m) => m.range)).toEqual([
        { startLine: 10, endLine: 10 },
        { startLine: 10, endLine: 20 },
      ]);
    });
  });

  describe("findAtMentionAtCursor", () => {
    it("finds the active mention at cursor", () => {
      const text = "see @src/fo";
      expect(findAtMentionAtCursor(text, text.length)).toEqual({
        startIndex: 4,
        endIndex: text.length,
        query: "src/fo",
      });
    });

    it("supports leading punctuation before @", () => {
      const text = "(@src/fo";
      expect(findAtMentionAtCursor(text, text.length)).toEqual({
        startIndex: 1,
        endIndex: text.length,
        query: "src/fo",
      });
    });

    it("ignores word@word patterns", () => {
      const text = "foo@bar";
      expect(findAtMentionAtCursor(text, text.length)).toBeNull();
    });

    it("ignores tokens that already contain a fragment (#...)", () => {
      const text = "@src/foo.ts#L1-3";
      expect(findAtMentionAtCursor(text, text.length)).toBeNull();
    });

    it("names the mention the backend finds when an @ follows a slash or a joined mention", () => {
      expect(findAtMentionAtCursor("@src/@ty", 8)).toEqual({
        startIndex: 0,
        endIndex: 8,
        query: "src/@ty",
      });
      expect(findAtMentionAtCursor("@a.ts,@src/fo", 13)).toEqual({
        startIndex: 6,
        endIndex: 13,
        query: "src/fo",
      });
    });

    it("excludes trailing punctuation from the match", () => {
      const text = "see @src/foo.ts,";
      expect(findAtMentionAtCursor(text, text.length)).toEqual({
        startIndex: 4,
        endIndex: 15,
        query: "src/foo.ts",
      });
    });
  });

  // A pasted message can run to hundreds of KB, and the composer scans it on every keystroke. A
  // scan whose work grows with the square of the length takes half a minute on these and fails
  // by the timeout; a linear one takes milliseconds.
  it(
    "scans a 300 KB message of letters, and one of many URLs and code spans",
    () => {
      const letters = "x".repeat(300_000);
      expect(extractAtMentions(letters)).toEqual([]);
      expect(findAtMentionAtCursor(letters, letters.length)).toBeNull();
      const spans = "`a` https://x.com/@me ".repeat(15_000) + "@a.ts";
      expect(extractAtMentions(spans)).toEqual([{ token: "a.ts", path: "a.ts" }]);
    },
    { timeout: 5_000 }
  );
});
