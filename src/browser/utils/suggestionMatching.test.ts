import { describe, expect, test } from "bun:test";
import { matchesNameBySegmentPrefix, matchesTextByWordPrefix } from "./suggestionMatching";

describe("matchesNameBySegmentPrefix", () => {
  test("matches empty and whitespace-only partials", () => {
    expect(matchesNameBySegmentPrefix("deep-review", "")).toBe(true);
    expect(matchesNameBySegmentPrefix("deep-review", "   ")).toBe(true);
  });

  test("matches full-name prefixes case-insensitively", () => {
    expect(matchesNameBySegmentPrefix("deep-review", "DEEP-R")).toBe(true);
  });

  test("matches hyphen-delimited segment prefixes", () => {
    expect(matchesNameBySegmentPrefix("code-simplifier", "simpl")).toBe(true);
    expect(matchesNameBySegmentPrefix("deep-review", "review")).toBe(true);
  });

  test("does not match substring-only partials", () => {
    expect(matchesNameBySegmentPrefix("deep-review", "view")).toBe(false);
  });
});

describe("matchesTextByWordPrefix", () => {
  test("matches a word prefix case-insensitively", () => {
    expect(matchesTextByWordPrefix("Upload Screenshots to GitHub", "SCREEN")).toBe(true);
    expect(matchesTextByWordPrefix("Übersicht der Änderungen", "änd")).toBe(true);
  });

  test("requires every word of the partial", () => {
    expect(matchesTextByWordPrefix("Upload screenshots", "upload-screenshot")).toBe(true);
    expect(matchesTextByWordPrefix("Upload files", "upload-screenshot")).toBe(false);
  });

  test("does not match inside a word", () => {
    expect(matchesTextByWordPrefix("Takes screenshots", "shots")).toBe(false);
  });

  test("matches nothing without text or partial words", () => {
    expect(matchesTextByWordPrefix(undefined, "upload")).toBe(false);
    expect(matchesTextByWordPrefix("Upload files", "")).toBe(false);
    expect(matchesTextByWordPrefix("Upload files", "--")).toBe(false);
  });
});
