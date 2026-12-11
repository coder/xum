import { tool, type FlexibleSchema } from "ai";
import { clockOf, nodeClock } from "@/node/utils/hostClock";
import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import assert from "node:assert/strict";
// NOTE: We avoid readline; consume Web Streams directly to prevent race conditions
import * as path from "path";
import {
  BASH_HARD_MAX_LINES,
  BASH_MAX_LINE_BYTES,
  BASH_MAX_TOTAL_BYTES,
  BASH_MAX_FILE_BYTES,
  BASH_TRUNCATE_MAX_TOTAL_BYTES,
  BASH_TRUNCATE_MAX_FILE_BYTES,
  BASH_ONLY_LOG_MAX_BYTES,
  BASH_ONLY_LOG_MAX_LINES,
} from "@/common/constants/toolLimits";
import { NON_INTERACTIVE_ENV_VARS } from "@/common/constants/env";
import { SERVER_AUTH_TOKEN_ENV_NAMES } from "@/common/constants/xumToolBridge";
import type { BashCallBridge } from "@/node/services/xumToolBridge/xumToolBridgeService";
import { shellQuote } from "@/common/utils/shell";
import { MAX_TIMER_DELAY_MS } from "@/constants/timers";
import { EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";

import type { BashOutputEvent, EndedBridgeCallRecord } from "@/common/types/stream";
import type { ProjectRef } from "@/common/types/workspace";
import type { BashToolArgs, BashToolResult } from "@/common/types/tools";
import { bashForegroundDeadlineSecs, bashStartsInBackground } from "@/common/utils/tools/bashInput";
import { describeReceivedCommandLine } from "@/common/utils/tools/bashCommandAlias";
import { resolveBashDisplayName } from "@/common/utils/tools/bashDisplayName";
import type { BashVariant, ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import {
  BASH_ONLY_BASH_DESCRIPTION,
  BASH_ONLY_WAIT_ADVICE,
  BashInternalArgsSchema,
  TOOL_DEFINITIONS,
} from "@/common/utils/tools/toolDefinitions";
import { toBashTaskId } from "./taskId";
import {
  backgroundOutputLogPath,
  migrateToBackground,
} from "@/node/services/backgroundProcessExecutor";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { getToolEnvPath } from "@/node/services/hooks";
import {
  isLocalBaseRuntime,
  type ExecOptions,
  type ExecProcessGroup,
} from "@/node/runtime/Runtime";
import { mergeSecretsOverXumEnv } from "@/node/runtime/runtimeScratchDir";
import {
  combineGitNoRepoAutomationEnvs,
  gitHooksAllowed,
  gitNoRepoAutomationEnv,
  gitNoRepoAutomationEnvForLocalRepo,
  gitNoRepoAutomationEnvForRuntimeRepo,
  LOCAL_DISCOVERY_AUTOMATION_ERROR,
} from "@/node/utils/gitNoHooksEnv";
import { getErrorMessage } from "@/common/utils/errors";
import { emitChatEventBestEffort } from "./toolUtils";
import {
  confinedBySandbox,
  requestSandboxApproval,
  SANDBOX_APPROVAL_DENIED,
  sandboxExecOptions,
  withSandboxDenials,
} from "./bashSandbox";
import { skillFileBashHint } from "./skillFileHint";
import { BashOutputRecord, bashOutputDir, safeOutputText, saveBashOutputLog } from "./bashOutput";
import { withResultCalls } from "./bashResultCalls";
import type { BackgroundProcessMonitorConfig } from "@/node/services/backgroundProcessManager";

const CAT_FILE_READ_NOTICE =
  "Use the `file_read` tool to read files instead of `cat`, `rg`, or `grep`: bash shows no output past its limits, and file_read supports offset/limit paging.";

/**
 * Built at module level so the closure captures only the controller, not the tool's execute
 * scope: a migrated record outlives the turn, and that scope holds the ToolConfiguration.
 */
function abortOnKill(controller: AbortController): () => void {
  return () => controller.abort();
}

function prependToolNote(existing: string | undefined, extra: string): string {
  if (!existing) {
    return extra;
  }

  return `${extra}\n\n${existing}`;
}

function isCatToken(token: string): boolean {
  const normalized = token.trim().startsWith("\\") ? token.trim().slice(1) : token.trim();
  return normalized === "cat";
}

function getCatCommandTokenIndex(tokens: string[]): number | null {
  if (tokens.length === 0) {
    return null;
  }

  if (isCatToken(tokens[0])) {
    return 0;
  }

  if (tokens[0] === "command" && tokens[1] && isCatToken(tokens[1])) {
    return 1;
  }

  // Handle common patterns like: sudo cat file, sudo -n cat file, sudo -u user cat file
  if (tokens[0] === "sudo") {
    for (let i = 1; i < tokens.length && i < 8; i++) {
      if (isCatToken(tokens[i])) {
        return i;
      }
    }
  }

  return null;
}

function detectCatFileRead(script: string): boolean {
  // Fast-path: avoid doing any work if "cat" doesn't appear at all.
  if (!script.includes("cat")) {
    return false;
  }

  // Split on common statement separators and pipelines.
  // Note: this is intentionally not a full shell parser; we aim to catch the common
  // "cat <path>" pattern without false positives like "echo foo | cat".
  const segments = script.split(/\n|&&|\|\||;|\|/);

  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const catIndex = getCatCommandTokenIndex(tokens);
    if (catIndex === null) continue;

    const args = tokens.slice(catIndex + 1);
    if (args.length === 0) continue; // "cat" (stdin passthrough)

    // Ignore heredocs / here-strings (not a file read).
    if (args.some((t) => t.startsWith("<<") || t.startsWith("<<<"))) {
      continue;
    }

    let expectInputFile = false;
    let skipNextOutputTarget = false;

    for (const token of args) {
      if (expectInputFile) {
        expectInputFile = false;
        if (token !== "-" && token.length > 0) {
          return true;
        }
        continue;
      }

      if (skipNextOutputTarget) {
        skipNextOutputTarget = false;
        continue;
      }

      // Input redirection: cat < file OR cat <file
      if (token === "<" || token === "0<") {
        expectInputFile = true;
        continue;
      }
      const inputMatch = /^(?:0)?<(.+)$/.exec(token);
      if (inputMatch && !token.startsWith("<<") && !token.startsWith("<<<")) {
        const inputFile = inputMatch[1];
        if (inputFile !== "-" && inputFile.length > 0) {
          return true;
        }
        continue;
      }

      // Output redirection: ignore output targets (doesn't indicate reading a file).
      if (
        token === ">" ||
        token === ">>" ||
        token === "1>" ||
        token === "1>>" ||
        token === "2>" ||
        token === "2>>" ||
        token === "&>" ||
        token === "&>>"
      ) {
        skipNextOutputTarget = true;
        continue;
      }

      // Output redirection with attached target (e.g. ">out", "2>/dev/null", "2>&1")
      if (/^(?:\d+|&)?>>?/.test(token)) {
        continue;
      }

      // Flags and stdin
      if (token === "-" || token.startsWith("-")) {
        continue;
      }

      // Remaining non-flag tokens look like file operands (e.g. "cat file").
      return true;
    }
  }

  return false;
}

type SearchCommand = "rg" | "grep";

function stripOuterQuotes(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length < 2) {
    return trimmed;
  }

  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function isMatchAllSearchPattern(pattern: string): boolean {
  // Intentionally narrow: we only want to warn on obvious whole-file dump patterns
  // (avoid warning on normal search).
  const normalized = pattern.trim();
  return normalized === "" || normalized === "^" || normalized === ".*";
}

function isRipgrepToken(token: string): boolean {
  const trimmed = token.trim();
  const normalized = trimmed.startsWith("\\") ? trimmed.slice(1) : trimmed;
  return normalized === "rg";
}

function isGrepToken(token: string): boolean {
  const trimmed = token.trim();
  const normalized = trimmed.startsWith("\\") ? trimmed.slice(1) : trimmed;
  return normalized === "grep";
}

function getRipgrepCommandTokenIndex(tokens: string[]): number | null {
  if (tokens.length === 0) {
    return null;
  }

  if (isRipgrepToken(tokens[0])) {
    return 0;
  }

  if (tokens[0] === "command" && tokens[1] && isRipgrepToken(tokens[1])) {
    return 1;
  }

  // Handle common patterns like: sudo rg file, sudo -n rg file, sudo -u user rg file
  if (tokens[0] === "sudo") {
    for (let i = 1; i < tokens.length && i < 8; i++) {
      if (isRipgrepToken(tokens[i])) {
        return i;
      }
    }
  }

  return null;
}

function getGrepCommandTokenIndex(tokens: string[]): number | null {
  if (tokens.length === 0) {
    return null;
  }

  if (isGrepToken(tokens[0])) {
    return 0;
  }

  if (tokens[0] === "command" && tokens[1] && isGrepToken(tokens[1])) {
    return 1;
  }

  // Handle common patterns like: sudo grep file, sudo -n grep file, sudo -u user grep file
  if (tokens[0] === "sudo") {
    for (let i = 1; i < tokens.length && i < 8; i++) {
      if (isGrepToken(tokens[i])) {
        return i;
      }
    }
  }

  return null;
}

function parseSearchCommandArgs(
  command: SearchCommand,
  args: string[]
): { pattern: string | null; tokensAfterPattern: string[] } {
  let pattern: string | null = null;
  const tokensAfterPattern: string[] = [];
  let afterDoubleDash = false;

  const rgConsumesNextArg = new Set([
    "-g",
    "--glob",
    "--iglob",
    "-t",
    "--type",
    "--type-add",
    "--type-clear",
  ]);
  const grepConsumesNextArg = new Set([
    "-f",
    "--file",
    "--include",
    "--exclude",
    "--exclude-dir",
    "-m",
    "--max-count",
    "-A",
    "-B",
    "-C",
  ]);

  for (let i = 0; i < args.length; i++) {
    const token = args[i];

    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (pattern === null) {
      const isFlag = !afterDoubleDash && token.startsWith("-");
      if (isFlag) {
        const patternFlagInline =
          command === "rg" && token.startsWith("--regexp=")
            ? token.slice("--regexp=".length)
            : command === "grep" && token.startsWith("--regexp=")
              ? token.slice("--regexp=".length)
              : null;

        if (patternFlagInline !== null) {
          pattern = patternFlagInline;
          continue;
        }

        const isExplicitPatternFlag =
          (command === "rg" && (token === "-e" || token === "--regexp")) ||
          (command === "grep" && token === "-e");

        if (isExplicitPatternFlag) {
          const nextToken = args[i + 1];
          if (nextToken !== undefined) {
            pattern = nextToken;
            i++;
          }
          continue;
        }

        // Support the compact form: -ePATTERN
        if (token.startsWith("-e") && token.length > 2) {
          pattern = token.slice(2);
          continue;
        }

        const consumesNextArg =
          (command === "rg" && rgConsumesNextArg.has(token)) ||
          (command === "grep" && grepConsumesNextArg.has(token));
        if (consumesNextArg) {
          i++; // skip the flag value
          continue;
        }

        continue; // other flags
      }

      pattern = token;
      continue;
    }

    tokensAfterPattern.push(token);
  }

  return { pattern, tokensAfterPattern };
}

function hasFileReadTargetToken(tokensAfterPattern: string[]): boolean {
  let expectInputFile = false;
  let skipNextOutputTarget = false;

  for (const token of tokensAfterPattern) {
    if (expectInputFile) {
      expectInputFile = false;
      if (token !== "-" && token.length > 0) {
        return true;
      }
      continue;
    }

    if (skipNextOutputTarget) {
      skipNextOutputTarget = false;
      continue;
    }

    // Input redirection: ... < file OR ... <file
    if (token === "<" || token === "0<") {
      expectInputFile = true;
      continue;
    }
    const inputMatch = /^(?:0)?<(.+)$/.exec(token);
    if (inputMatch && !token.startsWith("<<") && !token.startsWith("<<<")) {
      const inputFile = inputMatch[1];
      if (inputFile !== "-" && inputFile.length > 0) {
        return true;
      }
      continue;
    }

    // Output redirection: ignore output targets.
    if (
      token === ">" ||
      token === ">>" ||
      token === "1>" ||
      token === "1>>" ||
      token === "2>" ||
      token === "2>>" ||
      token === "&>" ||
      token === "&>>"
    ) {
      skipNextOutputTarget = true;
      continue;
    }

    // Output redirection with attached target (e.g. ">out", "2>/dev/null", "2>&1")
    if (/^(?:\d+|&)?>>?/.test(token)) {
      continue;
    }

    // Flags and stdin
    if (token === "-" || token === "--" || token.startsWith("-")) {
      continue;
    }

    // Remaining non-flag tokens look like file/path operands.
    return true;
  }

  return false;
}

function detectRipgrepFileDump(script: string): boolean {
  // Fast-path: avoid doing any work if "rg" doesn't appear at all.
  if (!script.includes("rg")) {
    return false;
  }

  const segments = script.split(/\n|&&|\|\||;|\|/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const rgIndex = getRipgrepCommandTokenIndex(tokens);
    if (rgIndex === null) continue;

    const args = tokens.slice(rgIndex + 1);
    if (args.length === 0) continue;

    // Ignore heredocs / here-strings (not a file read).
    if (args.some((t) => t.startsWith("<<") || t.startsWith("<<<"))) {
      continue;
    }

    const { pattern, tokensAfterPattern } = parseSearchCommandArgs("rg", args);
    if (!pattern) continue;

    if (!isMatchAllSearchPattern(stripOuterQuotes(pattern))) {
      continue;
    }

    if (hasFileReadTargetToken(tokensAfterPattern)) {
      return true;
    }
  }

  return false;
}

function detectGrepFileDump(script: string): boolean {
  // Fast-path: avoid doing any work if "grep" doesn't appear at all.
  if (!script.includes("grep")) {
    return false;
  }

  const segments = script.split(/\n|&&|\|\||;|\|/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const grepIndex = getGrepCommandTokenIndex(tokens);
    if (grepIndex === null) continue;

    const args = tokens.slice(grepIndex + 1);
    if (args.length === 0) continue;

    // Ignore heredocs / here-strings (not a file read).
    if (args.some((t) => t.startsWith("<<") || t.startsWith("<<<"))) {
      continue;
    }

    const { pattern, tokensAfterPattern } = parseSearchCommandArgs("grep", args);
    if (!pattern) continue;

    if (!isMatchAllSearchPattern(stripOuterQuotes(pattern))) {
      continue;
    }

    if (hasFileReadTargetToken(tokensAfterPattern)) {
      return true;
    }
  }

  return false;
}

type BashToolForegroundResult = Exclude<BashToolResult, { backgroundProcessId: string }>;

function isForegroundBashToolResult(result: BashToolResult): result is BashToolForegroundResult {
  return !("backgroundProcessId" in result);
}

function addNoticeToBashToolResult(
  result: BashToolResult,
  notice: string | undefined
): BashToolResult {
  if (!notice || !isForegroundBashToolResult(result)) {
    return result;
  }

  return {
    ...result,
    note: prependToolNote(result.note, notice),
  };
}

/**
 * Validates bash script input for common issues
 * Returns error result if validation fails, null if valid
 */
function validateScript(script: string): BashToolResult | null {
  // Check for empty script
  if (!script || script.trim().length === 0) {
    return {
      success: false,
      error: "Script parameter is empty. This likely indicates a malformed tool call.",
      exitCode: -1,
      wall_duration_ms: 0,
    };
  }

  const interactiveError = rejectInteractiveTui(script);
  if (interactiveError) return interactiveError;

  return null; // Valid
}

// Programs that wait for a terminal when stdout is a pipe and stdin is closed, as in this tool.
// Probed on macOS: these hang until the timeout; nano, less, more, man and ed exit at once, so
// they are not listed.
const INTERACTIVE_TUI_PROGRAMS = new Set(["vi", "vim", "view", "vimdiff", "nvim", "top", "htop"]);
// A path names one of those programs only in a system bin directory: a project's own `./top`
// or `bin/view` can be anything.
const SYSTEM_BIN_DIRS = new Set(["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]);
// Pipes, redirects, lists, subshells and expansions make the script more than a bare TUI launch.
const SHELL_COMPOSITION_CHARS = /[|&;<>()$`\n]/;
// Quoted and backslash-escaped text is literal to bash, so it composes nothing: `vim 'a&b'` still
// launches Vim. Double quotes keep `$` and backticks live, but those only build an argument.
const SHELL_LITERAL_TEXT = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;

function isInteractiveTuiProgram(program: string): boolean {
  if (!INTERACTIVE_TUI_PROGRAMS.has(path.posix.basename(program))) return false;
  return !program.includes("/") || SYSTEM_BIN_DIRS.has(path.posix.dirname(program));
}

/**
 * Models that mistake bash for another tool send `view <file>` (Vim) and wait the whole
 * timeout for nothing. Reject only a bare launch: any flag (`top -l 1`, `vim -es`) or `+cmd`
 * argument, or any shell composition outside quotes, may make the program exit on its own.
 */
function rejectInteractiveTui(script: string): BashToolResult | null {
  const trimmed = script.trim();
  if (SHELL_COMPOSITION_CHARS.test(trimmed.replace(SHELL_LITERAL_TEXT, ""))) return null;
  const [program, ...args] = trimmed.split(/\s+/);
  if (!isInteractiveTuiProgram(program)) return null;
  if (args.some((arg) => arg.startsWith("-") || arg.startsWith("+"))) return null;
  return {
    success: false,
    error:
      `${describeReceivedCommandLine("script", trimmed)} starts an interactive program that waits for a terminal; ` +
      "bash has no terminal, so it would hang until the timeout. " +
      "To read a file, call file_read; for /memories paths, call the memory tool; otherwise run a non-interactive command line.",
    exitCode: -1,
    wall_duration_ms: 0,
  };
}

/**
 * Rewrite cmd.exe-style null-device redirects (e.g. `>nul`, `2>nul`) into `/dev/null`.
 *
 * Why: mux executes commands via bash (Git Bash on Windows). In bash, `nul` is a normal filename,
 * so scripts that try to discard output with `>nul` end up creating a file named `nul` in the
 * workspace root.
 *
 * This is intentionally narrow: only the *redirection target token* `nul`/`NUL` (optionally quoted,
 * optionally with a trailing `:`) is rewritten.
 */
function rewriteWindowsNullRedirects(script: string): { script: string; didRewrite: boolean } {
  let didRewrite = false;

  let inSingleQuote = false;
  let inDoubleQuote = false;

  const isEscaped = (index: number): boolean => {
    // Count consecutive backslashes immediately preceding `index`.
    let backslashes = 0;
    for (let i = index - 1; i >= 0 && script[i] === "\\"; i--) {
      backslashes++;
    }
    return backslashes % 2 === 1;
  };

  let out = "";
  let i = 0;

  while (i < script.length) {
    const ch = script[i];

    // Track basic quoting to avoid rewriting inside strings.
    if (!inDoubleQuote && ch === "'" && !isEscaped(i)) {
      inSingleQuote = !inSingleQuote;
      out += ch;
      i++;
      continue;
    }

    if (!inSingleQuote && ch === '"' && !isEscaped(i)) {
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      i++;
      continue;
    }

    // Only rewrite when not inside quotes.
    if (!inSingleQuote && !inDoubleQuote) {
      // Skip escaped operators like `\>nul`.
      if (ch === ">" && isEscaped(i)) {
        out += ch;
        i++;
        continue;
      }

      // Parse an output redirection operator at `i`:
      //   >, >>, 1>, 2>>, &>, etc.
      const redirectStart = i;
      let redirectPos = i;

      // Optional fd specifier (digits) or `&`.
      if (script[redirectPos] === "&") {
        redirectPos++;
      } else if (/[0-9]/.test(script[redirectPos] ?? "")) {
        const fdStart = redirectPos;
        while (/[0-9]/.test(script[redirectPos] ?? "")) {
          redirectPos++;
        }

        // If the digits aren't directly followed by `>`, this isn't a redirection.
        if (script[redirectPos] !== ">") {
          redirectPos = fdStart;
        }
      }

      if (script[redirectPos] === ">" && !isEscaped(redirectPos)) {
        // Read `>` or `>>`.
        redirectPos++;
        if (script[redirectPos] === ">") {
          redirectPos++;
        }

        // Consume whitespace after the operator.
        let targetStart = redirectPos;
        while (targetStart < script.length && /\s/.test(script[targetStart] ?? "")) {
          targetStart++;
        }

        // Parse target token (quoted or unquoted).
        if (targetStart < script.length) {
          const quote = script[targetStart];
          let token: string | null = null;
          let tokenEnd = targetStart;

          if (quote === "'" || quote === '"') {
            const quotedStart = targetStart + 1;
            tokenEnd = quotedStart;

            while (tokenEnd < script.length) {
              const c = script[tokenEnd];
              if (c === quote && !(quote === '"' && isEscaped(tokenEnd))) {
                break;
              }
              tokenEnd++;
            }

            if (tokenEnd < script.length && script[tokenEnd] === quote) {
              token = script.slice(quotedStart, tokenEnd);
              tokenEnd++; // include closing quote
            }
          } else {
            while (tokenEnd < script.length) {
              const c = script[tokenEnd];
              if (/\s/.test(c) || /[;&|()<>]/.test(c)) {
                break;
              }
              tokenEnd++;
            }

            token = script.slice(targetStart, tokenEnd);
          }

          const lower = token?.toLowerCase();
          if (lower === "nul" || lower === "nul:") {
            // Replace the token with /dev/null, preserving operator + whitespace.
            out += script.slice(redirectStart, targetStart) + "/dev/null";
            didRewrite = true;
            i = tokenEnd;
            continue;
          }
        }
      }
    }

    out += ch;
    i++;
  }

  return { script: out, didRewrite };
}

/**
 * A line ends at CRLF, LF or a lone CR (a progress bar redraws with CR). A CR that ends the text
 * is no line end yet: it may be the first half of a CRLF whose LF opens the next chunk.
 */
const LINE_END = /\r\n|\n|\r(?!$)/g;

/** A line's bytes (one Latin-1 character per byte) decoded as UTF-8, for the truncate policy. */
const decodedOutputText = (line: string): string => Buffer.from(line, "latin1").toString("utf8");

/** The output limits that passed: the first one, and the hard limit that stopped reading. */
interface OutputOverflow {
  reason: string;
  /** When set, the kept lines are only the ones before the line that passed this limit. */
  stopReason: string | undefined;
}

/** How a call reads its output: the text it keeps of each line, and the limits on the lines. */
interface OutputReading {
  lineText: (line: string) => string;
  limits: {
    maxLineBytes: number;
    maxFileBytes: number;
    maxTotalBytes: number;
    maxLines: number;
    /** A hard limit on the lines kept, like maxFileBytes on their bytes. */
    maxKeptLines: number;
  };
}

/**
 * The reading of each kind of call. A flat model call (tmpfile) keeps the model's text within
 * conservative limits. The truncate policy serves IPC callers that parse the output, so it keeps
 * it as decoded within generous limits. A bash-only call keeps the bytes, which its log saves and
 * BashOutputRecord shows, up to the log's size and line count: it has no display limit.
 */
const OUTPUT_READING: Record<"tmpfile" | "truncate" | "bashOnly", OutputReading> = {
  tmpfile: {
    lineText: safeOutputText,
    limits: {
      maxLineBytes: BASH_MAX_LINE_BYTES,
      maxFileBytes: BASH_MAX_FILE_BYTES,
      maxTotalBytes: BASH_MAX_TOTAL_BYTES,
      maxLines: BASH_HARD_MAX_LINES,
      maxKeptLines: Infinity,
    },
  },
  truncate: {
    lineText: decodedOutputText,
    limits: {
      maxLineBytes: Infinity,
      maxFileBytes: BASH_TRUNCATE_MAX_FILE_BYTES,
      maxTotalBytes: BASH_TRUNCATE_MAX_TOTAL_BYTES,
      maxLines: Infinity,
      maxKeptLines: Infinity,
    },
  },
  bashOnly: {
    lineText: (line) => line,
    limits: {
      maxLineBytes: Infinity,
      maxFileBytes: BASH_ONLY_LOG_MAX_BYTES,
      maxTotalBytes: Infinity,
      maxLines: Infinity,
      maxKeptLines: BASH_ONLY_LOG_MAX_LINES,
    },
  },
};

/** Where the line handler keeps its lines: an array, or a bash-only call's BashOutputRecord. */
interface LineSink {
  push(line: string): unknown;
  readonly length: number;
}

/** What the stream readers hand their lines to. */
interface LineHandler {
  /**
   * Takes one line, as its bytes (one Latin-1 character per byte), and the byte count of its line
   * end (0 when its stream ended without one).
   */
  add: (line: string, endBytes: number) => void;
  /** Whether a line of this many bytes, before its line end, passes a hard limit. */
  passesHardLimit: (lineBytes: number) => boolean;
  /** Aborted when a hard limit stops reading, so the reader of every stream stops. */
  stopSignal: AbortSignal;
  overflow: () => OutputOverflow | undefined;
}

/**
 * Creates the line handler that enforces the output limits for both stdout and stderr. It counts
 * raw bytes as written, line ends included, and a limit passes only when exceeded: exactly
 * maxLines lines or maxTotalBytes bytes fit, as the tool description says ("over"). Past a display
 * limit the output goes to a file instead, so the handler keeps collecting. A line over
 * maxLineBytes, or one that takes the total over maxFileBytes, is a hard limit: reading stops
 * before that line is kept.
 */
function createLineHandler(
  lines: LineSink,
  { lineText, limits }: OutputReading,
  onHardLimit: () => void
): LineHandler {
  let totalBytes = 0;
  let reason: string | undefined;
  let stopReason: string | undefined;
  const stop = new AbortController();
  const hardLimitReason = (lineBytes: number, bytesAfterLine: number): string | undefined => {
    if (lineBytes > limits.maxLineBytes) {
      return `Line ${lines.length + 1} exceeded per-line limit: ${lineBytes} bytes > ${limits.maxLineBytes} bytes`;
    }
    if (bytesAfterLine > limits.maxFileBytes) {
      return `Total output would exceed file preservation limit: ${bytesAfterLine} bytes > ${limits.maxFileBytes} bytes (at line ${lines.length + 1})`;
    }
    if (lines.length >= limits.maxKeptLines) {
      return `Line count would exceed the log limit: ${limits.maxKeptLines} lines`;
    }
    return undefined;
  };
  const displayLimitReason = (): string | undefined => {
    if (totalBytes > limits.maxTotalBytes) {
      return `Total output exceeded display limit: ${totalBytes} bytes > ${limits.maxTotalBytes} bytes (at line ${lines.length})`;
    }
    if (lines.length > limits.maxLines) {
      return `Line count exceeded display limit: ${lines.length} lines > ${limits.maxLines} lines`;
    }
    return undefined;
  };
  return {
    add: (line, endBytes) => {
      // After a hard stop the readers still hand over the rest of the chunks they read and their
      // open lines; none of it is kept.
      if (stopReason !== undefined) return;
      const bytesAfterLine = totalBytes + line.length + endBytes;
      stopReason = hardLimitReason(line.length, bytesAfterLine);
      if (stopReason !== undefined) {
        reason ??= stopReason;
        stop.abort();
        onHardLimit();
        return;
      }
      lines.push(lineText(line));
      totalBytes = bytesAfterLine;
      reason ??= displayLimitReason();
    },
    passesHardLimit: (lineBytes) =>
      hardLimitReason(lineBytes, totalBytes + lineBytes) !== undefined,
    stopSignal: stop.signal,
    overflow: () => (reason === undefined ? undefined : { reason, stopReason }),
  };
}

/** The reads consumeOutputStream makes of one output stream. */
interface ChunkReader {
  read: () => Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }>;
  cancel: () => Promise<void>;
}

/**
 * Reads one output stream into lines for the handler. An open line that already passes a hard
 * limit stops reading at once, so output that never ends a line cannot grow without bound.
 */
async function consumeOutputStream(reader: ChunkReader, handler: LineHandler): Promise<void> {
  // A hard limit on either stream cancels this reader, even while its read waits on the
  // command's next write, and a cancelled reader's next read is the end: reading stops where the
  // note says, and the closed stream stops the command at its next write.
  handler.stopSignal.addEventListener("abort", () => {
    reader.cancel().catch(() => undefined);
  });
  const splitter = new LineSplitter(handler);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      splitter.finish();
      return;
    }
    splitter.take(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1"));
  }
}

/**
 * Splits a stream's text (its bytes, one Latin-1 character per byte) into lines for the handler.
 * The line not ended yet is kept as the parts each chunk brought, so a long line is joined once
 * and not scanned again with each chunk. An open line that already passes a hard limit goes to
 * the handler at once, so output that never ends a line cannot grow without bound.
 */
class LineSplitter {
  private readonly open: string[] = [];
  private openBytes = 0;
  // Whether a CR ended the last chunk: the LF that may open the next one makes it a CRLF.
  private heldCR = false;

  constructor(private readonly handler: LineHandler) {}

  take(chunk: string): void {
    if (chunk === "") return;
    const text = this.heldCR ? this.takeHeldCR(chunk) : chunk;
    let start = 0;
    for (const end of text.matchAll(LINE_END)) {
      this.addOpen(text.slice(start, end.index));
      this.endOpenLine(end[0].length);
      start = end.index + end[0].length;
    }
    this.heldCR = text.endsWith("\r");
    this.addOpen(text.slice(start, this.heldCR ? -1 : undefined));
    if (this.handler.passesHardLimit(this.openBytes)) this.handler.add(this.open.join(""), 0);
  }

  /** At the end, a CR that a next chunk could have joined to an LF ends the last line. */
  finish(): void {
    if (this.heldCR) this.endOpenLine(1);
    else if (this.openBytes > 0) this.endOpenLine(0);
  }

  private takeHeldCR(text: string): string {
    this.heldCR = false;
    const crlf = text.startsWith("\n");
    this.endOpenLine(crlf ? 2 : 1);
    return crlf ? text.slice(1) : text;
  }

  private addOpen(part: string): void {
    if (part === "") return;
    this.open.push(part);
    this.openBytes += part.length;
  }

  private endOpenLine(endBytes: number): void {
    this.handler.add(this.open.join(""), endBytes);
    this.open.length = 0;
    this.openBytes = 0;
  }
}

/**
 * What the file limit does to a command that is still running; returns whether it stopped it.
 *
 * The truncate policy returns the output it kept as a success, so it stops the command itself
 * (#6732). Cancelling the output streams alone does not stop it reliably: the child's stdout is a
 * Unix socket, and closing one that still holds unread data gives the writer ECONNRESET, not
 * SIGPIPE. The command then exits with its own error status (perl: 1), which says nothing about
 * the command, so the old code reported that cut as a failure. The tmpfile policy keeps the
 * command's status, whatever the closed streams make it, and its note says the command may have
 * been cut short.
 */
const AT_FILE_LIMIT: Record<
  "tmpfile" | "truncate",
  (running: boolean, stop: () => void) => boolean
> = {
  truncate: (running, stop) => {
    if (running) stop();
    return running;
  },
  tmpfile: () => false,
};

/**
 * The result when the truncate policy stopped the command at the file limit: the lines it kept,
 * as a success, since the status is ours (#6732).
 */
function stoppedAtFileLimitResult(
  lines: readonly string[],
  overflow: OutputOverflow | undefined,
  wall_duration_ms: number
): BashToolResult {
  return {
    success: true,
    output: lines.join("\n"),
    exitCode: 0,
    wall_duration_ms,
    truncated: { reason: overflow?.stopReason ?? "unknown reason", totalLines: lines.length },
  };
}

/**
 * The result when waiting for the command failed (a stream read or the exit status rejected).
 * A user abort wins. Then our own stop at the file limit: it can make a read or the exit status
 * fail (a RemoteRuntime child that errors after the kill), which says nothing about the command,
 * so the result stays the truncated success (#6873). Otherwise the failure itself.
 */
function failedWaitResult(
  err: unknown,
  state: {
    aborted: boolean;
    stoppedAtFileLimit: boolean;
    lines: string[];
    overflow: OutputOverflow | undefined;
    wall_duration_ms: number;
  }
): BashToolResult {
  if (state.aborted) {
    return {
      success: false,
      error: "Command execution was aborted",
      exitCode: -1,
      wall_duration_ms: state.wall_duration_ms,
    };
  }
  if (state.stoppedAtFileLimit) {
    return stoppedAtFileLimitResult(state.lines, state.overflow, state.wall_duration_ms);
  }
  return {
    success: false,
    error: `Failed to execute command: ${getErrorMessage(err)}`,
    exitCode: -1,
    wall_duration_ms: state.wall_duration_ms,
  };
}

/** The result of a command that exited: its status decides success. */
function formatResult(
  exitCode: number,
  output: string,
  wall_duration_ms: number
): BashToolForegroundResult {
  if (exitCode === 0) {
    return { success: true, output, exitCode: 0, wall_duration_ms };
  }
  return {
    success: false,
    output,
    exitCode,
    error: `Command exited with code ${exitCode}`,
    wall_duration_ms,
  };
}

/** The result of a run that ended: the runtime's abort or timeout, else the command's status. */
function formatRunResult(
  exitCode: number,
  output: string,
  wall_duration_ms: number,
  effectiveTimeout: number | undefined
): BashToolForegroundResult {
  if (exitCode === EXIT_CODE_ABORTED) {
    return {
      success: false,
      error: "Command execution was aborted",
      exitCode: -1,
      wall_duration_ms,
    };
  }
  // Only a run with a deadline can have hit it.
  if (exitCode === EXIT_CODE_TIMEOUT && effectiveTimeout !== undefined) {
    return {
      success: false,
      error: `Command exceeded timeout of ${effectiveTimeout} seconds. You can increase the timeout by setting the \`timeout_secs\` parameter on the tool call. Do not use the \`timeout\` bash command to increase the timeout.`,
      exitCode: -1,
      wall_duration_ms,
    };
  }
  return formatResult(exitCode, output, wall_duration_ms);
}

/**
 * The tmpfile policy's result for an output over a limit: the run's result, its output moved to
 * a file in the runtime's temp dir. The note names the first limit passed and the file; when a
 * hard limit stopped reading, it says at which line and that the command may have been cut short,
 * and the file holds the lines before that one.
 */
async function overflowToTempFile(
  config: ToolConfiguration,
  abortSignal: AbortSignal | undefined,
  lines: readonly string[],
  overflow: OutputOverflow,
  result: BashToolForegroundResult,
  skillFileHint: string
): Promise<BashToolForegroundResult> {
  // Use 8 hex characters for short, memorable temp file IDs
  const fileId = Math.random().toString(16).substring(2, 10);
  // Use path.posix.join to preserve forward slashes:
  // - SSH runtime needs POSIX-style paths
  // - Windows local runtime uses drive-qualified paths like C:/Users/... (also with /)
  const overflowPath = path.posix.join(config.runtimeTempDir, `bash-${fileId}.txt`);
  // Use runtime.writeFile() for SSH support
  const writer = config.runtime.writeFile(overflowPath, abortSignal).getWriter();
  await writer.write(new TextEncoder().encode(lines.join("\n")));
  await writer.close();

  const saved =
    overflow.stopReason === undefined
      ? `Full output (${lines.length} lines) saved to ${overflowPath}`
      : `Output stopped at line ${lines.length + 1} (${overflow.stopReason}); the command may have been cut short.\nThe first ${lines.length} lines are saved to ${overflowPath}`;
  return {
    ...result,
    output: "",
    note: `[OUTPUT OVERFLOW - ${overflow.reason}]

${saved}

${skillFileHint}Use selective filtering tools (e.g. grep) to extract relevant information and continue your task

File will be automatically cleaned up when stream ends.`,
    truncated: { reason: overflow.reason, totalLines: lines.length },
  };
}

/**
 * The folder a bash-only call saves its full output in, or undefined where the command's shell
 * cannot read a file on this host (a remote runtime) or the workspace has no session folder.
 */
function bashOnlyLogDir(config: ToolConfiguration): string | undefined {
  return isLocalBaseRuntime(config.runtime) && config.workspaceSessionDir != null
    ? bashOutputDir(config.workspaceSessionDir)
    : undefined;
}

/**
 * The exec options of a call: the bridge's, and for a bash-only call the saved logs opened to the
 * sandbox for reads, so a call can print what an earlier one saved (the sandbox cannot write
 * there).
 */
function withBashOnlyReads(
  execOptions: BashBridgeExec["execOptions"],
  bashOnlyCall: boolean,
  config: ToolConfiguration
): BashBridgeExec["execOptions"] {
  const logDir = bashOnlyCall ? bashOnlyLogDir(config) : undefined;
  if (logDir == null) return execOptions;
  return { ...execOptions, sandboxReadPaths: [...(execOptions.sandboxReadPaths ?? []), logDir] };
}

/**
 * Saves a bash-only call's full output where its shell can read it; undefined when there is no
 * such place, or the save failed (the reason goes in `notes`).
 */
async function saveBashOnlyLog(
  config: ToolConfiguration,
  toolCallId: string,
  record: BashOutputRecord,
  notes: string[]
): Promise<string | undefined> {
  const logDir = bashOnlyLogDir(config);
  if (logDir == null) return undefined;
  try {
    return await saveBashOutputLog(
      config.hostFiles ?? nodeHostFiles,
      logDir,
      toolCallId,
      record.logText()
    );
  } catch (err) {
    notes.push(`The full output could not be saved: ${getErrorMessage(err)}`);
    return undefined;
  }
}

/**
 * The result of a bash-only run that ended: its output capped (BashOutputRecord.cap), and the full
 * output saved when the cap left anything out, with the log's path in the result and the marker.
 */
async function bashOnlyRunResult(
  config: ToolConfiguration,
  toolCallId: string,
  run: {
    exitCode: number;
    record: BashOutputRecord;
    overflow: OutputOverflow | undefined;
    wall_duration_ms: number;
    effectiveTimeout: number | undefined;
  }
): Promise<BashToolResult> {
  const result = formatRunResult(run.exitCode, "", run.wall_duration_ms, run.effectiveTimeout);
  if (!("output" in result)) return result;
  const capped = run.record.cap();
  const notes: string[] = [];
  if (run.overflow?.stopReason !== undefined) {
    notes.push(
      `Output stopped at line ${run.record.length + 1} (${run.overflow.stopReason}); the command may have been cut short.`
    );
  }
  const logPath = capped.cut
    ? await saveBashOnlyLog(config, toolCallId, run.record, notes)
    : undefined;
  return {
    ...result,
    output: capped.render(logPath),
    ...(logPath != null ? { log_path: logPath } : {}),
    ...(notes.length > 0 ? { note: notes.join("\n") } : {}),
  };
}

/**
 * The result of a foreground run that ended. The truncate policy (IPC) returns every line it read,
 * marked truncated past a limit; a stop at its file limit is a success, since that status is ours
 * (#6732). The tmpfile policy moves an output over a limit to a file.
 */
async function finishedRunResult(
  config: ToolConfiguration,
  script: string,
  abortSignal: AbortSignal | undefined,
  run: {
    bashOnlyCall: boolean;
    toolCallId: string;
    record: BashOutputRecord;
    exitCode: number;
    lines: string[];
    overflow: OutputOverflow | undefined;
    stoppedAtFileLimit: boolean;
    wall_duration_ms: number;
    effectiveTimeout: number | undefined;
  }
): Promise<BashToolResult> {
  if (run.stoppedAtFileLimit) {
    return stoppedAtFileLimitResult(run.lines, run.overflow, run.wall_duration_ms);
  }
  if (run.bashOnlyCall) return bashOnlyRunResult(config, run.toolCallId, run);
  const result = formatRunResult(
    run.exitCode,
    run.lines.join("\n"),
    run.wall_duration_ms,
    run.effectiveTimeout
  );
  if (run.overflow === undefined) return result;
  if ((config.overflow_policy ?? "tmpfile") === "tmpfile") {
    try {
      return await overflowToTempFile(
        config,
        abortSignal,
        run.lines,
        run.overflow,
        result,
        // A script that reads a skill file by path gets the call that returns it whole.
        await skillFileBashHint(config, script)
      );
    } catch (err) {
      // If temp file creation fails, fall back to original error
      return {
        success: false,
        error: `Command output overflow: ${run.overflow.reason}. Failed to save overflow to temp file: ${String(err)}`,
        exitCode: -1,
        wall_duration_ms: run.wall_duration_ms,
      };
    }
  }
  const truncated = {
    reason: run.overflow.stopReason ?? run.overflow.reason,
    totalLines: run.lines.length,
  };
  return "output" in result ? { ...result, truncated } : result;
}

/**
 * Build script prelude that sources .xum/tool_env if present.
 * Returns empty string if no tool_env path is provided.
 */
const TOOL_ENV_PATH_ENV = "XUM_INTERNAL_TOOL_ENV_PATH";

function buildToolEnvPrelude(toolEnvPath: string | null): string {
  if (!toolEnvPath) return "";
  return `if ! source "$${TOOL_ENV_PATH_ENV}" 2>&1; then
  echo "mux: failed to source $${TOOL_ENV_PATH_ENV}" >&2
  exit 1
fi
unset ${TOOL_ENV_PATH_ENV}
`;
}

export function buildBashToolDescription(
  cwd: string,
  projects: ProjectRef[],
  baseDesc: string = TOOL_DEFINITIONS.bash.description
): string {
  assert(cwd.length > 0, "buildBashToolDescription: cwd must be non-empty");

  for (const project of projects) {
    assert(
      project.projectName.length > 0,
      "buildBashToolDescription: projectName must be non-empty"
    );
    assert(
      project.projectPath.length > 0,
      "buildBashToolDescription: projectPath must be non-empty"
    );
  }

  if (projects.length > 1) {
    const projectList = projects
      .map((project) => `  - ${project.projectName}/ → ${project.projectPath}`)
      .join("\n");

    return (
      `${baseDesc}\n` +
      `Runs in ${cwd} — a multi-project workspace containing:\n` +
      `${projectList}\n` +
      "Each subdirectory is an independent git repo. " +
      "Use cd or path prefixes to work in a specific project."
    );
  }

  return `${baseDesc}\nRuns in ${cwd} - no cd needed`;
}

/**
 * Local discovery treats `git -C <path>` exit 128 as "not a repository" and returns only the
 * static env, so a missing directory would silently skip the repo's driver config. Fail
 * instead; remote discovery already fails on a missing cwd.
 */
async function assertLocalRepoDirectoryExists(repoPath: string): Promise<void> {
  const stats = await nodeHostFiles.promises.stat(repoPath).catch(() => null);
  if (!stats?.isDirectory()) {
    throw new Error(LOCAL_DISCOVERY_AUTOMATION_ERROR, {
      cause: new Error(`Repository directory does not exist: ${repoPath}`),
    });
  }
}

/**
 * Background max lifetime, in the shape BackgroundProcessManager wants: absence stays absence, so a
 * dev server started without a timeout outlives the foreground default until it is stopped.
 */
function backgroundTimeoutSecs(requested: number | null | undefined): number | undefined {
  return requested ?? undefined;
}

interface BashBridgeExec {
  env: Readonly<Record<string, string>>;
  /** Puts the `xum` shim first on PATH. It runs after tool_env, which may rewrite PATH. */
  pathPrelude: string;
  execOptions: Pick<ExecOptions, "unsetHostEnv" | "sandboxReadPaths">;
  /** The call's command now runs as this background process (banner Terminate revokes it). */
  bindProcess: (processId: string) => void;
  /** The bridged calls the call's result takes (BashCallBridgeGrant.takeResultCalls). */
  takeResultCalls: () => EndedBridgeCallRecord[];
}

const NO_BASH_BRIDGE: BashBridgeExec = {
  env: {},
  pathPrelude: "",
  execOptions: {},
  bindProcess: () => undefined,
  takeResultCalls: () => [],
};

/**
 * The `xum tool` bridge of one bash call: its own token and the shim. Without a bridge bash runs
 * as it always did. With one, the call never gets the instance API token, even when no token
 * could be minted for it. A call the agent sandbox confines gets no token: every process it
 * starts (a repository's test script included) would hold the token and could call MCP and Xum
 * tools that the sandbox exists to keep from it.
 */
async function openBashBridge(
  bridge: BashCallBridge | undefined,
  toolCallId: string | undefined,
  sandboxed: boolean
): Promise<BashBridgeExec> {
  if (bridge === undefined) return NO_BASH_BRIDGE;
  const unset = { unsetHostEnv: SERVER_AUTH_TOKEN_ENV_NAMES };
  const grant = toolCallId && !sandboxed ? await bridge.openCall(toolCallId) : null;
  if (grant === null) return { ...NO_BASH_BRIDGE, execOptions: unset };
  return {
    env: grant.env,
    pathPrelude: `export PATH=${shellQuote(grant.pathDir)}":$PATH"\n`,
    execOptions: unset,
    bindProcess: grant.bindProcess,
    takeResultCalls: grant.takeResultCalls,
  };
}

/**
 * The base description and input schema of each bash variant. Bash-only bash takes the internal
 * view, which getToolsForModel's adapter maps the model's input to, so hooks check and rewrite the
 * same fields as for flat bash. Flat args are the internal view without async_after_ms.
 */
const BASH_TOOL_VARIANTS: Record<
  BashVariant,
  { description: string; inputSchema: FlexibleSchema<BashToolArgs> }
> = {
  flat: {
    description: TOOL_DEFINITIONS.bash.description,
    inputSchema: TOOL_DEFINITIONS.bash.schema,
  },
  bashOnly: { description: BASH_ONLY_BASH_DESCRIPTION, inputSchema: BashInternalArgsSchema },
};

function bashToolShape(config: ToolConfiguration): {
  description: string;
  inputSchema: FlexibleSchema<BashToolArgs>;
} {
  const variant = BASH_TOOL_VARIANTS[config.bashVariant ?? "flat"];
  return {
    description: buildBashToolDescription(config.cwd, config.projects ?? [], variant.description),
    inputSchema: variant.inputSchema,
  };
}

type BashMonitorResult = NonNullable<
  Extract<BashToolResult, { success: true; taskId: string }>["monitor"]
>;

/**
 * A background call's monitor with its defaults filled in: the manager's config and the result's
 * echo of it, or the error for a filter that is no valid regex.
 */
function resolveBashMonitor(
  monitor: NonNullable<BashToolArgs["monitor"]>
): { error: string } | { config: BackgroundProcessMonitorConfig; result: BashMonitorResult } {
  let pattern: RegExp;
  try {
    pattern = new RegExp(monitor.filter);
  } catch (error) {
    return { error: `Invalid monitor filter regex: ${getErrorMessage(error)}` };
  }

  const filterExclude = monitor.filter_exclude ?? false;
  const cooldownMs = monitor.cooldown_ms ?? 1000;
  const wakeOnExit = monitor.wake_on_exit ?? true;
  return {
    config: {
      filter: monitor.filter,
      pattern,
      exclude: filterExclude,
      cooldownMs,
      wakeOnExit,
      ...(monitor.max_events != null ? { maxEvents: monitor.max_events } : {}),
    },
    result: {
      filter: monitor.filter,
      filter_exclude: filterExclude,
      cooldown_ms: cooldownMs,
      wake_on_exit: wakeOnExit,
      ...(monitor.max_events != null ? { max_events: monitor.max_events } : {}),
    },
  };
}

/**
 * A bash-only call's background result names its process group (`kill -- -<pid>` stops the whole
 * command) and the file its output goes to. Neither is given when the process group is unknown.
 */
function bashOnlyBackgroundFields(
  bashOnlyCall: boolean,
  pgid: number | undefined,
  outputDir: string
): { pid?: number; log_path?: string } {
  return bashOnlyCall && pgid != null
    ? { pid: pgid, log_path: backgroundOutputLogPath(outputDir) }
    : {};
}

/**
 * A background result's first line, followed by how to wait when the exit wake resumes this chat.
 * A sub-agent's turn end is its report and a headless run ends with its turn (noInteractiveUser),
 * so there ending the turn is no way to wait, and the line stays bare.
 */
function backgroundResultHead(
  head: string,
  exitWake: boolean,
  config: Pick<ToolConfiguration, "noInteractiveUser">
): string {
  return exitWake && config.noInteractiveUser !== true ? `${head}\n${BASH_ONLY_WAIT_ADVICE}` : head;
}

/**
 * How long a bash-only call's work gets, after its shell exits, to end and close its pipes before
 * what it left running moves to the background (ExecStream.processGroup). A helper the script
 * starts with `&` that ends at once, or a `setsid` process that leaves the group, needs a few ms.
 */
const SHELL_EXIT_GRACE_MS = 250;
/** How many of the processes a call left running its result lists, and the length of each. */
const SURVIVORS_LISTED = 5;
const SURVIVOR_COMMAND_CHARS = 100;

/**
 * The first line of the result of a bash-only call whose shell exited while processes it started
 * run on in its group, and those processes.
 */
async function survivorsHead(
  group: ExecProcessGroup,
  exitCode: number,
  processId: string
): Promise<string> {
  const { listed, total } = await group.members(SURVIVORS_LISTED);
  const lines = listed.map(({ pid, command }) => {
    // One line each: a subshell's command line is its parent's, the call's whole script.
    const line = command.replace(/\s+/g, " ");
    return line.length > SURVIVOR_COMMAND_CHARS
      ? `  ${pid} ${line.slice(0, SURVIVOR_COMMAND_CHARS)}…`
      : `  ${pid} ${line}`;
  });
  if (total > listed.length) lines.push(`  and ${total - listed.length} more`);
  return [
    `Script exited with code ${exitCode}. What it started keeps running, as background process ID: ${processId}`,
    ...lines,
  ].join("\n");
}

/**
 * What a call moved to the background shows of the output it printed so far. A bash-only call's
 * is capped like a finished one's, its marker naming the log the output goes on in; a flat call
 * shows its last 20 lines.
 */
function outputSoFar(
  output: { bashOnlyCall: boolean; lines: readonly string[]; record: BashOutputRecord },
  logPath?: string
): string {
  if (output.bashOnlyCall) {
    return `Output so far (${output.record.length} lines):\n${output.record.cap().render(logPath)}`;
  }
  const { lines } = output;
  return `Output so far (${lines.length} lines):\n${lines.slice(-20).join("\n")}${lines.length > 20 ? "\n...(showing last 20 lines)" : ""}`;
}

/**
 * Bash execution tool factory for AI assistant
 * Creates a bash tool that can execute commands with a configurable timeout
 * @param config Required configuration including working directory
 */
export const createBashTool: ToolFactory = (config: ToolConfiguration) => {
  const overflowPolicy = config.overflow_policy ?? "tmpfile";

  return tool({
    ...bashToolShape(config),
    execute: async (args, { abortSignal, toolCallId }): Promise<BashToolResult> => {
      const {
        script,
        timeout_secs,
        display_name,
        monitor,
        outside_sandbox_reason,
        async_after_ms,
      } = args;
      // A bash-only call: no default deadline, moves to the background after async_after_ms, and
      // wakes its owner when it exits. Read from the view the call runs with, so a hook's rewrite
      // decides.
      const bashOnlyCall = async_after_ms != null;
      // Validate script input

      // Treat display_name as untrusted input: it ends up in filesystem paths.
      const safeDisplayName = resolveBashDisplayName(script, display_name);
      const validationError = validateScript(script);
      if (validationError) return validationError;

      // Warn when the model appears to be reading files via bash output (cat/rg/grep).
      // Reading files via bash output is fragile (past the limits it shows none of it);
      // file_read supports paging and avoids silent context loss.
      // A bash-only call reads files with bash and shows past the limits (BashOutputRecord).
      const fileReadNotice =
        !bashOnlyCall &&
        (detectCatFileRead(script) || detectRipgrepFileDump(script) || detectGrepFileDump(script))
          ? CAT_FILE_READ_NOTICE
          : undefined;

      // Look up .xum/tool_env to source before script (for direnv, nvm, venv, etc.)
      // Skip for untrusted projects — tool_env is repo-controlled code
      const toolEnvPath =
        config.trusted && config.runtime ? await getToolEnvPath(config.runtime, config.cwd) : null;
      const toolEnvPrelude = buildToolEnvPrelude(toolEnvPath);

      // Neutralize repo-controlled git automation when trust is absent or the
      // benchmark kill-switch is active. Repo-aware discovery covers drivers
      // selected by highest-precedence .git/info/attributes on every runtime.
      let hooksEnv: Record<string, string> = {};
      if (!gitHooksAllowed(config.trusted)) {
        // getProjects() returns one entry even for a single-project workspace, whose cwd is
        // the checkout itself (or a directory inside it). Only a multi-project cwd (the
        // _workspaces/<name> container with one <projectName> symlink per checkout) is joined
        // with project names. The threshold matches isMultiProject().
        const repoPaths =
          config.projects != null && config.projects.length > 1
            ? [
                ...new Set(
                  config.projects.map((project) => path.join(config.cwd, project.projectName))
                ),
              ]
            : [config.cwd];
        const repoEnvs: Array<Record<string, string>> = [];
        for (const repoPath of repoPaths) {
          if (isLocalBaseRuntime(config.runtime)) {
            await assertLocalRepoDirectoryExists(repoPath);
            repoEnvs.push(await gitNoRepoAutomationEnvForLocalRepo(repoPath, abortSignal, true));
          } else {
            repoEnvs.push(
              config.runtime != null
                ? await gitNoRepoAutomationEnvForRuntimeRepo(
                    config.runtime,
                    repoPath,
                    abortSignal,
                    true
                  )
                : gitNoRepoAutomationEnv()
            );
          }
        }
        hooksEnv = combineGitNoRepoAutomationEnvs(repoEnvs);
      }

      // On Windows, models sometimes emit cmd.exe-style `>nul` / `2>nul` redirections.
      // Since the bash tool runs via bash, `nul` becomes a real file in the workspace.
      // Only rewrite for local Windows runtimes so non-Windows scripts keep their semantics.
      const shouldRewriteNullRedirects =
        process.platform === "win32" && isLocalBaseRuntime(config.runtime);
      const nulRedirectRewrite = shouldRewriteNullRedirects
        ? rewriteWindowsNullRedirects(script)
        : { script, didRewrite: false };
      const scriptBody = nulRedirectRewrite.script;

      const nulRedirectNote = nulRedirectRewrite.didRewrite
        ? "Rewrote `>nul`/`2>nul` → `/dev/null` (bash tool runs in bash; use `/dev/null` to discard output)."
        : undefined;

      // Handle explicit background execution (run_in_background=true)
      const withNotice = (result: BashToolResult): BashToolResult =>
        addNoticeToBashToolResult(
          addNoticeToBashToolResult(result, nulRedirectNote),
          fileReadNotice
        );

      if (monitor != null && !args.run_in_background) {
        return withNotice({
          success: false,
          error: "monitor requires run_in_background=true",
          exitCode: -1,
          wall_duration_ms: 0,
        });
      }

      // One wait for both paths. It comes before exec(), so timeout_secs does not count it.
      // Stop denies. With no user to ask (xum run, ACP), the request is denied at once.
      const approval = await requestSandboxApproval(
        config,
        toolCallId,
        script,
        outside_sandbox_reason,
        abortSignal
      );
      if (approval === "denied") {
        return withNotice({
          success: false,
          error: SANDBOX_APPROVAL_DENIED,
          exitCode: -1,
          wall_duration_ms: 0,
        });
      }

      const bridge = await openBashBridge(
        config.xumToolBridge,
        toolCallId,
        confinedBySandbox(config, approval)
      );
      // Each result from here on is the one the model gets, at the foreground end or the move to
      // the background: it takes the `xum tool` calls that ended so far (bashResultCalls.ts).
      const withResult = (result: BashToolResult): BashToolResult =>
        withResultCalls(withNotice(result), bridge.takeResultCalls());
      const scriptWithEnv = toolEnvPrelude + bridge.pathPrelude + scriptBody;
      const callEnv = {
        ...mergeSecretsOverXumEnv(config.xumEnv, config.secrets),
        ...hooksEnv,
        ...bridge.env,
      };

      if (bashStartsInBackground(args)) {
        if (!config.workspaceId || !config.backgroundProcessManager || !config.runtime) {
          return withResult({
            success: false,
            error:
              "Background execution is only available for AI tool calls, not direct IPC invocation",
            exitCode: -1,
            wall_duration_ms: 0,
          });
        }

        let monitorConfig: BackgroundProcessMonitorConfig | undefined;
        let monitorResult: BashMonitorResult | undefined;
        if (monitor != null) {
          const resolved = resolveBashMonitor(monitor);
          if ("error" in resolved) {
            return withResult({
              success: false,
              error: resolved.error,
              exitCode: -1,
              wall_duration_ms: 0,
            });
          }
          monitorConfig = resolved.config;
          monitorResult = resolved.result;
        }

        // B2: a stopped stream (archive, removal) must not start a background process. Checked
        // right before spawn(), whose admission runs synchronously, so a stop that lands later
        // finds this spawn pending (cleanup waits for it) or the workspace sealed.
        if (abortSignal?.aborted) {
          return withResult({
            success: false,
            error: "Command execution was aborted",
            exitCode: -1,
            wall_duration_ms: 0,
          });
        }
        const startTime = performance.now();
        const spawnResult = await config.backgroundProcessManager.spawn(
          config.runtime,
          config.workspaceId,
          scriptWithEnv,
          {
            cwd: config.cwd,
            env: callEnv,
            ...withBashOnlyReads(bridge.execOptions, bashOnlyCall, config),
            ...sandboxExecOptions(approval),
            pathEnv: toolEnvPath ? { [TOOL_ENV_PATH_ENV]: toolEnvPath } : undefined,
            displayName: safeDisplayName,
            isForeground: false, // Explicit background
            monitor: monitorConfig,
            exitWake: bashOnlyCall,
            timeoutSecs: backgroundTimeoutSecs(timeout_secs),
            // What the script starts with `&` runs on in its group; the call's work ends with it.
            ...(bashOnlyCall ? { waitForProcessGroup: true } : {}),
          }
        );

        if (!spawnResult.success) {
          return withResult({
            success: false,
            error: spawnResult.error,
            exitCode: -1,
            wall_duration_ms: Math.round(performance.now() - startTime),
          });
        }
        bridge.bindProcess(spawnResult.processId);

        return withResult({
          success: true,
          output: monitorResult
            ? `Background process started with ID: ${spawnResult.processId}\nMonitor armed. Matching lines will wake this workspace; no polling required.`
            : backgroundResultHead(
                `Background process started with ID: ${spawnResult.processId}`,
                bashOnlyCall,
                config
              ),
          exitCode: 0,
          wall_duration_ms: Math.round(performance.now() - startTime),
          taskId: toBashTaskId(spawnResult.processId),
          backgroundProcessId: spawnResult.processId,
          ...(monitorResult ? { monitor: monitorResult } : {}),
          // The spawn wrapper runs the script under `set -m`, so its PID is the process group ID.
          ...bashOnlyBackgroundFields(bashOnlyCall, spawnResult.pid, spawnResult.outputDir),
        });
      }

      // Setup execution parameters
      const effectiveTimeout = bashForegroundDeadlineSecs(args);
      const startTime = performance.now();

      // Track backgrounding state
      const backgroundedRef: { current: boolean } = { current: false };
      let foregroundCompleted = false;
      let backgroundResolve: (() => void) | null = null;
      const backgroundPromise = new Promise<void>((resolve) => {
        backgroundResolve = resolve;
      });

      // Wrap abort signal so we can detach when migrating to background.
      // When detached, the original stream abort won't kill the process.
      const wrappedAbortController = new AbortController();
      let abortDetached = false;
      if (abortSignal) {
        abortSignal.addEventListener("abort", () => {
          if (!abortDetached) {
            wrappedAbortController.abort();
          }
        });
      }

      const sendToBackground = () => {
        backgroundedRef.current = true;
        // Both explicit backgrounding and queued input unblock the same foreground wait.
        if (backgroundResolve) backgroundResolve();
      };
      // Register foreground process for "send to background" feature
      // Only if manager is available (AI tool calls, not IPC)
      const fgRegistration =
        config.backgroundProcessManager && config.workspaceId && toolCallId
          ? config.backgroundProcessManager.registerForegroundProcess(
              config.workspaceId,
              toolCallId,
              script,
              safeDisplayName,
              sendToBackground
            )
          : null;
      const backgroundForQueuedMessage = () => {
        if (
          fgRegistration &&
          !foregroundCompleted &&
          !backgroundedRef.current &&
          config.hasQueuedMessages?.("tool-end") === true
        ) {
          sendToBackground();
        }
      };
      // Input can arrive during Bash preparation, before a foreground registration exists.
      backgroundForQueuedMessage();

      // Execute using runtime interface (works for both local and SSH)
      const scriptWithClosedStdin = `exec </dev/null
${scriptWithEnv}`;
      const execStream = await config.runtime.exec(scriptWithClosedStdin, {
        cwd: config.cwd,
        env: { ...callEnv, ...NON_INTERACTIVE_ENV_VARS },
        ...withBashOnlyReads(bridge.execOptions, bashOnlyCall, config),
        ...sandboxExecOptions(approval),
        pathEnv: toolEnvPath ? { [TOOL_ENV_PATH_ENV]: toolEnvPath } : undefined,
        timeout: effectiveTimeout,
        abortSignal: wrappedAbortController.signal,
        // A bash-only call's `&` processes outlive its shell, as in a terminal, when a background
        // record can track them (fgRegistration): see ExecStream.processGroup below.
        ...(bashOnlyCall && fgRegistration ? { keepProcessGroup: true } : {}),
      });

      // A bash-only call moves to the background once it has run for async_after_ms. Only with a
      // foreground registration: without a manager to adopt it, backgrounding kills the command.
      // Timers fire at once past MAX_TIMER_DELAY_MS, so a longer wait is clamped to it.
      const cancelAsyncAfterTimer =
        async_after_ms != null && fgRegistration
          ? clockOf(config).setTimer(sendToBackground, Math.min(async_after_ms, MAX_TIMER_DELAY_MS))
          : () => undefined;

      let exitCodeResolved = false;
      const exitCodePromise = execStream.exitCode.then((code) => {
        exitCodeResolved = true;
        return code;
      });
      // The call's work: its shell, and for a bash-only call what the shell left running in its
      // group. It ends with the shell's exit code once the group drained.
      const processGroup = execStream.processGroup;
      const workExit =
        processGroup === undefined
          ? execStream.exitCode
          : execStream.exitCode.then(async (code) => {
              await processGroup.drained;
              return code;
            });
      void workExit.catch(() => undefined);
      const workExited = () => exitCodeResolved && (processGroup?.isDrained() ?? true);

      // Force-close stdin immediately - we don't need to send any input
      // Use abort() instead of close() for immediate, synchronous closure
      // close() is async and waits for acknowledgment, which can hang over SSH
      // abort() immediately marks stream as errored and releases locks
      execStream.stdin.abort().catch(() => {
        /* ignore */ return;
      });

      // Tee streams so we can migrate to background if needed
      // One branch goes to line handler (UI), other is held for potential migration
      const [stdoutForUI, stdoutForMigration] = execStream.stdout.tee();
      const [stderrForUI, stderrForMigration] = execStream.stderr.tee();

      // Collect output concurrently from Web Streams to avoid readline race conditions.
      const lines: string[] = [];
      // A bash-only call records its lines here instead (see BashOutputRecord).
      const record = new BashOutputRecord();
      // Set when the truncate policy stopped the command at the file limit (#6732).
      let stoppedAtFileLimit = false;
      const lineHandler = createLineHandler(
        bashOnlyCall ? record : lines,
        OUTPUT_READING[bashOnlyCall ? "bashOnly" : overflowPolicy],
        () => {
          // Runs once: the line handler keeps no line after a hard limit.
          stoppedAtFileLimit = AT_FILE_LIMIT[overflowPolicy](!exitCodeResolved, () =>
            wrappedAbortController.abort()
          );
          // Each reader cancels its own branch; cancelling the unread branches too closes the
          // streams, so the command stops at its next write.
          stdoutForMigration.cancel().catch(() => {
            /* ignore */ return;
          });
          stderrForMigration.cancel().catch(() => {
            /* ignore */ return;
          });
        }
      );

      // UI-only incremental output streaming over workspace.onChat (not sent to the model).
      // We flush chunked text rather than per-line to keep overhead low.
      let liveOutputStopped = false;
      let liveStdoutBuffer = "";
      let liveStderrBuffer = "";
      let liveOutputTimer: ReturnType<typeof setInterval> | null = null;

      const LIVE_FLUSH_INTERVAL_MS = 75;
      const MAX_LIVE_EVENT_CHARS = 32_768;

      const emitBashOutput = (isError: boolean, text: string): void => {
        if (!config.emitChatEvent || !config.workspaceId || !toolCallId) return;
        if (liveOutputStopped) return;
        if (text.length === 0) return;

        emitChatEventBestEffort(
          config,
          {
            type: "bash-output",
            workspaceId: config.workspaceId,
            toolCallId,
            text,
            isError,
            // Record time: wall clock until #7282 moves its consumers to HostClock.
            timestamp: nodeClock.nowMs(),
          } satisfies BashOutputEvent,
          "bash"
        );
      };

      const flushLiveOutput = (): void => {
        // Admission probes have no change event. Reuse this wait's existing cadence rather
        // than cache a decision that cancellation/withdrawal can invalidate between enqueues.
        backgroundForQueuedMessage();
        if (liveOutputStopped) return;

        const flush = (isError: boolean, buffer: string): void => {
          if (buffer.length === 0) return;
          for (let i = 0; i < buffer.length; i += MAX_LIVE_EVENT_CHARS) {
            emitBashOutput(isError, buffer.slice(i, i + MAX_LIVE_EVENT_CHARS));
          }
        };

        if (liveStdoutBuffer.length > 0) {
          const buf = liveStdoutBuffer;
          liveStdoutBuffer = "";
          flush(false, buf);
        }

        if (liveStderrBuffer.length > 0) {
          const buf = liveStderrBuffer;
          liveStderrBuffer = "";
          flush(true, buf);
        }
      };

      const stopLiveOutput = (flush: boolean): void => {
        if (liveOutputStopped) return;
        if (flush) flushLiveOutput();

        liveOutputStopped = true;

        if (liveOutputTimer) {
          clearInterval(liveOutputTimer);
          liveOutputTimer = null;
        }

        liveStdoutBuffer = "";
        liveStderrBuffer = "";
      };

      if (config.hasQueuedMessages || (config.emitChatEvent && config.workspaceId && toolCallId)) {
        liveOutputTimer = setInterval(flushLiveOutput, LIVE_FLUSH_INTERVAL_MS);
      }

      const appendLiveOutput = (isError: boolean, text: string): void => {
        if (!config.emitChatEvent || !config.workspaceId || !toolCallId) return;
        if (liveOutputStopped) return;
        if (text.length === 0) return;

        if (isError) {
          liveStderrBuffer += text;
          if (liveStderrBuffer.length >= MAX_LIVE_EVENT_CHARS) flushLiveOutput();
        } else {
          liveStdoutBuffer += text;
          if (liveStdoutBuffer.length >= MAX_LIVE_EVENT_CHARS) flushLiveOutput();
        }
      };

      // Aborted to stop reading the output pipes, which a process that left the call's group (a
      // `setsid` one) can hold open after the work exited.
      const stopReading = new AbortController();
      const closeOutput = (): void => {
        stopReading.abort();
        stdoutForMigration.cancel().catch(() => undefined);
        stderrForMigration.cancel().catch(() => undefined);
      };

      // Reads one stream into the line handler, and shows each chunk as live UI output, decoded as
      // it streams so a character split across chunks stays whole.
      const consumeStream = async (
        stream: ReadableStream<Uint8Array>,
        isError: boolean
      ): Promise<void> => {
        const reader = stream.getReader();
        const decoder = new TextDecoder("utf-8");
        // Cancelling the reader interrupts a read() that waits on a command that writes nothing.
        const cancel = () => {
          reader.cancel().catch(() => undefined);
        };
        abortSignal?.addEventListener("abort", cancel);
        stopReading.signal.addEventListener("abort", cancel);
        try {
          await consumeOutputStream(
            {
              read: async () => {
                const chunk = await reader.read();
                appendLiveOutput(
                  isError,
                  chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
                );
                return chunk;
              },
              cancel: () => reader.cancel(),
            },
            lineHandler
          );
        } finally {
          abortSignal?.removeEventListener("abort", cancel);
          stopReading.signal.removeEventListener("abort", cancel);
        }
      };

      // Start consuming stdout and stderr concurrently (using UI branches)
      const consumeStdout = consumeStream(stdoutForUI, false);
      const consumeStderr = consumeStream(stderrForUI, true);

      // Wait for process exit and stream consumption concurrently
      // Also race with the background promise to detect early return request
      const foregroundCompletion = Promise.all([
        exitCodePromise,
        consumeStdout,
        consumeStderr,
        processGroup?.drained,
      ]).then((value) => {
        foregroundCompleted = true;
        return value;
      });

      // Attach a no-op rejection handler to prevent Node's unhandled rejection warning.
      void foregroundCompletion.catch(() => undefined);

      // After a bash-only call's shell exits, its group gets SHELL_EXIT_GRACE_MS to drain and its
      // pipes to close (the foreground completion then wins the race below). Past it the call's
      // processes run on ("survivors"), or only a process that left the group holds a pipe open
      // ("held").
      const completionWithinGrace = () =>
        raceWithAbortAndTimeout(foregroundCompletion, {
          timeoutMs: SHELL_EXIT_GRACE_MS,
          clock: config.clock,
        });
      const leftRunning =
        processGroup === undefined
          ? undefined
          : exitCodePromise.then(async () => {
              const settled = await completionWithinGrace();
              if (settled.kind === "ok") return settled.value;
              return processGroup.isDrained() ? ("held" as const) : ("survivors" as const);
            });
      // The exit code of a call whose work exited. A bash-only call stops reading its pipes
      // SHELL_EXIT_GRACE_MS after that, as for "held".
      const finishedExitCode = async (): Promise<number> => {
        if (processGroup !== undefined && (await completionWithinGrace()).kind === "timeout") {
          closeOutput();
        }
        return (await foregroundCompletion)[0];
      };

      // If the user clicks "Background" right as the process is exiting, we can end up
      // racing the background request against stream draining. In that case, prefer the
      // normal completion path so we don't drop any last-millisecond output (especially
      // on Windows, where stream/exit events can arrive slightly out of order).
      const BACKGROUND_EXIT_GRACE_MS = 100;
      // Bounded wait for a terminated command's exit after a failed migration (#4805), like the
      // MCP stdio kill join: a removal's cleanup() waits on the migration until then.
      const FAILED_MIGRATION_EXIT_JOIN_MS = 5_000;

      let exitCode: number;
      try {
        const result = await Promise.race([
          foregroundCompletion,
          backgroundPromise.then(() => "backgrounded" as const),
          ...(leftRunning !== undefined ? [leftRunning] : []),
        ]);

        const shouldBackground =
          result === "backgrounded" ||
          result === "survivors" ||
          (backgroundedRef.current && !foregroundCompleted);

        // If the process already exited, drain the foreground streams for reliable output
        // instead of backgrounding based on timing.
        if (shouldBackground) {
          // Tracked from here until the command is registered below, terminated after a failed
          // migration, or found exited: a cleanup() in between waits for it (#4805), including
          // the awaited name claim and exit grace (#4967). Refused (not admitted) once cleanup
          // has started for the workspace (#4967).
          const migration =
            config.backgroundProcessManager && config.workspaceId
              ? config.backgroundProcessManager.beginMigration(config.workspaceId)
              : undefined;
          // Ends the migration with this block, unless the failed-migration path below hands it
          // to the terminated command's exit (#5522).
          let migrationHandedToExit = false;
          using _endMigration = {
            [Symbol.dispose]: () => {
              if (!migrationHandedToExit) migration?.[Symbol.dispose]();
            },
          };
          // Claim the migrated record's name across backends BEFORE the exit check below
          // (#4878): the claim may wait on another backend's spawn lock, and a command that
          // exits during that wait must take the normal completion path, not be reported as
          // backgrounded (or as a failed migration). The lock stays held until the migrated
          // record directory exists (end of this block). A refused migration claims nothing:
          // cleanup() is waiting for it, and the lock can be held for its whole timeout.
          const claim =
            config.backgroundProcessManager && config.workspaceId && migration?.admitted
              ? await config.backgroundProcessManager.claimMigrationProcessId(
                  config.workspaceId,
                  safeDisplayName
                )
              : null;
          await using claimLock = claim?.success ? claim : null;
          const didExit =
            workExited() ||
            (await Promise.race([
              workExit.then(() => true).catch(() => true),
              new Promise<boolean>((resolve) =>
                clockOf(config).setTimer(() => resolve(false), BACKGROUND_EXIT_GRACE_MS)
              ),
            ]));

          if (didExit) {
            // Nothing was written under the claimed name. Release it before draining, which
            // can outlast the exit (e.g. a grandchild holding stdout open).
            claimLock?.releaseName();
            await claimLock?.[Symbol.asyncDispose]();
            // Nor is the command migrating any more; cleanup() must not wait for the drain.
            migration?.[Symbol.dispose]();
            exitCode = await finishedExitCode();
          } else {
            // Detach from abort signal as early as possible - process should continue running
            // even when the stream ends and fires abort.
            abortDetached = true;

            // Unregister foreground process
            fgRegistration?.unregister();

            // Stop UI-only output streaming before migrating to background.
            stopLiveOutput(true);

            // Stop consuming UI stream branches - further output should be handled by bash_output.
            stdoutForUI.cancel().catch(() => {
              /* ignore */ return;
            });
            stderrForUI.cancel().catch(() => {
              /* ignore */ return;
            });

            // Avoid unhandled promise rejections if the cancelled UI readers cause
            // the foreground consumption promise to reject after we return.
            void foregroundCompletion.catch(() => undefined);

            const wall_duration_ms = Math.round(performance.now() - startTime);

            // Migrate to background tracking if manager is available
            let migrationError =
              migration?.admitted === false
                ? "the workspace's background processes are being cleaned up"
                : claim?.success === false
                  ? claim.error
                  : "background process manager unavailable";
            let failedMigrationExit = workExit;
            if (config.backgroundProcessManager && config.workspaceId && claimLock) {
              const processId = claimLock.processId;

              // Create a synthetic ExecStream for the migration streams
              // The UI streams are still being consumed, migration streams continue to files
              const migrationStream = {
                stdout: stdoutForMigration,
                stderr: stderrForMigration,
                stdin: execStream.stdin,
                // The record exits with the call's work (for bash-only, when its group drained),
                // and its Terminate kills that work and joins its end.
                exitCode: workExit,
                duration: execStream.duration,
                localProcess: execStream.localProcess,
              };

              const migrateResult = await migrateToBackground(
                migrationStream,
                {
                  cwd: config.cwd,
                  workspaceId: config.workspaceId,
                  processId,
                  script,
                  // The migration branch of the tee replays the output from the start, so writing
                  // the lines read so far first would show them twice in the log a bash-only
                  // model reads. Flat calls keep today's file (task_await reads it).
                  ...(bashOnlyCall ? {} : { existingOutput: lines }),
                  // Abort is detached from the tool call once backgrounded, so the wrapped
                  // controller now only fires through the handle's terminate (#4760).
                  kill: abortOnKill(wrappedAbortController),
                },
                config.backgroundProcessManager.getBgOutputDir()
              );

              if (migrateResult.success) {
                // The wake names the host-local log for the model's bash to read, so only a
                // command that runs on this host gets one (bash-only runs on local runtimes).
                const exitWake = bashOnlyCall && execStream.localProcess != null;
                config.backgroundProcessManager.registerMigratedProcess(
                  migrateResult.handle,
                  processId,
                  config.workspaceId,
                  script,
                  migrateResult.outputDir,
                  safeDisplayName,
                  { exitWake }
                );
                // The processes map now holds the name; the reservation has done its job.
                claimLock.releaseName();
                bridge.bindProcess(processId);

                // The migrated output file is on this host, so pid and log_path are given only
                // for a command that runs here (localProcess): exec spawns it detached, so its
                // PID is the process group ID. Elsewhere (SSH, containers) neither names
                // anything the command's own shell can reach.
                const backgroundFields = bashOnlyBackgroundFields(
                  bashOnlyCall,
                  execStream.localProcess?.pid,
                  migrateResult.outputDir
                );
                // A shell that already exited left processes running in its group.
                const head =
                  exitCodeResolved && processGroup !== undefined
                    ? await survivorsHead(processGroup, await execStream.exitCode, processId)
                    : `Process sent to background with ID: ${processId}`;
                return withResult({
                  success: true,
                  output: `${backgroundResultHead(head, exitWake, config)}\n\n${outputSoFar({ bashOnlyCall, lines, record }, backgroundFields.log_path)}`,
                  exitCode: 0,
                  wall_duration_ms,
                  taskId: toBashTaskId(processId),
                  backgroundProcessId: processId,
                  ...backgroundFields,
                });
              }
              // Migration failed, fall through to fail-closed termination below. Keep the
              // name reserved until the aborted process's exit actually settles; if it never
              // does, leaking the name for the session is the safe fail-closed behavior.
              migrationError = migrateResult.error;
              failedMigrationExit = migrateResult.exitCode;
              void failedMigrationExit
                .catch(() => undefined)
                .finally(() => claimLock.releaseName());
            }

            // Migration failure (e.g. ENOSPC/EACCES creating the output dir) leaves neither a
            // manager entry nor a durable spawn record, so archive gates and crash-orphan scans
            // could not see the surviving command — a snapshot archive could remove the checkout
            // (or a Coder-stop archive stop the VM) under it. Fail closed: terminate the process
            // instead of letting it run untracked. (Backgrounding requires the manager-backed
            // foreground registration, so the manager-unavailable branch is defensive only.)
            wrappedAbortController.abort();
            stdoutForMigration.cancel().catch(() => {
              /* ignore */ return;
            });
            stderrForMigration.cancel().catch(() => {
              /* ignore */ return;
            });
            // Keep the migration pending until the terminated command's exit settles, even past
            // the bounded join below, so a removal's cleanup() keeps waiting (and fails closed at
            // its drain deadline) instead of deleting the checkout under a command whose kill
            // has not taken effect yet (#5522).
            // A rejected exitCode (e.g. a remote transport error) does not confirm the stop, so the
            // migration then stays pending for the session: removal and archive keep failing
            // closed rather than deleting the checkout under a command that may still run. Session
            // disposal, which deletes nothing, does not wait for a stopping migration (#5589).
            migrationHandedToExit = true;
            migration?.markStopping();
            // Publish confirmed-exit evidence before a removal finishes draining this migration.
            void failedMigrationExit.then(
              () => migration?.[Symbol.dispose](),
              () => undefined
            );
            await raceWithAbortAndTimeout(failedMigrationExit, {
              timeoutMs: FAILED_MIGRATION_EXIT_JOIN_MS,
              clock: config.clock,
            }).catch(() => undefined);
            return withResult({
              success: false,
              error: `Failed to send process to background (${migrationError}); the process was terminated because it could not be tracked.\n\n${outputSoFar({ bashOnlyCall, lines, record })}`,
              exitCode: -1,
              wall_duration_ms,
            });
          }
        } else if (result === "held") {
          closeOutput();
          exitCode = (await foregroundCompletion)[0];
        } else {
          // Normal completion - extract exit code
          exitCode = result[0];
        }
      } catch (err: unknown) {
        // Unregister on error
        fgRegistration?.unregister();

        return withResult(
          failedWaitResult(err, {
            aborted: abortSignal?.aborted === true,
            stoppedAtFileLimit,
            lines,
            overflow: lineHandler.overflow(),
            wall_duration_ms: Math.round(performance.now() - startTime),
          })
        );
      } finally {
        cancelAsyncAfterTimer();
        stopLiveOutput(true);
      }

      // Unregister foreground process on normal completion
      fgRegistration?.unregister();

      // Check if command was aborted (exitCode will be EXIT_CODE_ABORTED = -997)
      // This can happen if abort signal fired after Promise.all resolved but before we check
      if (abortSignal?.aborted) {
        return withResult({
          success: false,
          error: "Command execution was aborted",
          exitCode: -1,
          wall_duration_ms: Math.round(performance.now() - startTime),
        });
      }

      // Round to integer to preserve tokens
      const wall_duration_ms = Math.round(performance.now() - startTime);

      return withResult(
        await withSandboxDenials(
          await finishedRunResult(config, script, abortSignal, {
            bashOnlyCall,
            toolCallId,
            record,
            exitCode,
            lines,
            overflow: lineHandler.overflow(),
            stoppedAtFileLimit,
            wall_duration_ms,
            effectiveTimeout,
          }),
          execStream,
          exitCode !== 0
        )
      );
    },
  });
};
