/**
 * What the provider-output sanitizer costs on tool output. Run: make bench BENCH=providerOutputSanitization
 * Compare: make bench-compare BENCH=providerOutputSanitization BASE=<ref> ROUNDS=5
 *
 * In-turn steps run the sanitizer over every tool result of the request on every step, so the
 * clean cases are the common cost and the binary-like case is the worst one a tool can hand it.
 */
import { bench, do_not_optimize, summary } from "mitata";
import { sanitizeUnknownForProviderOutput } from "@/common/utils/providerOutputSanitization";

const KB = 1024;
const MB = 1024 * KB;

/** Log lines of plain ASCII, repeated to `size` characters. */
function cleanLog(size: number): string {
  const line = "2026-12-08T09:00:00Z INFO worker 7 finished step 42 in 18 ms (cache hit)\n";
  return line.repeat(Math.ceil(size / line.length)).slice(0, size);
}

/** Bytes from a fixed-seed generator, read as Latin-1: what a binary body becomes. */
function binaryLike(size: number): string {
  let seed = 8309;
  const codes = new Array<number>(size);
  for (let index = 0; index < size; index += 1) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    codes[index] = seed >>> 24;
  }
  let text = "";
  for (let start = 0; start < size; start += 8192) {
    text += String.fromCharCode(...codes.slice(start, start + 8192));
  }
  return text;
}

/** A `git diff --color` hunk (SGR colors, one erase-line sequence), repeated to `size`. */
function coloredDiff(size: number): string {
  const hunk =
    "\u001b[1mdiff --git a/src/app.ts b/src/app.ts\u001b[m\n" +
    "\u001b[36m@@ -10,7 +10,7 @@\u001b[m export function run() {\n" +
    "   const config = load();\n" +
    "\u001b[31m-  return start(config);\u001b[m\n" +
    "\u001b[32m+  return start(config, { retries: 3 });\u001b[m\u001b[K\n" +
    "   }\n";
  return hunk.repeat(Math.ceil(size / hunk.length)).slice(0, size);
}

const CLEAN_32KB = cleanLog(32 * KB);
const CLEAN_5MB = cleanLog(5 * MB);
const BINARY_LIKE_5MB = binaryLike(5 * MB);
const COLORED_DIFF_1MB = coloredDiff(MB);
// One NUL in a clean log: the text stays readable, with the NUL escaped in place.
const ONE_NUL_5MB = `${cleanLog(5 * MB - 1)}\u0000`;
// Every unit a control: a marker whose count and preview find something at every unit.
const ALL_CONTROLS_2MB = "\u0001".repeat(2 * MB);
// One in-turn step over 300 clean tool results of 16 KB each.
const CLEAN_STEP = Array.from({ length: 300 }, (_, index) => ({
  type: "text",
  text: cleanLog(16 * KB),
  index,
}));
const SMALL_RECORDS = Array.from({ length: 100_000 }, (_, index) => ({
  name: `file-${index}.ts`,
  size: index,
  ok: true,
}));

summary(() => {
  bench("clean 32 KB string", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(CLEAN_32KB));
  });
  bench("clean 5 MB string", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(CLEAN_5MB));
  });
  bench("binary-like 5 MB string", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(BINARY_LIKE_5MB));
  });
  bench("colored diff 1 MB", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(COLORED_DIFF_1MB));
  });
  bench("5 MB log with one NUL", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(ONE_NUL_5MB));
  });
  bench("2 MB of U+0001", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(ALL_CONTROLS_2MB));
  });
  bench("300 clean 16 KB results (one step)", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(CLEAN_STEP));
  });
  bench("100,000 small clean records", () => {
    do_not_optimize(sanitizeUnknownForProviderOutput(SMALL_RECORDS));
  });
});
