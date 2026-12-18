// Property tests (tear pbt under bun test) of the text edit tools, file_edit_replace_string and
// file_edit_insert: an edit changes only the text it names, in the file's own line endings, and an
// edit they refuse changes nothing and says why. Each edit runs as a model's call does: the
// arguments through the tool's own input schema, then execute on a local runtime, and the file is
// read back from disk (the diff in the result never shows bytes it does not touch).
//
// The rules (fileEditTools.tearFixture.ts predicts them; ported from the fileEditTools oracle):
// - Every `\r\n`, `\r` and `\n` of the file and of the edit text is one line break, and an edit is
//   read on the file's LF text, so a needle never starts or ends inside a CRLF pair. New text gets
//   CRLF breaks when the file holds any CRLF, LF otherwise; every other byte keeps its spelling
//   (PR #1580; lone CR: Decision by the oracle program lead under delegation from Thomas Kosiewski,
//   GitHub ThomasK33, 2026-12-06).
// - replace_count (default 1; -1 = all): 1 and an anchor need exactly one place, where overlapping
//   copies (`aa` twice in `aaa`) and a mixed file's other spelling count as a second; 2 and more
//   take copies left to right without overlap and need count <= copies; 0, below -1 and an empty
//   old_string are refused by the schema (Decision by Thomas Kosiewski, 2026-12-05).
// - An insert lands immediately before or after its anchor's one place; into a missing or empty
//   file, no anchor writes exactly the content and an anchor is refused (the same Decision).
// - Only UTF-8 text is edited, a leading BOM stays, and a file that is not UTF-8 is refused
//   untouched (the same Decision). Files over 1 MiB are refused (fileCommon.ts MAX_FILE_SIZE).
// - Every refusal leaves the path's bytes, absence or directory ("EDIT FAILED - file was NOT
//   modified.") and is an error result whose error names the cause the model can act on (Decision
//   by the oracle program lead under delegation from Thomas Kosiewski, 2026-12-09).
// - For a needle missing only for its whitespace, the note names the 1-based start line of its
//   one near match and no line for zero or two (#2732); a needle of more than 200 tokens and a
//   search past its budget of 4 000 000 steps name no line (Decision by Thomas Kosiewski,
//   2026-12-06).
// - A schema refusal has an issue naming the field and the rule; every accepted argument object
//   and path state gives a result the tool's result schema accepts, never a throw.
// Limits (the oracle's): only the words that name a refusal's cause, a schema issue's field and
// rule, and the line a hint names are judged; the hint's histories hold no lone CR; only the local
// runtime is driven; UTF-16 files are not judged.
import { afterAll, expect } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { ToolExecutionOptions } from "ai";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createFileEditInsertTool } from "./file_edit_insert";
import { createFileEditReplaceStringTool } from "./file_edit_replace_string";
import {
  CONSTRUCTED,
  MAX_HINT_TOKENS,
  causeWords,
  historyGen,
  namedLines,
  predict,
  resolve,
  type History,
  type PlanFile,
} from "./fileEditTools.tearFixture";

