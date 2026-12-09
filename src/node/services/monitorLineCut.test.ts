import { expect, test } from "bun:test";

import { cutLine, lineHead } from "./monitorLineCut";

test("a cut line keeps its start and differs from a whole line of that start; cutting again changes nothing", () => {
  const whole = "x".repeat(10);
  const long = `${whole}y`;

  expect(cutLine(whole, 10)).toBe(whole);
  expect(cutLine(long, 10).startsWith(whole)).toBe(true);
  expect(cutLine(long, 10)).not.toBe(whole);
  expect(cutLine(cutLine(long, 10), 10)).toBe(cutLine(long, 10));
});

test("a cut never splits a character in two, and cutting again keeps the same head", () => {
  const maxChars = 4096;
  // The emoji's two UTF-16 units straddle the limit: units maxChars-1 and maxChars.
  const line = `${"x".repeat(maxChars - 1)}😀 and more`;
  const hasLoneSurrogate = (text: string) => /\p{Surrogate}/u.test(text);

  const cut = cutLine(line, maxChars);

  expect(hasLoneSurrogate(cut)).toBe(false);
  expect(cut.startsWith(`${"x".repeat(maxChars - 1)}😀`)).toBe(true);
  expect(hasLoneSurrogate(lineHead(line, maxChars))).toBe(false);
  expect(cutLine(cut, maxChars)).toBe(cut);
  // A cut line that later grows (an incomplete line buffer) still yields the same head.
  expect(lineHead(`${cut} tail`, maxChars)).toBe(lineHead(line, maxChars));
});