const FILE_NAME = "edited.txt";
// Under coverage (as CI runs), the edit property takes 0.8 s alone, 0.9 s with 8 copies in
// parallel and 2.7 s pinned to one core shared with three busy loops; bun's 5 s default leaves
// under 2x that, so each property gets about 10x.
const TIMEOUT_MS = 30_000;
const CALL: ToolExecutionOptions<unknown> = {
  toolCallId: "tear",
  messages: [],
  context: undefined,
};
const TOOLS = {
  file_edit_replace_string: createFileEditReplaceStringTool,
  file_edit_insert: createFileEditInsertTool,
};
const root = mkdtempSync(path.join(os.tmpdir(), "tear-file-edit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let runs = 0;

type DiskState = { kind: "missing" } | { kind: "directory" } | { kind: "file"; bytes: string };
async function diskState(target: string): Promise<DiskState> {
  try {
    if ((await fs.stat(target)).isDirectory()) return { kind: "directory" };
    return { kind: "file", bytes: (await fs.readFile(target)).toString("latin1") };
  } catch {
    return { kind: "missing" };
  }
}
const stateOf = (file: PlanFile): DiskState =>
  file.kind === "missing" || file.kind === "directory" ? file : { kind: "file", bytes: file.bytes };
const shown = (state: DiskState) => JSON.stringify(state).slice(0, 300);

interface ResultData {
  success?: boolean;
  error?: string;
  note?: string;
  edits_applied?: number;
}

async function check(history: History): Promise<void> {
  const plan = resolve(history);
  const expected = predict(plan);
  const dir = path.join(root, `run-${runs++}`);
  await fs.mkdir(dir);
  try {
    const target = path.join(dir, FILE_NAME);
    if (plan.file.kind === "directory") await fs.mkdir(target);
    else if (plan.file.kind !== "missing")
      await fs.writeFile(target, Buffer.from(plan.file.bytes, "latin1"));
    const definition = TOOL_DEFINITIONS[plan.edit.tool];
    const parsed = definition.schema.safeParse({ path: FILE_NAME, ...plan.args });

    if (expected.verdict === "refused" && expected.refusal === "schema") {
      expect(parsed.success, "the schema refuses the arguments").toBe(false);
      const issues = parsed.success ? [] : parsed.error.issues;
      for (const rule of expected.rules)
        expect(
          issues.some(
            (issue) =>
              rule.fields.includes(String(issue.path[0])) &&
              rule.terms.every((term) => new RegExp(term, "u").test(issue.message))
          ),
          `an issue names ${rule.fields.join(" or ")} and its rule`
        ).toBe(true);
      return;
    }
    expect(parsed.success, "the schema accepts the arguments").toBe(true);
    if (!parsed.success) return;

    const tool = TOOLS[plan.edit.tool]({
      cwd: dir,
      runtime: new LocalRuntime(dir),
      sessionLocks: nodeSessionLocks,
      runtimeTempDir: dir,
    });
    const raw: unknown = await tool.execute?.(parsed.data, CALL);
    expect(
      definition.resultSchema.safeParse(raw).success,
      "the result schema accepts the result"
    ).toBe(true);
    const result = (raw ?? {}) as ResultData;
    const after = await diskState(target);

    if (expected.verdict === "accepted") {
      expect(result.success, `accepted: ${result.error ?? ""}`).toBe(true);
      expect(shown(after), "only the matched text changes").toBe(
        shown({ kind: "file", bytes: expected.bytes })
      );
      expect(after, "the file's bytes").toEqual({ kind: "file", bytes: expected.bytes });
      if (expected.editsApplied !== null)
        expect(result.edits_applied, "edits_applied counts the copies").toBe(expected.editsApplied);
      return;
    }
    // Refused by execute (or random bytes, refused or not): a refusal changes nothing and says why.
    if (expected.verdict === "refused") expect(result.success, "refused").toBe(false);
    if (result.success !== false) return;
    expect(after, "a refusal leaves the path as it was").toEqual(stateOf(plan.file));
    expect(typeof result.error === "string" && result.error.trim() !== "", "an error").toBe(true);
    if (expected.verdict !== "refused") return;
    const error = result.error ?? "";
    for (const word of causeWords(plan.edit, expected.refusal as Parameters<typeof causeWords>[1]))
      expect(
        new RegExp(word, "i").test(error),
        `the error names its cause (${expected.refusal}): ${word}`
      ).toBe(true);
    const near = expected.near;
    if (near === null) return;
    const line =
      near.tokens > MAX_HINT_TOKENS || near.gaveUp || near.line === null ? [] : [near.line];
    expect(namedLines(result.note), "the hint names the one near match's line, or none").toEqual(
      line
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

propTest(
  "an edit changes only the text it names, and a refused edit changes nothing and says why",
  { seed: 1, maxRuns: 300, timeout: TIMEOUT_MS },
  CONSTRUCTED.reduce(
    (prop, [, history]) => prop.example([history]),
    property(historyGen(), (history) => check(history))
  )
);

/** Hint histories: text files, and the whitespace of the needle reshaped more often. */
propTest(
  "a needle missing only for its whitespace names its one near match's line",
  { seed: 2, maxRuns: 150, timeout: TIMEOUT_MS },
  property(historyGen(6), (history) => check({ ...history, kind: "text" }))
);
