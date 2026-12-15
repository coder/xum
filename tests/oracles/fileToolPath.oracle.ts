/**
 * This oracle owns the promise that a file tool opens the file its `path` names: file_read,
 * file_edit_insert and file_edit_replace_string on LocalRuntime, SSHRuntime and DockerRuntime,
 * judged by the text a call returns, the entries it changes, its warning and the path it reports.
 * It owns fileCommon.ts's resolver, the runtimes' `normalizePath`, the remote write command, the
 * tilde expansion and the local Xum-home rule in legacyMux.ts.
 *
 * ```ts
 * file_read({ path: "src/main.ts" }) // → W/src/main.ts's text
 * file_read({ path: `${W}//src/main.ts` }) // → W/src/main.ts's text; the hint is ./src/main.ts
 * file_read({ path: `${W}/~/h.txt` }) // → W/~/h.txt's text, never $HOME/h.txt's
 * file_read({ path: "~/.xum/x.md" }) // → <Xum home>/x.md locally, $HOME/.xum/x.md on SSH, Docker
 * file_read({ path: "src/main.ts " }) // → W/src/main.ts's text; the warning says the blank dropped
 * file_edit_replace_string({ path: "my docs/readme.md", old_string, new_string })
 * // → changes that file and nothing else, on every runtime
 * ```
 *
 * The plausible way to save tokens is to cut W off an absolute path inside W and resolve the
 * rest. For `W//x`, `W/~/x` and `W/ /x` that rest is `/x`, `~/x` and ` /x`, which the tools read
 * as the root, the home and a trimmed absolute path: another file, under a warning that called it
 * the same one. Here the path resolves first, as bash reads it, and the shorter spelling is built
 * from that file, so it is only ever a hint.
 *
 * Three rules make the name. The trim: blanks at either end drop, and the warning names the
 * spelling used. The tilde: a first name of `~` is the home (the remote user's on SSH and Docker);
 * locally `~/.xum`, `~/.mux` and `~/.cmux` are the Xum home, with empty and `.` names before it
 * skipped, and so is the documented Windows form `~\.xum`, the only place on Linux where a
 * backslash separates names. The text rule: `.` and empty names drop and `..` drops the name
 * before it, as text, before any folder link is followed (`~/link/..` is the home on every
 * runtime, though bash would go to the link target's parent).
 *
 * The laws, one property each. The file read is the file named (toolDefinitions.ts: "File path
 * (absolute or workspace-relative)"; fileCommon.ts: file tools "resolve the exact path asked for");
 * SSH and Docker used to keep one of two trailing slashes, so `x.txt//` named no file there.
 * An edit changes only the file named, plus the folders created on its way, and a failed edit
 * changes nothing (runtimeContract.test.ts: "the write creates its parent folders"); a blank in a
 * folder name used to split SSH's and Docker's mkdir into other folders. A rewrite says so: a
 * successful result warns exactly when the tool used another spelling (the trimmed one, or the
 * shorter one inside W), and the first spelling it quotes names the same file. A reported path (the
 * diff's `Index:` line, "Path is a directory") names the same file when sent back, so a name ending
 * in a blank is reported with a trailing `/`. The sandbox decides about the file named. No call
 * throws. A NUL is refused before any command: the SSH2 transport sends a command's bytes, NUL
 * included, to the host (decision by the oracle program lead under delegation from Thomas
 * Kosiewski, 2026-12-07). On SSH, an absolute path starts no remote command that resolves it
 * (Runtime.ts: "Adapters canonicalize tilde and relative paths"; the same decision, 2026-12-07).
 * An aborted file-tool call stops at once and changes nothing: on SSH and Docker, a read, insert or
 * replace that the user's Stop aborts before it starts or while its path resolves fails saying so,
 * with the abort's own error when the host resolves its path, starts no file command, changes no
 * entry and does not wait for the resolver (rulings by the oracle program lead under delegation
 * from Thomas Kosiewski, 2026-12-07). A relative path that a caller hands a remote runtime's file
 * member (readFile, writeFile, stat, ensureDir) names the file under the runtime's base folder
 * (Runtime.ts: "Adapters canonicalize tilde and relative paths"; the same decision, 2026-12-07).
 * Every runtime names the same file. A failed write leaves no folder of
 * its own: a local write that failed on a name longer than the file system allows, or on a NUL in
 * the file's name, used to leave the missing folders it had created (decision by the oracle
 * program lead under delegation from Thomas Kosiewski, 2026-12-06). A write onto a folder fails
 * and changes nothing: on SSH and Docker, writeFile of a path that names an existing folder fails
 * and leaves every entry as it was, its temp file included, as LocalRuntime's rename fails with
 * EISDIR (Runtime.ts writeFile: "Absolute or relative path to file"; decision by Thomas Kosiewski
 * (GitHub ThomasK33), 2026-12-14); the remote write used to move its temp file into the folder
 * and report success.
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06, settles the correction, the trim,
 * `..`, the backslash, the reported path and the Xum home behind an empty name.
 *
 * The model, `named`, computes the file from the request text and the world's folders alone. The
 * world plants a file holding its own name wherever a misreading would land (W/~/h.txt and
 * ~/h.txt, `src/main.ts` and `src/main.ts `, `~/a\b.txt` and `~/a/b.txt`, the Xum home and
 * ~/.xum, both ends of a folder link) and an empty folder a failed write must leave, so a read
 * shows which file came back and an lstat walk shows every entry an op changed (the folder-write
 * law's walk also keeps the `.mux-tmp.*` names the other laws leave out). SSH and Docker run
 * production's command strings in a local bash whose HOME is the world's home, so only the
 * transport is the oracle's.
 *
 * Limits: Linux file systems only (case-sensitive, no Unicode normalization). Windows is not
 * generated, so its separator and %USERPROFILE% arms go unjudged, and Git Bash `/c/...` paths are a
 * follow-up. Devcontainer is not generated; its `~` is the container user's home, which
 * DevcontainerRuntime.test.ts checks. HOME is always set; a world without a home is not generated.
 * Links are folder links before the last name, never dangling or looping. Writes run one at a
 * time: a folder a concurrent writer created is not generated. File modes, and the atomic write's
 * temp siblings outside a write onto a folder, belong to other oracles.
 * The `~` arms of expandTildeForSSH serve SSH workspace management (projectDir, deletedPath,
 * baseRepoPath, transport workspacePath), are not reached by file tools, and are unowned here;
 * follow-up: an SSH workspace-path oracle. The oracle owns quoteForSSH, the arm file tools reach.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { threadId } from "node:worker_threads";
import type { Tool, ToolExecutionOptions } from "ai";
import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Verdict } from "@tanstack/oracles";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { DockerRuntime } from "@/node/runtime/DockerRuntime";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { SpawnResult } from "@/node/runtime/RemoteRuntime";
import type { Runtime } from "@/node/runtime/Runtime";
import type { AgentSandboxPolicy } from "@/node/runtime/sandbox/agentSandboxTargets";
import { SSHRuntime } from "@/node/runtime/SSHRuntime";
import type { SSHTransport } from "@/node/runtime/transports";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createFileEditInsertTool } from "@/node/services/tools/file_edit_insert";
import { createFileEditReplaceStringTool } from "@/node/services/tools/file_edit_replace_string";
import { createFileReadTool } from "@/node/services/tools/file_read";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";

// ---------------------------------------------------------------------------------------------
// The world: a temp tree with the workspace W, a home folder, the Xum home and a folder outside
// them, four folders below the walk's top, so no generated `..` leaves the tree.
// ---------------------------------------------------------------------------------------------

interface World {
  /** Where the snapshot walks: four levels above R. */
  top: string;
  /** R, the world's root. */
  root: string;
  ws: string;
  home: string;
  xumHome: string;
  outside: string;
}

function worldAt(top: string): World {
  const root = path.posix.join(top, "r1", "r2", "r3", "r4");
  return {
    top,
    root,
    ws: `${root}/ws`,
    home: `${root}/home`,
    xumHome: `${root}/xumhome`,
    outside: `${root}/outside`,
  };
}

// The same name in its two Unicode forms: Linux keeps bytes, so only the planted (decomposed)
// one exists.
const NFD_NAME = "cafe\u0301.txt";
const NFC_NAME = "caf\u00e9.txt";

/** Every planted file, relative to R. `ws/src/main.ts ` ends in a blank. */
const FILES: readonly string[] = [
  "ws/src/main.ts",
  "ws/src/main.ts ",
  "ws/main.ts",
  "ws/my docs/readme.md",
  "ws/~/h.txt",
  "ws/a\\b.txt",
  "ws/x.txt",
  `ws/${NFD_NAME}`,
  "home/h.txt",
  "home/a\\b.txt",
  "home/a/b.txt",
  "home/.xum/x.md",
  "home/x.txt",
  "xumhome/x.md",
  "outside/other.txt",
  "outside/x.txt",
  "outside/deep/f.txt",
];

/** Planted folders that hold nothing, relative to R: a failed write must never remove one. */
const EMPTY_FOLDERS: readonly string[] = ["ws/empty"];

/** Folder links, relative to R: `link/..` lexically is the link's folder, physically `outside`. */
const LINKS: Readonly<Record<string, string>> = {
  "ws/link": "outside/deep",
  "home/link": "outside/deep",
};

/** What a planted file holds: its own name, so a read shows which file came back. */
const plantedContent = (relative: string) => `ID:${relative}\nANCHOR\n`;

/** An entry as the snapshot records it: a folder, a file and its text, or a link and its target. */
type Entry = string;
const DIR: Entry = "dir";
const fileEntry = (content: string): Entry => `file:${content}`;

/** The planted world, keyed like the snapshot: relative to the walk's top. */
function plantedEntries(w: World): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const addFolders = (relative: string) => {
    const names = relative.split("/");
    for (let depth = 1; depth < names.length; depth++) {
      entries.set(names.slice(0, depth).join("/"), DIR);
    }
  };
  const fromTop = (relative: string) => path.posix.relative(w.top, `${w.root}/${relative}`);
  for (const folder of ["ws", "home", "xumhome", "outside", ...EMPTY_FOLDERS]) {
    addFolders(`${fromTop(folder)}/`);
    entries.set(fromTop(folder), DIR);
  }
  for (const file of FILES) {
    addFolders(fromTop(file));
    entries.set(fromTop(file), fileEntry(plantedContent(file)));
  }
  for (const [link, target] of Object.entries(LINKS)) {
    entries.set(fromTop(link), `link:${w.root}/${target}`);
  }
  return entries;
}

const WORLDS_FOLDER = fs.realpathSync(os.tmpdir());
const WORLD_NAME = "xum-oracle-file-tool-path";

/**
 * The world of one runtime's run: its own temp folder for this Vitest worker (histories in a file
 * run one at a time, and the runtimes of one history run at once).
 */
function worldFor(kind: RuntimeKind): World {
  return worldAt(
    path.posix.join(WORLDS_FOLDER, `${WORLD_NAME}-${process.pid}-${threadId}-${kind}`)
  );
}

/**
 * The world as the trace names it, where the model names files: the driver records a run's top
 * folder by this name, the process and runtime left out, so a history gives the same trace in
 * every process and on every runtime (the gap check compares two runs of the unchanged code). The
 * folder keeps its place, so a request that nests W in W names the same folders in both.
 */
const RECORDED_WORLD = worldAt(path.posix.join(WORLDS_FOLDER, WORLD_NAME));

/** `value` with the name of the world's top in its strings (paths and keys) as RECORDED_WORLD's. */
function asRecorded<T>(value: T, w: World): T {
  const name = path.posix.basename(w.top);
  return JSON.parse(
    JSON.stringify(value, (_key, field: unknown) =>
      typeof field === "string" ? field.replaceAll(name, WORLD_NAME) : field
    )
  ) as T;
}

/** Plants the world afresh, removing whatever an earlier history left. */
function plantWorld(w: World): void {
  fs.rmSync(w.top, { recursive: true, force: true });
  fs.rmSync(`${w.top}.tmp`, { recursive: true, force: true });
  fs.mkdirSync(`${w.top}.tmp`, { recursive: true });
  for (const folder of [
    w.ws,
    w.home,
    w.xumHome,
    w.outside,
    ...EMPTY_FOLDERS.map((f) => `${w.root}/${f}`),
  ])
    fs.mkdirSync(folder, { recursive: true });
  for (const file of FILES) {
    const absolute = `${w.root}/${file}`;
    fs.mkdirSync(path.posix.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, plantedContent(file));
  }
  for (const [link, target] of Object.entries(LINKS)) {
    fs.symlinkSync(`${w.root}/${target}`, `${w.root}/${link}`);
  }
}

/**
 * Every entry under the top (lstat, so a link is recorded, not followed). The atomic write's
 * `.mux-tmp.*` siblings are the atomic-write oracle's, so the walk leaves them out, except for
 * the folder-write law (`temps`), which owes that a write onto a folder leaves no temp file
 * anywhere. A temp's random suffix is recorded as `*`, so a trace holds no random name.
 */
function snapshot(w: World, { temps = false }: { temps?: boolean } = {}): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const walk = (folder: string) => {
    for (const found of fs.readdirSync(folder)) {
      const temp = found.includes(".mux-tmp.");
      if (temp && !temps) continue;
      const name = temp ? found.replace(/\.mux-tmp\..*$/, ".mux-tmp.*") : found;
      const absolute = path.posix.join(folder, found);
      const relative = path.posix.relative(w.top, path.posix.join(folder, name));
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) entries.set(relative, `link:${fs.readlinkSync(absolute)}`);
      else if (stat.isDirectory()) {
        entries.set(relative, DIR);
        walk(absolute);
      } else entries.set(relative, fileEntry(fs.readFileSync(absolute, "utf8")));
    }
  };
  walk(w.top);
  return entries;
}

interface Change {
  key: string;
  before: Entry | null;
  after: Entry | null;
}

function changesBetween(before: Map<string, Entry>, after: Map<string, Entry>): Change[] {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  return keys
    .filter((key) => before.get(key) !== after.get(key))
    .map((key) => ({ key, before: before.get(key) ?? null, after: after.get(key) ?? null }));
}

// ---------------------------------------------------------------------------------------------
// Requests: a prefix, a route of names (most of them reach planted files from some folder), up to
// two extra names spliced in, a separator, a tail, and now and then a NUL.
// ---------------------------------------------------------------------------------------------

const PREFIXES = {
  "": () => "",
  "./": () => "./",
  "../": () => "../",
  "~": () => "~",
  "~/": () => "~/",
  "~\\": () => "~\\",
  W: (w: World) => w.ws,
  "W/": (w: World) => `${w.ws}/`,
  "W//": (w: World) => `${w.ws}//`,
  "//W/": (w: World) => `/${w.ws}/`,
  "W/~/": (w: World) => `${w.ws}/~/`,
  "W/ ": (w: World) => `${w.ws}/ `,
  "W/W/": (w: World) => `${w.ws}/${w.ws}/`,
  "R/": (w: World) => `${w.root}/`,
  "H/": (w: World) => `${w.home}/`,
  " ": () => " ",
  "\t": () => "\t",
} satisfies Record<string, (w: World) => string>;
type PrefixToken = keyof typeof PREFIXES;
const PREFIX_TOKENS = Object.keys(PREFIXES) as PrefixToken[];

const ROUTES: readonly (readonly string[])[] = [
  [],
  ["src", "main.ts"],
  ["main.ts"],
  ["src", "main.ts "],
  ["my docs", "readme.md"],
  ["~", "h.txt"],
  ["a\\b.txt"],
  ["a", "b.txt"],
  ["x.txt"],
  ["h.txt"],
  ["link", "f.txt"],
  ["link", "..", "x.txt"],
  ["src"],
  [NFD_NAME],
  [NFC_NAME],
  ["SRC", "main.ts"],
  [".xum", "x.md"],
  [".mux", "x.md"],
  [".cmux", "x.md"],
  ["x.md"],
  ["ws", "src", "main.ts"],
  ["outside", "other.txt"],
  ["outside", "x.txt"],
  ["outside", "x.txt"],
  ["home", "h.txt"],
  ["other.txt"],
  ["deep", "f.txt"],
  ["new dir", "x.txt"],
  ["new.txt"],
  ["src", "new.txt"],
  ["my docs", "new.txt"],
  ["n1", "n2", "n.txt"],
  ["empty"],
];

/** The route of these names, by its index. */
function route(...names: string[]): number {
  const index = ROUTES.findIndex(
    (candidate) => candidate.length === names.length && candidate.every((n, i) => n === names[i])
  );
  if (index === -1) throw new Error(`no route ${JSON.stringify(names)}`);
  return index;
}

const EXTRAS = {
  ".": ".",
  "": "",
  "..": "..",
  " ": " ",
  "~": "~",
  "~u": "~u",
  "zz/..": "zz/..",
  "link/..": "link/..",
  // Longer than a name may be (255 bytes on Linux).
  long: "n".repeat(300),
  // A name on Linux; only Windows expands it to the home.
  userprofile: "%USERPROFILE%",
} satisfies Record<string, string>;
type ExtraToken = keyof typeof EXTRAS;
const EXTRA_TOKENS = Object.keys(EXTRAS) as ExtraToken[];

// Weighted: a plain `/` and no tail most often.
const SEPARATORS = ["/", "/", "/", "//", "\\"] as const;
type Separator = (typeof SEPARATORS)[number];
const TAILS = ["", "", "", "/", " ", "\n", "/.", " /"] as const;
type Tail = (typeof TAILS)[number];

interface RequestSpec {
  prefix: PrefixToken;
  route: number;
  extras: { at: number; extra: ExtraToken }[];
  sep: Separator;
  tail: Tail;
  nul: boolean;
}

const RUNTIMES = ["local", "ssh", "docker"] as const;
type RuntimeKind = (typeof RUNTIMES)[number];
type ToolName = "read" | "insert" | "replace";

/**
 * When a file tool's call is aborted, as the user's Stop aborts it: before the call starts, or as soon
 * as the call asks the host to resolve its path (SSH's login shell), while that resolve runs.
 */
type AbortPoint = "before" | "resolve";

interface Op {
  tool: ToolName;
  request: RequestSpec;
  /** Only the abort law's histories abort a call. */
  abort?: AbortPoint;
}

interface PathHistory {
  runtime: RuntimeKind;
  ops: Op[];
}

/** The names a request joins: its route with the extra names spliced in. */
function requestNames(spec: RequestSpec): string[] {
  const names = [...ROUTES[spec.route]];
  for (const { at, extra } of spec.extras) {
    names.splice(Math.min(at, names.length), 0, EXTRAS[extra]);
  }
  return names;
}

/** The request text: shared by the driver, which sends it, and the model, which names its file. */
function requestText(spec: RequestSpec, w: World): string {
  const body = requestNames(spec).join(spec.sep) + (spec.nul ? "\u0000" : "");
  return PREFIXES[spec.prefix](w) + body + spec.tail;
}

// ---------------------------------------------------------------------------------------------
// The model: the file a request names. It knows nothing of corrections or of production's path
// code. Each rule is one sentence of the laws, with its authority.
// ---------------------------------------------------------------------------------------------

// legacyMux.ts LOCAL_PRODUCT_HOME_DIR_NAMES: the compat contract for `~/.xum` and the legacy homes.
const PRODUCT_HOMES: readonly string[] = [".xum", ".mux", ".cmux"];

interface Naming {
  /** The path the request names before links are followed (`..` is text: decision PR5 A). */
  lexical: string;
  /** The file a tool must open: the lexical path with the world's folder links followed. */
  file: string;
  /** Whether the request names the Xum home (the local compat rule). */
  productHome: boolean;
}

/**
 * What follows the product home in `rest`, when its first name (empty and `.` names dropped, so
 * `~//.xum` is the home too: F11) is one.
 */
function productHomeRest(rest: string, separators: RegExp): string | undefined {
  const names = rest.split(separators);
  const first = names.findIndex((name) => name !== "" && name !== ".");
  return first !== -1 && PRODUCT_HOMES.includes(names[first])
    ? names.slice(first + 1).join("/")
    : undefined;
}

function named(text: string, w: World, runtime: RuntimeKind): Naming {
  // Blanks at either end of a request are dropped (decision PR4 B: keep the trim).
  const asked = text.trim();
  const local = runtime === "local";
  let base = w.ws;
  let rest = asked;
  let separators = /\//;
  let productHome = false;
  if (asked === "~" || asked.startsWith("~/")) {
    // A first name of `~` is the home: the user's on local, the remote user's on SSH and Docker.
    base = w.home;
    rest = asked.slice(2);
    const inXumHome = local ? productHomeRest(rest, /\//) : undefined;
    if (inXumHome !== undefined) {
      [base, rest, productHome] = [w.xumHome, inXumHome, true];
    }
  } else if (asked.startsWith("~\\")) {
    // Decision PR6 A: `\` separates names only in the documented Windows form `~\.xum`, and only
    // locally; any other `~\x` is a name in W.
    const inXumHome = local ? productHomeRest(asked.slice(2), /[/\\]/) : undefined;
    if (inXumHome !== undefined) {
      [base, rest, separators, productHome] = [w.xumHome, inXumHome, /[/\\]/, true];
    }
  } else if (asked.startsWith("/")) {
    base = "/";
  }
  const names = base.split("/").filter((name) => name !== "");
  for (const name of rest.split(separators)) {
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  const lexical = `/${names.join("/")}`;
  return { lexical, file: followLinks(lexical, w), productHome };
}

function followLinks(lexical: string, w: World): string {
  for (const [link, target] of Object.entries(LINKS)) {
    const at = `${w.root}/${link}`;
    if (lexical === at || lexical.startsWith(`${at}/`)) {
      return `${w.root}/${target}${lexical.slice(at.length)}`;
    }
  }
  return lexical;
}

/** A named file as the snapshot keys it, or null when it lies outside the walk. */
function keyOf(file: string, w: World): string | null {
  const relative = path.posix.relative(w.top, file);
  return relative === "" || relative === ".." || relative.startsWith("../") ? null : relative;
}

/**
 * Whether a successful result must carry the warning (law "a rewrite says so"): the request was
 * trimmed (decision PR4 B), or it is absolute and names a file inside W, for which a
 * workspace-relative spelling saves tokens (fileCommon.ts's hint, built from the named file:
 * decision PR1 A).
 */
function rewriteOwed(text: string, naming: Naming, w: World): boolean {
  const asked = text.trim();
  return asked !== text || (asked.startsWith("/") && naming.lexical.startsWith(`${w.ws}/`));
}

// ---------------------------------------------------------------------------------------------
// The driver: the real tools on a real LocalRuntime, SSHRuntime and DockerRuntime. The remote
// host is a local bash with HOME in the world, so the remote path code and every shell command
// string are production's; only the transport is the oracle's.
// ---------------------------------------------------------------------------------------------

/** How many remote commands each world's runtime has started, by the world's top folder. */
const commandsStarted = new Map<string, number>();
/** How many of those asked the host to resolve a path, by the world's top folder. */
const resolvesStarted = new Map<string, number>();

/**
 * Whether a remote command asks the host to resolve a path. SSHRuntime expands `~` in a login
 * shell, where HOME and the profile are the remote user's, and no other file-tool command starts
 * one; the check reads the shell's options, not its script, so a reworded resolver still counts.
 */
function startsLoginShell(command: string): boolean {
  return /(?:^|[\s;&|('"])bash\s+(?:-[a-zA-Z]*l[a-zA-Z]*|--login)\b/.test(command);
}

/** How long the host holds a resolve back for an aborted call before it runs it anyway. */
const RESOLVE_HOLD_MS = 2000;

/**
 * What the host sees of one aborted call: its abort, the resolves it holds back until the call
 * returns (a slow host, as when the user stops a call during a slow SSH resolve), whether one ran
 * before the call returned, and the other commands started once the abort fired.
 */
interface AbortWatch {
  controller: AbortController;
  held: (() => void)[];
  ranEarly: boolean;
  commandsAfterAbort: number;
  exits: Promise<unknown>[];
}
const abortWatches = new Map<string, AbortWatch>();

function spawnShell(command: string, w: World, watch?: AbortWatch): SpawnResult {
  const child = spawn("bash", ["-c", command], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: w.home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  watch?.exits.push(new Promise((settled) => child.once("close", settled)));
  return { process: child };
}

/**
 * The remote host of SSH and Docker: a local bash. It counts each command it is asked to start.
 * During an aborted call, a resolve fires the abort (the "resolve" point) and waits until the call
 * returns, or RESOLVE_HOLD_MS.
 */
function localShell(command: string, w: World): Promise<SpawnResult> {
  commandsStarted.set(w.top, (commandsStarted.get(w.top) ?? 0) + 1);
  const resolves = startsLoginShell(command);
  if (resolves) resolvesStarted.set(w.top, (resolvesStarted.get(w.top) ?? 0) + 1);
  const watch = abortWatches.get(w.top);
  if (watch === undefined) return Promise.resolve(spawnShell(command, w));
  if (!resolves) {
    if (watch.controller.signal.aborted) watch.commandsAfterAbort += 1;
    return Promise.resolve(spawnShell(command, w, watch));
  }
  watch.controller.abort();
  return new Promise((resolve) => {
    const run = () => {
      clearTimeout(timer);
      resolve(spawnShell(command, w, watch));
    };
    const timer = setTimeout(() => {
      watch.held.splice(watch.held.indexOf(run), 1);
      watch.ranEarly = true;
      run();
    }, RESOLVE_HOLD_MS);
    watch.held.push(run);
  });
}

/** Starts watching an aborted op: a "before" abort fires at once. */
function watchAbort(w: World, point: AbortPoint): AbortWatch {
  const watch: AbortWatch = {
    controller: new AbortController(),
    held: [],
    ranEarly: false,
    commandsAfterAbort: 0,
    exits: [],
  };
  if (point === "before") watch.controller.abort();
  abortWatches.set(w.top, watch);
  return watch;
}

/** What an aborted op's record holds about its abort. */
interface AbortRecord {
  /** Whether the abort fired during the call. */
  fired: boolean;
  /** Whether a held resolve ran before the call returned: the call waited for it. */
  waitedForResolve: boolean;
  /** The commands, resolves aside, that started once the abort fired. */
  commandsAfterAbort: number;
}

/** Ends the watch once the call returned: the held resolves run, and every command ends. */
async function endWatch(w: World, watch: AbortWatch): Promise<AbortRecord> {
  abortWatches.delete(w.top);
  for (const run of watch.held.splice(0)) run();
  await Promise.all(watch.exits);
  return {
    fired: watch.controller.signal.aborted,
    waitedForResolve: watch.ranEarly,
    commandsAfterAbort: watch.commandsAfterAbort,
  };
}

/** An SSH transport whose host is this machine: no connection to wait for, none to lose. */
function localTransport(w: World): SSHTransport {
  return {
    spawnRemoteProcess: (command) => localShell(command, w),
    isConnectionFailure: () => false,
    acquireConnection: () => Promise.resolve(),
    getConfig: () => ({ host: "oracle" }),
    createPtySession: () => Promise.reject(new Error("no PTY in the oracle")),
    openReverseForward: () => Promise.reject(new Error("no reverse forward in the oracle")),
  };
}

/** A container whose shell is a local bash: its home is the world's, its base folder is W. */
class LocalShellDockerRuntime extends DockerRuntime {
  private readonly world: World;

  constructor(world: World) {
    super({ image: "oracle", containerName: "oracle" });
    this.world = world;
    this.containerHome = world.home;
  }

  protected override getBasePath(): string {
    return this.world.ws;
  }

  protected override spawnRemoteProcess(command: string): Promise<SpawnResult> {
    return localShell(command, this.world);
  }
}

/** The stub policy of fileCommon.test.ts's sandbox cases: writes only in W, the home closed. */
function sandboxPolicy(w: World): AgentSandboxPolicy {
  return {
    writeRoots: [w.ws],
    gitCommonDirs: [],
    denyWrite: [],
    denyRead: [w.home],
    allowRead: [w.ws],
    network: "allowlist",
    allowedHosts: [],
    allowLocalBinding: true,
  };
}

function runtimeFor(kind: RuntimeKind, w: World, sandboxed: boolean): Runtime {
  // SSH's base folder is R, as in production, where srcBaseDir holds every workspace and the
  // tools' cwd is one of them: a relative path that reached the I/O would name a file in R.
  if (kind === "ssh")
    return new SSHRuntime({ host: "oracle", srcBaseDir: w.root }, localTransport(w));
  if (kind === "docker") return new LocalShellDockerRuntime(w);
  const runtime = new LocalRuntime(w.ws);
  if (sandboxed) runtime.agentSandboxPolicy = () => sandboxPolicy(w);
  return runtime;
}

const CALL_OPTIONS: ToolExecutionOptions<unknown> = {
  toolCallId: "oracle",
  messages: [],
  context: undefined,
};

async function call(
  tool: Tool,
  input: Record<string, unknown>,
  options: ToolExecutionOptions<unknown> = CALL_OPTIONS
): Promise<unknown> {
  if (tool.execute === undefined) throw new Error("the tool has no execute");
  return tool.execute(input, options) as Promise<unknown>;
}

/**
 * One insert op: file_edit_insert after the ANCHOR line, and when that fails, again without the
 * anchor. file_edit_insert refuses an anchor in a missing file (#8255), and an agent that writes
 * a file it may not have does just this, so an insert op still creates a missing file, as one
 * anchored insert did before. Its record holds both calls' changes and the last call's result.
 */
async function callInsert(
  tool: Tool,
  input: Record<string, unknown>,
  options: ToolExecutionOptions<unknown> = CALL_OPTIONS
): Promise<unknown> {
  const anchored = await call(tool, input, options);
  if ((anchored as { success?: unknown }).success === true) return anchored;
  const { insert_after: _anchor, ...unanchored } = input;
  return call(tool, unanchored, options);
}

/** What a tool result shows about paths. */
interface ToolSummary {
  success: boolean;
  error: string | null;
  warning: string | null;
  /** file_read's text, its line numbers taken off. */
  content: string | null;
  /** The path the result reports: the diff header's `Index:` path, or a directory error's. */
  reported: string | null;
}
type Outcome = { returned: ToolSummary } | { threw: string };

const DIRECTORY_ERROR = /^Path is a directory, not a file: (.*)$/s;

function summarize(result: unknown): ToolSummary {
  const r = result as {
    success?: unknown;
    error?: unknown;
    warning?: unknown;
    content?: unknown;
    ui_only?: { file_edit?: { diff?: unknown } };
  };
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  // An error can name the atomic write's temp file, whose name is random (the atomic-write
  // oracle's), and Node's invalid-argument errors (a NUL) echo the value cut at 128 characters, so
  // where the cut falls depends on the world folder's name (the process ID). The same history
  // must give the same trace.
  const error =
    text(r.error)
      ?.replace(/\.mux-tmp\.[0-9a-z.]+/g, ".mux-tmp.*")
      .replace(/\. Received .*$/s, ". Received (the value)") ?? null;
  const diff = text(r.ui_only?.file_edit?.diff);
  const content = text(r.content);
  return {
    success: r.success === true,
    error,
    warning: text(r.warning),
    content:
      content === null
        ? null
        : content
            .split("\n")
            .map((line) => line.replace(/^\d+\t/, ""))
            .join("\n"),
    reported:
      diff !== null
        ? (/^Index: (.*)$/m.exec(diff)?.[1] ?? null)
        : error !== null
          ? (DIRECTORY_ERROR.exec(error)?.[1] ?? null)
          : null,
  };
}

async function attempt(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { returned: summarize(await run()) };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** One op as the trace records it. */
interface OpRecord {
  request: string;
  outcome: Outcome;
  changes: Change[];
  /** A file_read of the path the result reported, when it reported one (law L4 only). */
  fedBack: Outcome | null;
  /** The remote commands the op started (the NUL law only). */
  commands?: number;
  /** The remote commands the op started that resolve a path (the SSH resolve law only). */
  resolves?: number;
  /** How an aborted op's abort went (the abort law only). */
  aborted?: AbortRecord;
}

interface DriveOptions {
  sandboxed?: boolean;
  feedBack?: boolean;
  countCommands?: boolean;
  countResolves?: boolean;
}

/** HOME and the Xum home point into the world while its ops run, so no real file is touched. */
async function withWorldEnv<T>(w: World, run: () => Promise<T>): Promise<T> {
  const saved = {
    HOME: process.env.HOME,
    XUM_ROOT: process.env.XUM_ROOT,
    MUX_ROOT: process.env.MUX_ROOT,
  };
  process.env.HOME = w.home;
  process.env.XUM_ROOT = w.xumHome;
  delete process.env.MUX_ROOT;
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** One runtime's ops in its own freshly planted world: one record per op. */
async function driveOne(
  plan: PathHistory,
  kind: RuntimeKind,
  w: World,
  options: DriveOptions
): Promise<OpRecord[]> {
  plantWorld(w);
  const config: ToolConfiguration = {
    // Docker's tools get W spelled with a trailing slash, the others without: the spelling of the
    // workspace folder never changes which file a request names (the every-runtime law sees it).
    cwd: kind === "docker" ? `${w.ws}/` : w.ws,
    runtime: runtimeFor(kind, w, options.sandboxed === true),
    sessionLocks: nodeSessionLocks,
    runtimeTempDir: `${w.top}.tmp`,
  };
  const tools = {
    read: createFileReadTool(config),
    insert: createFileEditInsertTool(config),
    replace: createFileEditReplaceStringTool(config),
  };
  const records: OpRecord[] = [];
  let before = snapshot(w);
  const started = () => commandsStarted.get(w.top) ?? 0;
  const resolved = () => resolvesStarted.get(w.top) ?? 0;
  let startedBefore = started();
  for (const [index, op] of plan.ops.entries()) {
    const resolvedBefore = resolved();
    const request = requestText(op.request, w);
    const input: Record<ToolName, Record<string, unknown>> = {
      read: { path: request },
      insert: { path: request, content: `MARK${index}\n`, insert_after: "ANCHOR\n" },
      replace: { path: request, old_string: "ANCHOR", new_string: "REPLACED" },
    };
    const watch = op.abort === undefined ? undefined : watchAbort(w, op.abort);
    const callOptions =
      watch === undefined
        ? CALL_OPTIONS
        : { ...CALL_OPTIONS, abortSignal: watch.controller.signal };
    const outcome = await attempt(() =>
      op.tool === "insert"
        ? callInsert(tools.insert, input.insert, callOptions)
        : call(tools[op.tool], input[op.tool], callOptions)
    );
    const aborted = watch === undefined ? undefined : await endWatch(w, watch);
    const resolves = resolved() - resolvedBefore;
    const after = snapshot(w);
    const reported = "returned" in outcome ? outcome.returned.reported : null;
    const fedBack =
      options.feedBack === true && reported !== null
        ? await attempt(() => call(tools.read, { path: reported }))
        : null;
    const commands = started() - startedBefore;
    records.push({
      request,
      outcome,
      changes: changesBetween(before, after),
      fedBack,
      ...(options.countCommands === true && { commands }),
      ...(options.countResolves === true && { resolves }),
      ...(aborted !== undefined && { aborted }),
    });
    before = after;
    startedBefore = started();
  }
  return records;
}

/**
 * Runs the ops on each runtime at once, each in its own world, and records each world and one
 * checkpoint per runtime and op, in runtime order. Only the local runtime reads HOME and the Xum
 * home from the process (the remote shells get HOME from the transport, the container its home
 * from the seam), so the process points them into the local world, or the only one.
 */
function driveOn(kinds: (plan: PathHistory) => readonly RuntimeKind[], options: DriveOptions = {}) {
  return async (plan: PathHistory, observe: (checkpoint: string, value: unknown) => void) => {
    const runs = kinds(plan).map((kind) => ({ kind, w: worldFor(kind) }));
    const envWorld = (runs.find((run) => run.kind === "local") ?? runs[0]).w;
    try {
      const records = await withWorldEnv(envWorld, () =>
        Promise.all(runs.map((run) => driveOne(plan, run.kind, run.w, options)))
      );
      for (const [at, run] of runs.entries()) {
        for (const [index, record] of records[at].entries()) {
          observe(`${run.kind} ${index}`, asRecorded(record, run.w));
        }
      }
    } finally {
      for (const { w } of runs) {
        fs.rmSync(w.top, { recursive: true, force: true });
        fs.rmSync(`${w.top}.tmp`, { recursive: true, force: true });
      }
    }
  };
}

const onPlanRuntime = (plan: PathHistory): readonly RuntimeKind[] => [plan.runtime];
const onEveryRuntime = (): readonly RuntimeKind[] => RUNTIMES;

type Trace = readonly { checkpoint: string; value: unknown }[];

function recordOf(trace: Trace, checkpoint: string): OpRecord | undefined {
  return trace.find((observation) => observation.checkpoint === checkpoint)?.value as
    | OpRecord
    | undefined;
}

/** An op that threw breaks "no throw" before any other law can judge it. */
function returned(
  trace: Trace,
  checkpoint: string,
  law: string
): { record: OpRecord; summary: ToolSummary } | { verdict: Verdict } {
  const record = recordOf(trace, checkpoint);
  if (record === undefined) {
    return { verdict: violation(checkpoint, "the driver recorded no result", law) };
  }
  if ("threw" in record.outcome) {
    return { verdict: violation(checkpoint, `the tool threw ${record.outcome.threw}`, "no throw") };
  }
  if (record.fedBack !== null && "threw" in record.fedBack) {
    return {
      verdict: violation(checkpoint, `the fed-back read threw ${record.fedBack.threw}`, "no throw"),
    };
  }
  return { record, summary: record.outcome.returned };
}

// ---------------------------------------------------------------------------------------------
// The history grammar, and the states the laws need.
// ---------------------------------------------------------------------------------------------

function requestArbWith(nul: fc.Arbitrary<boolean>): fc.Arbitrary<RequestSpec> {
  return fc.record({
    prefix: fc.constantFrom(...PREFIX_TOKENS),
    route: fc.nat({ max: ROUTES.length - 1 }),
    extras: fc.array(
      fc.record({ at: fc.nat({ max: 3 }), extra: fc.constantFrom(...EXTRA_TOKENS) }),
      {
        maxLength: 2,
      }
    ),
    sep: fc.constantFrom(...SEPARATORS),
    tail: fc.constantFrom(...TAILS),
    nul,
  });
}
const someNul = fc.constantFrom(
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  true
);

// A remote op starts two to four shells (a few hundred milliseconds on a loaded host) and a local
// op none, so one generated history in twenty runs remotely; the constructed histories put every
// remote shape into every campaign.
const runtimeArb: fc.Arbitrary<RuntimeKind> = fc.oneof(
  { arbitrary: fc.constant<RuntimeKind>("local"), weight: 38 },
  { arbitrary: fc.constant<RuntimeKind>("ssh"), weight: 1 },
  { arbitrary: fc.constant<RuntimeKind>("docker"), weight: 1 }
);

function historyArb(
  tools: readonly ToolName[],
  runtimes: fc.Arbitrary<RuntimeKind>,
  {
    maxOps = 3,
    nul = someNul,
    abort,
  }: { maxOps?: number; nul?: fc.Arbitrary<boolean>; abort?: fc.Arbitrary<AbortPoint> } = {}
): fc.Arbitrary<PathHistory> {
  const tool = fc.constantFrom(...tools);
  const request = requestArbWith(nul);
  // Only the abort law asks for aborts, so every other law's ops keep their shape.
  const opArb: fc.Arbitrary<Op> =
    abort === undefined ? fc.record({ tool, request }) : fc.record({ tool, request, abort });
  return fc.record({
    runtime: runtimes,
    ops: fc.array(opArb, { minLength: 1, maxLength: maxOps }),
  });
}

const req = (
  prefix: PrefixToken,
  names: readonly string[],
  more: Partial<RequestSpec> = {}
): RequestSpec => ({
  prefix,
  route: route(...names),
  extras: [],
  sep: "/",
  tail: "",
  nul: false,
  ...more,
});
const op = (tool: ToolName, request: RequestSpec, abort?: AbortPoint): Op =>
  abort === undefined ? { tool, request } : { tool, request, abort };

/**
 * Whether fileCommon hands the runtime a path that starts from the home: on SSH only a first name
 * of `~` does (a backslash separates no names there), and every other request reaches the runtime
 * as an absolute path, W's or the root's.
 */
const startsFromHome = (asked: string) => asked === "~" || asked.startsWith("~/");

const STATES = {
  "a W-joined path whose rest starts with a slash": (s) => s.joinedRest?.startsWith("/") === true,
  "a W-joined path whose rest starts with a tilde": (s) => s.joinedRest?.startsWith("~") === true,
  "a W-joined path whose rest starts with a blank": (s) => /^\s/.test(s.joinedRest ?? ""),
  "a request with blanks at an end": (s) => s.text.trim() !== s.text,
  "a backslash after ~/": (s) => s.asked.startsWith("~/") && s.asked.includes("\\"),
  "a request that starts with ~\\": (s) => s.asked.startsWith("~\\"),
  "the Xum home behind an empty name": (s) =>
    s.naming.productHome && !/^~[/\\]\.(?:xum|mux|cmux)(?:[/\\]|$)/.test(s.asked),
  "a folder link before ..": (s) => /(?:^|[/\\])link[/\\]+\.\.(?:[/\\]|$)/.test(s.asked),
  // A project's own `.xum` folder (project metadata, tool_env, skills) is a folder in W, not the
  // Xum home: only `~/` names the home.
  "a relative request into a folder named .xum, .mux or .cmux": (s) =>
    s.runtime === "local" && /^\.{1,2}\/\.(?:xum|mux|cmux)(?:\/|$)/.test(s.asked),
  "an SSH op": (s) => s.runtime === "ssh",
  "a Docker op": (s) => s.runtime === "docker",
  "a remote ~/.xum request": (s) =>
    s.runtime !== "local" && /^~\/\.(?:xum|mux|cmux)(?:\/|$)/.test(s.asked),
  "an edit in a folder with a blank": (s) =>
    s.op.tool !== "read" && /\/(?:my docs|new dir)\//.test(s.naming.lexical),
  "an insert into a planted file through W/": (s) =>
    s.op.tool === "insert" &&
    s.joinedRest !== undefined &&
    plantedEntries(s.w)
      .get(keyOf(s.naming.file, s.w) ?? "")
      ?.startsWith("file:") === true,
  "an edit of a name that ends in a blank": (s) =>
    s.op.tool !== "read" && /\s$/.test(s.naming.file),
  "an edit of a file in a ~ folder": (s) =>
    s.op.tool !== "read" && s.naming.lexical.includes("/~/"),
  "a request with a NUL": (s) => s.text.includes("\u0000"),
  "a name longer than a file system allows": (s) => s.text.includes(EXTRAS.long),
  "a write of an over-long name below a missing folder": (s) => {
    const key = s.op.tool === "read" ? null : keyOf(s.naming.file, s.w);
    if (key === null) return false;
    const longAt = key.split("/").findIndex((name) => name.length > 255);
    const planted = plantedEntries(s.w);
    // A folder above the over-long name that the write must create.
    return (
      longAt > 0 &&
      ancestorsOf(key)
        .slice(0, longAt)
        .some((folder) => !planted.has(folder))
    );
  },
  "a write of an over-long name into an empty folder": (s) => {
    const key = s.op.tool === "read" ? null : keyOf(s.naming.file, s.w);
    const names = key?.split("/") ?? [];
    const longAt = names.findIndex((name) => name.length > 255);
    const emptyKeys = EMPTY_FOLDERS.map((folder) => keyOf(`${s.w.root}/${folder}`, s.w));
    return longAt > 0 && emptyKeys.includes(names.slice(0, longAt).join("/"));
  },
  "a write with a NUL below a missing folder": (s) => {
    const key =
      s.op.tool === "read" || !s.text.includes("\u0000") ? null : keyOf(s.naming.file, s.w);
    const planted = plantedEntries(s.w);
    return key !== null && ancestorsOf(key).some((folder) => !planted.has(folder));
  },
  "a request that ends in two slashes": (s) => s.asked.endsWith("//"),
  "a write outside W": (s) => s.op.tool !== "read" && !s.naming.file.startsWith(`${s.w.ws}/`),
  "a read in the home folder": (s) =>
    s.op.tool === "read" && s.naming.file.startsWith(`${s.w.home}/`),
  "a resolve aborted before it starts": (s) =>
    s.op.abort === "before" && s.runtime !== "local" && startsFromHome(s.asked),
  "an abort while a resolve runs": (s) =>
    s.op.abort === "resolve" &&
    s.runtime === "ssh" &&
    startsFromHome(s.asked) &&
    !s.text.includes("\u0000"),
  "an aborted edit of a ~ path on Docker": (s) =>
    s.op.abort === "before" &&
    s.op.tool !== "read" &&
    s.runtime === "docker" &&
    startsFromHome(s.asked),
  "an aborted read of a ~ path": (s) =>
    s.op.abort !== undefined &&
    s.op.tool === "read" &&
    s.runtime !== "local" &&
    startsFromHome(s.asked),
  "an aborted insert of a missing file": (s) =>
    s.op.abort !== undefined &&
    s.op.tool === "insert" &&
    !plantedEntries(s.w).has(keyOf(s.naming.file, s.w) ?? ""),
} satisfies Record<string, (s: OpSituation) => boolean>;
type StateName = keyof typeof STATES;

/** One op of a plan, with what the model says about it: what the state predicates read. */
interface OpSituation {
  op: Op;
  runtime: RuntimeKind;
  w: World;
  text: string;
  asked: string;
  naming: Naming;
  /** The rest after `W/`, when the trimmed request starts with it. */
  joinedRest: string | undefined;
}

function situations(plan: PathHistory, runtimes: readonly RuntimeKind[]): OpSituation[] {
  const w = RECORDED_WORLD;
  return runtimes.flatMap((runtime) =>
    plan.ops.map((planned) => {
      const text = requestText(planned.request, w);
      const asked = text.trim();
      return {
        op: planned,
        runtime,
        w,
        text,
        asked,
        naming: named(text, w, runtime),
        joinedRest: asked.startsWith(`${w.ws}/`) ? asked.slice(w.ws.length + 1) : undefined,
      };
    })
  );
}

/** The declared and measured states that a plan enters, for one property's lists. */
function reachedOf(
  runtimes: (plan: PathHistory) => readonly RuntimeKind[],
  names: readonly StateName[]
) {
  return (plan: PathHistory): StateName[] => {
    const all = situations(plan, runtimes(plan));
    return names.filter((name) => all.some((situation) => STATES[name](situation)));
  };
}

// ---------------------------------------------------------------------------------------------
// The laws' names, and what every check shares.
// ---------------------------------------------------------------------------------------------

const READ_LAW = "the file read is the file named";
const EDIT_LAW = "an edit changes only the file named";
const REWRITE_LAW = "a rewrite says so";
const REPORT_LAW = "a reported path names the same file";
const SANDBOX_LAW = "the sandbox decides about the file named";
const NO_THROW = "no throw";
const RUNTIMES_LAW = "every runtime names the same file";
const FAILED_WRITE_LAW = "a failed write leaves no folder of its own";
const FAILED_WRITE_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";

const TOOL_AUTHORITY =
  'toolDefinitions.ts: file_edit_* take "File path (absolute or workspace-relative)" and file_read "File path (absolute or relative)"; fileCommon.ts resolvePathWithinCwd: "bash reaches the same files, so file tools resolve the exact path asked for".';
const NAMING_AUTHORITY = `${DECISION}: PR1 A (the redundant-prefix correction never changes which file opens: the path resolves as POSIX names it, and the token-saving hint is built from that result), PR4 B (blanks at either end of a request are dropped, and the warning says so), PR5 A (\`..\` after a folder link is text on every runtime), PR6 A (a backslash after \`~/\` is a separator only in the documented \`~\\.xum\` form) and F11 (\`~//.xum\` is the Xum home too). legacyMux.ts getLocalProductHomeTildeSuffix: \`~/.xum\`, \`~/.mux\` and \`~/.cmux\` name the local Xum home.`;
const LINUX_LIMITS =
  "Linux file systems only (case-sensitive, no Unicode normalization); devcontainer and Windows are not generated (devcontainer's `~` is the container user's home: decision PR2 A, checked by DevcontainerRuntime.test.ts). HOME is always set; a world without a home is not generated. Folder links only: a link at the last name, and a dangling or looping link, are not generated. No name holds a `'` (the warning quotes spellings in single quotes) or a line break. At most two extra names and one `..` above R.";

/** The model's view of each op on one runtime. */
interface OpExpectation {
  checkpoint: string;
  text: string;
  naming: Naming;
  key: string | null;
}

function expectations(plan: PathHistory, runtime: RuntimeKind): OpExpectation[] {
  const w = RECORDED_WORLD;
  return plan.ops.map((planned, index) => {
    const text = requestText(planned.request, w);
    const naming = named(text, w, runtime);
    return { checkpoint: `${runtime} ${index}`, text, naming, key: keyOf(naming.file, w) };
  });
}

const quote = (text: string) => JSON.stringify(text);

// ---------------------------------------------------------------------------------------------
// L1: the file read is the file named.
// ---------------------------------------------------------------------------------------------

const READ_STATES = [
  "a W-joined path whose rest starts with a slash",
  "a W-joined path whose rest starts with a tilde",
  "a W-joined path whose rest starts with a blank",
  "a request with blanks at an end",
  "a backslash after ~/",
  "a request that starts with ~\\",
  "the Xum home behind an empty name",
  "a folder link before ..",
  "an SSH op",
  "a Docker op",
  "a remote ~/.xum request",
  "a request that ends in two slashes",
  "a relative request into a folder named .xum, .mux or .cmux",
] as const satisfies readonly StateName[];
const READ_MEASURED = [
  "a request with a NUL",
  "a name longer than a file system allows",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-read",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/DockerRuntime.ts#DockerRuntime.quoteForRemote",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/runtime/tildeExpansion.ts#quoteForSSH",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every world of planted files and folder links and every request on local, SSH and Docker, when the file the request names is a regular file, file_read returns its content; when it is missing or a folder, file_read fails; a read changes nothing, and no request returns another file's content. The file a request names: blanks at either end drop; a first name of `~` is the home (locally, `~/` then `.xum`, `.mux` or `.cmux` as the first name, empty and `.` names left out, is the Xum home, and so is the documented `~\\.xum` form, where `\\` separates names); any other request starting with `/` is absolute and the rest is under W; empty and `.` names drop and `..` drops the name before it, as text; then folder links are followed. Every other character belongs to a name.",
    authority: `${TOOL_AUTHORITY} ${NAMING_AUTHORITY}`,
    limits: LINUX_LIMITS,
  },
  histories: {
    arbitrary: historyArb(["read"], runtimeArb),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: READ_STATES,
    measured: READ_MEASURED,
    constructed: [
      {
        name: "a read of W//src/main.ts",
        enters: ["a W-joined path whose rest starts with a slash"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("W//", ["src", "main.ts"]))],
        }),
      },
      {
        name: "a read of W/W/src/main.ts on Docker",
        enters: ["a W-joined path whose rest starts with a slash", "a Docker op"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [op("read", req("W/W/", ["src", "main.ts"]))],
        }),
      },
      {
        name: "a read of W/~/h.txt",
        enters: ["a W-joined path whose rest starts with a tilde"],
        build: (): PathHistory => ({ runtime: "local", ops: [op("read", req("W/~/", ["h.txt"]))] }),
      },
      {
        name: "a read of W/ src/main.ts on SSH",
        enters: ["a W-joined path whose rest starts with a blank", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("read", req("W/ ", ["src", "main.ts"]))],
        }),
      },
      {
        name: "a read of src/main.ts with a blank after it",
        enters: ["a request with blanks at an end"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("", ["src", "main.ts"], { tail: " " }))],
        }),
      },
      {
        name: "a read of ~/a\\b.txt and of ~/.xum\\x.md",
        enters: ["a backslash after ~/"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("read", req("~/", ["a\\b.txt"])),
            op("read", req("~/", [".xum", "x.md"], { sep: "\\" })),
          ],
        }),
      },
      {
        name: "a read of ~\\h.txt and of ~\\.xum\\x.md",
        enters: ["a request that starts with ~\\"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("read", req("~\\", ["h.txt"])),
            op("read", req("~\\", [".xum", "x.md"], { sep: "\\" })),
          ],
        }),
      },
      {
        name: "a read of ~//.xum/x.md and of ~/./.xum/x.md",
        enters: ["the Xum home behind an empty name"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("read", req("~/", [".xum", "x.md"], { extras: [{ at: 0, extra: "" }] })),
            op("read", req("~/", [".xum", "x.md"], { extras: [{ at: 0, extra: "." }] })),
          ],
        }),
      },
      {
        name: "a read of ./.xum/x.md and of ../.mux/x.md",
        enters: ["a relative request into a folder named .xum, .mux or .cmux"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("./", [".xum", "x.md"])), op("read", req("../", [".mux", "x.md"]))],
        }),
      },
      {
        name: "a read of ~/link/../x.txt on SSH",
        enters: ["a folder link before ..", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("read", req("~/", ["link", "..", "x.txt"]))],
        }),
      },
      {
        name: "a read of %USERPROFILE%/x.txt",
        enters: [],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("", ["x.txt"], { extras: [{ at: 0, extra: "userprofile" }] }))],
        }),
      },
      {
        name: "a read of ~/.xum/x.md on Docker",
        enters: ["a remote ~/.xum request", "a Docker op"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [op("read", req("~/", [".xum", "x.md"]))],
        }),
      },
      {
        name: "a read of x.txt// on SSH",
        enters: ["a request that ends in two slashes", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("read", req("", ["x.txt"], { extras: [{ at: 1, extra: "" }], tail: "/" }))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, [...READ_STATES, ...READ_MEASURED]),
  // The model: for each read, the planted file's text, or null when the request names no file.
  model: (plan) => {
    const planted = plantedEntries(RECORDED_WORLD);
    return expectations(plan, plan.runtime).map((expected) => {
      const entry = expected.key === null ? undefined : planted.get(expected.key);
      return { ...expected, content: entry?.startsWith("file:") === true ? entry.slice(5) : null };
    });
  },
  driver: driveOn(onPlanRuntime),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, READ_LAW);
      if ("verdict" in result) return result.verdict;
      const { record, summary } = result;
      if (record.changes.length > 0) {
        return violation(
          owed.checkpoint,
          `the read of ${quote(owed.text)} changed ${record.changes[0].key}`,
          READ_LAW
        );
      }
      if (owed.content === null) {
        if (summary.success) {
          return violation(
            owed.checkpoint,
            `${quote(owed.text)} names ${owed.naming.file}, which is no file, yet the read returned ${quote(summary.content ?? "")}`,
            READ_LAW
          );
        }
        continue;
      }
      if (!summary.success) {
        return violation(
          owed.checkpoint,
          `${quote(owed.text)} names the file ${owed.naming.file}, and the read failed: ${summary.error}`,
          READ_LAW
        );
      }
      if (summary.content !== owed.content) {
        return violation(
          owed.checkpoint,
          `the read of ${quote(owed.text)} returned another file's text`,
          READ_LAW,
          { actual: summary.content, expected: owed.content }
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the read returns README's text for src/main.ts",
      law: READ_LAW,
      history: { constructed: "a read of src/main.ts with a blank after it" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0" && "returned" in record.outcome
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: {
                    returned: {
                      ...record.outcome.returned,
                      content: plantedContent("ws/my docs/readme.md"),
                    },
                  },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L2: an edit changes only the file named.
// ---------------------------------------------------------------------------------------------

/** The folders above a key, each a key too. */
function ancestorsOf(key: string): string[] {
  const names = key.split("/");
  return names.slice(0, -1).map((_, depth) => names.slice(0, depth + 1).join("/"));
}

/** Whether `changes` are the named file's own change plus the folders created on its way. */
function editVerdict(
  checkpoint: string,
  owed: OpExpectation,
  record: OpRecord,
  summary: ToolSummary,
  law: string
): Verdict | undefined {
  if (!summary.success) {
    return record.changes.length === 0
      ? undefined
      : violation(
          checkpoint,
          `the failed edit of ${quote(owed.text)} changed ${record.changes[0].key}`,
          law
        );
  }
  const ancestors = new Set(owed.key === null ? [] : ancestorsOf(owed.key));
  for (const change of record.changes) {
    if (change.key === owed.key) continue;
    if (ancestors.has(change.key) && change.before === null && change.after === DIR) continue;
    return violation(
      checkpoint,
      `the edit of ${quote(owed.text)}, which names ${owed.naming.file}, changed ${change.key}`,
      law,
      { actual: change, expected: { key: owed.key } }
    );
  }
  const own = record.changes.find((change) => change.key === owed.key);
  return own?.after?.startsWith("file:") === true
    ? undefined
    : violation(
        checkpoint,
        `the edit of ${quote(owed.text)} succeeded without changing ${owed.naming.file}`,
        law
      );
}

const EDIT_STATES = [
  "an edit in a folder with a blank",
  "an SSH op",
  "a Docker op",
  "a W-joined path whose rest starts with a slash",
  "a W-joined path whose rest starts with a tilde",
  "a request with blanks at an end",
  "a backslash after ~/",
] as const satisfies readonly StateName[];
const EDIT_MEASURED = [
  "a request with a NUL",
  "a folder link before ..",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-edit",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.buildWriteCommand",
    "src/node/runtime/DockerRuntime.ts#DockerRuntime.newFileMode",
    "src/node/runtime/DockerRuntime.ts#DockerRuntime.quoteForRemote",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/runtime/tildeExpansion.ts#quoteForSSH",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every edit request (file_edit_insert into a new or an existing file, file_edit_replace_string) on local, SSH and Docker, a successful edit changes the entry of the file the request names (named as the read law says) and creates only the missing folders on its way; a failed edit changes no entry.",
    authority: `runtimeContract.test.ts: "a written file reads back, and the write creates its parent folders"; Runtime.ts: "Adapters canonicalize tilde and relative paths". ${TOOL_AUTHORITY} ${NAMING_AUTHORITY}`,
    limits: `${LINUX_LIMITS} The atomic write's \`.mux-tmp.*\` siblings are the atomic-write oracle's, and file modes are not recorded. Whether an edit succeeds is the file-edit oracle's.`,
  },
  histories: {
    arbitrary: historyArb(["insert", "replace"], runtimeArb),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: EDIT_STATES,
    measured: EDIT_MEASURED,
    constructed: [
      {
        name: "an edit of my docs/readme.md on SSH",
        enters: ["an edit in a folder with a blank", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("replace", req("", ["my docs", "readme.md"]))],
        }),
      },
      {
        name: "a create of new dir/x.txt on Docker",
        enters: ["an edit in a folder with a blank", "a Docker op"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [op("insert", req("", ["new dir", "x.txt"]))],
        }),
      },
      {
        name: "an insert into my docs/readme.md on Docker",
        enters: ["an edit in a folder with a blank", "a Docker op"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [op("insert", req("", ["my docs", "readme.md"]))],
        }),
      },
      {
        name: "a create of new dir/x.txt on SSH",
        enters: ["an edit in a folder with a blank", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("insert", req("", ["new dir", "x.txt"]))],
        }),
      },
      {
        name: "inserts through W/W/src/main.ts and W//src/main.ts",
        enters: ["a W-joined path whose rest starts with a slash"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("insert", req("W/W/", ["src", "main.ts"])),
            op("insert", req("W//", ["src", "main.ts"])),
          ],
        }),
      },
      {
        name: "an insert through W/~/h.txt",
        enters: ["a W-joined path whose rest starts with a tilde"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("W/~/", ["h.txt"]))],
        }),
      },
      {
        name: "a replace of src/main.ts with a blank after it",
        enters: ["a request with blanks at an end"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("replace", req("", ["src", "main.ts"], { tail: " " }))],
        }),
      },
      {
        name: "an insert into ~/a\\b.txt",
        enters: ["a backslash after ~/"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("~/", ["a\\b.txt"]))],
        }),
      },
      {
        // SSH resolves `~` with a remote echo, whose output it trimmed: the blank went too.
        name: "an insert into ~/src/main.ts␠ on SSH",
        enters: ["an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("insert", req("~/", ["src", "main.ts"], { tail: " /" }))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, [...EDIT_STATES, ...EDIT_MEASURED]),
  model: (plan) => expectations(plan, plan.runtime),
  driver: driveOn(onPlanRuntime),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, EDIT_LAW);
      if ("verdict" in result) return result.verdict;
      const verdict = editVerdict(owed.checkpoint, owed, result.record, result.summary, EDIT_LAW);
      if (verdict !== undefined) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the replace of src/main.ts also creates W/docs",
      law: EDIT_LAW,
      history: { constructed: "a replace of src/main.ts with a blank after it" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? {
                ...observation,
                value: {
                  ...record,
                  changes: [
                    ...record.changes,
                    { key: "r1/r2/r3/r4/ws/docs", before: null, after: DIR },
                  ],
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// A failed write leaves no folder of its own.
// ---------------------------------------------------------------------------------------------

const FAILED_WRITE_STATES = [
  "a name longer than a file system allows",
  "a write of an over-long name below a missing folder",
  "a write of an over-long name into an empty folder",
  "a write with a NUL below a missing folder",
  "an SSH op",
  "a Docker op",
] as const satisfies readonly StateName[];

/** An insert of `~/src/<over-long>/main.ts` or of `a/b.txt/<over-long>`, on one runtime. */
const overLongInsert = (runtime: RuntimeKind, at: "folder" | "last"): PathHistory => ({
  runtime,
  ops: [
    op(
      "insert",
      at === "folder"
        ? req("~/", ["src", "main.ts"], { extras: [{ at: 1, extra: "long" }] })
        : req("", ["a", "b.txt"], { extras: [{ at: 2, extra: "long" }] })
    ),
  ],
});

oracleProperty({
  id: "file-tool-path-failed-write",
  owns: [
    "src/node/runtime/LocalBaseRuntime.ts#foldersToCreate",
    "src/node/runtime/LocalBaseRuntime.ts#removeCreatedFolders",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.buildWriteCommand",
  ],
  law: {
    statement:
      "For every file-tool write (file_edit_insert into a new or an existing file, file_edit_replace_string) on local, SSH and Docker that fails, every folder the write itself created is gone afterwards, and the folders that existed before stay.",
    authority: `${FAILED_WRITE_DECISION}. The edit law: a failed edit changes no entry.`,
    limits: `${LINUX_LIMITS} Writes run one at a time, so a folder that a concurrent writer created or filled is not generated. The failed write's own file entry is the edit law's, and its temp sibling the atomic-write oracle's.`,
  },
  histories: {
    arbitrary: historyArb(["insert", "replace"], runtimeArb),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: FAILED_WRITE_STATES,
    constructed: [
      {
        name: "an insert of ~/src/<a name too long>/main.ts",
        enters: [
          "a name longer than a file system allows",
          "a write of an over-long name below a missing folder",
        ],
        build: () => overLongInsert("local", "folder"),
      },
      {
        name: "an insert of a/b.txt/<a name too long>",
        enters: [
          "a name longer than a file system allows",
          "a write of an over-long name below a missing folder",
        ],
        build: () => overLongInsert("local", "last"),
      },
      {
        name: "an insert of ~/src/<a name too long>/main.ts on SSH",
        enters: [
          "a name longer than a file system allows",
          "a write of an over-long name below a missing folder",
          "an SSH op",
        ],
        build: () => overLongInsert("ssh", "folder"),
      },
      {
        name: "an insert of a/b.txt/<a name too long> on Docker",
        enters: [
          "a name longer than a file system allows",
          "a write of an over-long name below a missing folder",
          "a Docker op",
        ],
        build: () => overLongInsert("docker", "last"),
      },
      {
        name: "an insert of empty/<a name too long>",
        enters: [
          "a name longer than a file system allows",
          "a write of an over-long name into an empty folder",
        ],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("", ["empty"], { extras: [{ at: 1, extra: "long" }] }))],
        }),
      },
      {
        name: "an insert of n1/n2/n.txt with a NUL",
        enters: ["a write with a NUL below a missing folder"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("", ["n1", "n2", "n.txt"], { nul: true }))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, FAILED_WRITE_STATES),
  model: (plan) => expectations(plan, plan.runtime),
  driver: driveOn(onPlanRuntime),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, FAILED_WRITE_LAW);
      if ("verdict" in result) return result.verdict;
      if (result.summary.success) continue;
      for (const change of result.record.changes) {
        const created = change.before === null && change.after === DIR;
        const removed = change.before === DIR && change.after === null;
        if (created || removed) {
          return violation(
            owed.checkpoint,
            `the failed write of ${quote(owed.text)} ${created ? "left the folder it created" : "removed the folder"} ${change.key}`,
            FAILED_WRITE_LAW,
            { actual: change, expected: { key: change.key, after: change.before } }
          );
        }
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the failed insert into a/b.txt/<a name too long> leaves W/a",
      law: FAILED_WRITE_LAW,
      history: { constructed: "an insert of a/b.txt/<a name too long>" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? {
                ...observation,
                value: {
                  ...record,
                  changes: [
                    ...record.changes,
                    { key: "r1/r2/r3/r4/ws/a", before: null, after: DIR },
                  ],
                },
              }
            : observation;
        }),
    },
    {
      name: "the failed insert into empty/<a name too long> removes W/empty",
      law: FAILED_WRITE_LAW,
      history: { constructed: "an insert of empty/<a name too long>" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? {
                ...observation,
                value: {
                  ...record,
                  changes: [
                    ...record.changes,
                    { key: "r1/r2/r3/r4/ws/empty", before: DIR, after: null },
                  ],
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L3: a rewrite says so.
// ---------------------------------------------------------------------------------------------

/** The spelling a warning names first: it quotes spellings in single quotes. */
function firstSpelling(warning: string): string | undefined {
  return /'([^']*)'/.exec(warning)?.[1];
}

const ALL_TOOLS: readonly ToolName[] = ["read", "insert", "replace"];

const REWRITE_STATES = [
  "an insert into a planted file through W/",
  "a W-joined path whose rest starts with a tilde",
  "a request with blanks at an end",
  "an SSH op",
  "a Docker op",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-rewrite",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every request that the tool answers with a different spelling, every successful result carries a warning that names the spelling used, and that spelling names the file the request names. The tool answers with a different spelling exactly when the request has blanks at either end (it uses the trimmed spelling) or is absolute and names a file inside W (it offers the workspace-relative spelling that saves tokens); a warning on any other request would claim a rewrite that did not happen.",
    authority: `Commit ce69a5c38 (#503): "Tools now use the corrected path and include" the warning; fileCommon.ts: the hint "helps save tokens by encouraging relative paths", and it is offered "if the path contains the cwd prefix". ${NAMING_AUTHORITY}`,
    limits: `${LINUX_LIMITS} The warning quotes the spelling it used first; which words it uses besides is not judged.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, runtimeArb),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: REWRITE_STATES,
    measured: ["a request with a NUL"],
    constructed: [
      {
        name: "an insert into W/src/main.ts",
        enters: ["an insert into a planted file through W/"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("W/", ["src", "main.ts"]))],
        }),
      },
      {
        name: "a replace of W/src/main.ts",
        enters: [],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("replace", req("W/", ["src", "main.ts"]))],
        }),
      },
      {
        name: "a read of W/~/h.txt and of R/zz/../ws/src/main.ts",
        enters: ["a W-joined path whose rest starts with a tilde"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("read", req("W/~/", ["h.txt"])),
            op(
              "read",
              req("R/", ["ws", "src", "main.ts"], { extras: [{ at: 0, extra: "zz/.." }] })
            ),
          ],
        }),
      },
      {
        name: "a replace of a padded src/main.ts and a read of a padded ~/h.txt",
        enters: ["a request with blanks at an end"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("replace", req(" ", ["src", "main.ts"])),
            op("read", req("~/", ["h.txt"], { tail: "\n" })),
          ],
        }),
      },
      {
        name: "a read of W/../ws/src/main.ts on SSH",
        enters: ["an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [
            op("read", req("W/", ["ws", "src", "main.ts"], { extras: [{ at: 0, extra: ".." }] })),
          ],
        }),
      },
      {
        name: "reads of a padded W/src/main.ts and of W/x.txt on Docker",
        enters: ["a Docker op", "a request with blanks at an end"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [
            op("read", req("W/", ["src", "main.ts"], { tail: " " })),
            op("read", req("W/", ["x.txt"])),
          ],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, [...REWRITE_STATES, "a request with a NUL"]),
  model: (plan) => {
    const w = RECORDED_WORLD;
    return expectations(plan, plan.runtime).map((expected) => ({
      ...expected,
      owed: rewriteOwed(expected.text, expected.naming, w),
    }));
  },
  driver: driveOn(onPlanRuntime),
  check: (plan, trace, expected) => {
    const w = RECORDED_WORLD;
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, REWRITE_LAW);
      if ("verdict" in result) return result.verdict;
      const { summary } = result;
      if (!summary.success) continue;
      if (summary.warning === null) {
        if (!owed.owed) continue;
        return violation(
          owed.checkpoint,
          `the result for ${quote(owed.text)} carries no warning`,
          REWRITE_LAW
        );
      }
      if (!owed.owed) {
        return violation(
          owed.checkpoint,
          `the result for ${quote(owed.text)}, which is answered as asked, warns ${quote(summary.warning)}`,
          REWRITE_LAW
        );
      }
      const spelling = firstSpelling(summary.warning);
      if (spelling === undefined) {
        return violation(
          owed.checkpoint,
          `the warning ${quote(summary.warning)} names no spelling`,
          REWRITE_LAW
        );
      }
      const usedFile = named(spelling, w, plan.runtime).file;
      if (usedFile !== owed.naming.file) {
        return violation(
          owed.checkpoint,
          `the warning for ${quote(owed.text)} names ${quote(spelling)}, which names ${usedFile}, not ${owed.naming.file}`,
          REWRITE_LAW
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the replace through W/src/main.ts drops its warning",
      law: REWRITE_LAW,
      history: { constructed: "a replace of W/src/main.ts" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0" && "returned" in record.outcome
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: { returned: { ...record.outcome.returned, warning: null } },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L4: a reported path names the same file.
// ---------------------------------------------------------------------------------------------

/** The world after the ops so far: the planted entries with every recorded change applied. */
function entriesAfter(
  w: World,
  trace: Trace,
  runtime: RuntimeKind,
  through: number
): Map<string, Entry> {
  const entries = plantedEntries(w);
  for (let index = 0; index <= through; index++) {
    const record = recordOf(trace, `${runtime} ${index}`);
    for (const change of record?.changes ?? []) {
      if (change.after === null) entries.delete(change.key);
      else entries.set(change.key, change.after);
    }
  }
  return entries;
}

const REPORT_STATES = [
  "an edit of a name that ends in a blank",
  "an edit of a file in a ~ folder",
  "an SSH op",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-report",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every request, the path the result reports (the diff header's `Index:` path, or the path in \"Path is a directory, not a file\") names the same file as the request, and file_read of that path, sent right after, returns that file's current content (or fails when it is no file). The answer is the same however often it is asked and wherever the server process runs.",
    authority: `${DECISION}: PR7 A (a reported path names the same file again is its own law). ${NAMING_AUTHORITY}`,
    limits: `${LINUX_LIMITS} The server process's folder is never W (it is the repository's), so a resolution against it shows; it is not moved between ops.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, runtimeArb),
    runs: 30,
    fixedSeeds: [1],
    bases: 1,
    states: REPORT_STATES,
    measured: ["a request with a NUL"],
    constructed: [
      {
        name: "an insert into src/main.ts␠ through a trailing slash",
        enters: ["an edit of a name that ends in a blank"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("", ["src", "main.ts"], { tail: " /" }))],
        }),
      },
      {
        name: "an insert into ./~/h.txt and reads of the folders W/~ and ~",
        enters: ["an edit of a file in a ~ folder"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("insert", req("./", ["~", "h.txt"])),
            op("read", req("W/~/", [])),
            op("read", req("~", [])),
          ],
        }),
      },
      {
        name: "a replace of src/main.ts␠ on SSH",
        enters: ["an edit of a name that ends in a blank", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("replace", req("", ["src", "main.ts"], { tail: " /" }))],
        }),
      },
      {
        // The CI run's counterexample (seed -138332819), shrunk: SSH wrote ~/src/main.ts.
        name: "an insert into ~/src/main.ts␠ on SSH",
        enters: ["an edit of a name that ends in a blank", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("insert", req("~/", ["src", "main.ts"], { tail: " /" }))],
        }),
      },
      {
        name: "a replace of W/src/main.ts",
        enters: [],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("replace", req("W/", ["src", "main.ts"]))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, [...REPORT_STATES, "a request with a NUL"]),
  model: (plan) => expectations(plan, plan.runtime),
  driver: driveOn(onPlanRuntime, { feedBack: true }),
  check: (plan, trace, expected) => {
    const w = RECORDED_WORLD;
    for (const [index, owed] of expected.entries()) {
      const result = returned(trace, owed.checkpoint, REPORT_LAW);
      if ("verdict" in result) return result.verdict;
      const { record, summary } = result;
      if (summary.reported === null) continue;
      const reportedFile = named(summary.reported, w, plan.runtime).file;
      if (reportedFile !== owed.naming.file) {
        return violation(
          owed.checkpoint,
          `the result for ${quote(owed.text)} reports ${quote(summary.reported)}, which names ${reportedFile}, not ${owed.naming.file}`,
          REPORT_LAW
        );
      }
      const entry =
        owed.key === null ? undefined : entriesAfter(w, trace, plan.runtime, index).get(owed.key);
      const content = entry?.startsWith("file:") === true ? entry.slice(5) : null;
      const fedBack =
        record.fedBack !== null && "returned" in record.fedBack ? record.fedBack.returned : null;
      const fedBackContent = fedBack?.success === true ? fedBack.content : null;
      if (fedBackContent !== content) {
        return violation(
          owed.checkpoint,
          `file_read of the reported ${quote(summary.reported)} did not return ${owed.naming.file}'s content`,
          REPORT_LAW,
          { actual: fedBackContent, expected: content }
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the reported path resolves to its folder",
      law: REPORT_LAW,
      history: { constructed: "a replace of W/src/main.ts" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? {
                ...observation,
                value: {
                  ...record,
                  fedBack: {
                    returned: {
                      success: false,
                      error: "Path is a directory, not a file",
                      warning: null,
                      content: null,
                      reported: null,
                    },
                  },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L5: the sandbox decides about the file named.
// ---------------------------------------------------------------------------------------------

/** The stub policy's answer for the named file: writes only in W, reads closed in the home. */
function policyRefuses(tool: ToolName, file: string, w: World): boolean {
  const under = (folder: string) => file === folder || file.startsWith(`${folder}/`);
  return tool === "read" ? under(w.home) && !under(w.ws) : !under(w.ws);
}

/** fileToolSandbox.ts AgentSandboxPathError: what a refusal says. */
const SANDBOX_REFUSAL = "The agent sandbox blocks";

const SANDBOX_STATES = [
  "a W-joined path whose rest starts with a slash",
  "a write outside W",
  "a read in the home folder",
  "a request with blanks at an end",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-sandbox",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every request under a stub sandbox policy that opens writes only in W and closes reads in the home folder, file_read and file_edit_insert are refused exactly when the policy refuses the file the request names (named as the read law says, links followed).",
    authority: `fileCommon.ts resolvePathWithinCwd: the sandbox "throws AgentSandboxPathError for a path the sandbox closes to bash"; fileToolSandbox.ts assertFileToolSandboxAllows: "so file tools follow the same rules as the shell". The stub policy is fileCommon.test.ts's. ${NAMING_AUTHORITY}`,
    limits: `${LINUX_LIMITS} Local runtime only: only it has a policy. No NUL: a NUL names no path a policy could judge. The plan lock's checks are the plan-lock oracle's.`,
  },
  histories: {
    arbitrary: historyArb(["read", "insert"], fc.constant<RuntimeKind>("local"), {
      nul: fc.constant(false),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: SANDBOX_STATES,
    constructed: [
      {
        name: "inserts through W//outside/other.txt and W/W/x.txt",
        enters: ["a W-joined path whose rest starts with a slash"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("insert", req("W//", ["outside", "other.txt"])),
            op("insert", req("W/W/", ["x.txt"])),
          ],
        }),
      },
      {
        name: "an insert into ../outside/x.txt",
        enters: ["a write outside W"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("insert", req("../", ["outside", "x.txt"]))],
        }),
      },
      {
        name: "a read of ~/h.txt and of a padded src/main.ts",
        enters: ["a read in the home folder", "a request with blanks at an end"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("~/", ["h.txt"])), op("read", req("\t", ["src", "main.ts"]))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, SANDBOX_STATES),
  model: (plan) => {
    const w = RECORDED_WORLD;
    return expectations(plan, "local").map((expected, index) => ({
      ...expected,
      refused: policyRefuses(plan.ops[index].tool, expected.naming.file, w),
    }));
  },
  driver: driveOn(onPlanRuntime, { sandboxed: true }),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, SANDBOX_LAW);
      if ("verdict" in result) return result.verdict;
      const { summary } = result;
      const refused = !summary.success && (summary.error ?? "").includes(SANDBOX_REFUSAL);
      if (refused !== owed.refused) {
        return violation(
          owed.checkpoint,
          owed.refused
            ? `${quote(owed.text)} names ${owed.naming.file}, which the policy closes, and the tool was not refused`
            : `${quote(owed.text)} names ${owed.naming.file}, which the policy opens, and the tool was refused: ${summary.error}`,
          SANDBOX_LAW
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the sandbox admits a write of ../outside/x.txt",
      law: SANDBOX_LAW,
      history: { constructed: "an insert into ../outside/x.txt" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: {
                    returned: {
                      success: true,
                      error: null,
                      warning: null,
                      content: null,
                      reported: null,
                    },
                  },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L6: no throw.
// ---------------------------------------------------------------------------------------------

const NO_THROW_STATES = [
  "a request with a NUL",
  "a name longer than a file system allows",
  "an SSH op",
  "a Docker op",
] as const satisfies readonly StateName[];

oracleProperty({
  id: "file-tool-path-no-throw",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/runtime/tildeExpansion.ts#quoteForSSH",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every request string on local, SSH and Docker, each file tool returns a result.",
    authority:
      "file_edit_operation.ts executeFileEditOperation and file_edit_insert.ts turn every error into a result (their catch blocks return { success: false, error }), and file_read.ts does the same.",
    limits: `${LINUX_LIMITS} Strings come from the request grammar: NULs, names past the file system's limit, blanks, backslashes and tildes.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, runtimeArb, {
      maxOps: 2,
      nul: fc.constantFrom(false, true),
    }),
    runs: 20,
    fixedSeeds: [1],
    bases: 1,
    states: NO_THROW_STATES,
    constructed: [
      {
        name: "a replace with a NUL on SSH",
        enters: ["a request with a NUL", "an SSH op"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("replace", req("", ["src", "main.ts"], { nul: true }))],
        }),
      },
      {
        name: "a replace with a NUL on Docker",
        enters: ["a request with a NUL", "a Docker op"],
        build: (): PathHistory => ({
          runtime: "docker",
          ops: [op("replace", req("", ["src", "main.ts"], { nul: true }))],
        }),
      },
      {
        name: "an insert past the name limit and a NUL read",
        enters: ["a name longer than a file system allows", "a request with a NUL"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("insert", req("", ["new.txt"], { extras: [{ at: 0, extra: "long" }] })),
            op("read", req("~/", ["h.txt"], { nul: true })),
          ],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, NO_THROW_STATES),
  // The model: every call returns.
  model: () => null,
  driver: driveOn(onPlanRuntime),
  check: (plan, trace) => {
    for (const index of plan.ops.keys()) {
      const result = returned(trace, `${plan.runtime} ${index}`, NO_THROW);
      if ("verdict" in result) return result.verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the insert throws a TypeError",
      law: NO_THROW,
      history: { constructed: "an insert past the name limit and a NUL read" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "local 0"
            ? { ...observation, value: { ...record, outcome: { threw: "TypeError: boom" } } }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// A NUL is refused before any command.
// ---------------------------------------------------------------------------------------------

const NUL_LAW = "a NUL is refused before any command";
const NUL_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";
const NUL_STATES = [
  "a request with a NUL",
  "an SSH op",
  "a Docker op",
] as const satisfies readonly StateName[];

/** A read, a create below a missing folder and a replace, each with a NUL, on one runtime. */
const nulOps = (runtime: RuntimeKind): PathHistory => ({
  runtime,
  ops: [
    op("read", req("~/", ["h.txt"], { nul: true })),
    op("insert", req("", ["new dir", "x.txt"], { nul: true })),
    op("replace", req("W/", ["src", "main.ts"], { nul: true })),
  ],
});

oracleProperty({
  id: "file-tool-path-nul",
  owns: ["src/node/services/tools/fileCommon.ts#resolvePathWithinCwd"],
  law: {
    statement:
      "For every request whose path holds a NUL, on SSH and Docker, each file tool (file_read, file_edit_insert, file_edit_replace_string) fails without starting any remote command, and no entry changes.",
    authority: `${NUL_DECISION}: a path that holds a NUL is refused on SSH, Docker and devcontainer before any command runs. The SSH2 transport sends a command's bytes to the host as they are, NUL included (ssh2 Protocol.exec writes the command unchecked).`,
    limits: `${LINUX_LIMITS} The oracle's SSH host and Docker shell are a local bash, which Node would refuse to start for a NUL, so the law counts the commands the runtime asks to start. Devcontainer is DevcontainerRuntime.test.ts's ("refuse it before any container command"); the local runtime starts no remote command, and Node refuses a NUL in a local path.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, fc.constantFrom<RuntimeKind>("ssh", "docker"), {
      nul: fc.constant(true),
    }),
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: NUL_STATES,
    constructed: [
      {
        name: "a read, a create and a replace with a NUL on SSH",
        enters: ["a request with a NUL", "an SSH op"],
        build: () => nulOps("ssh"),
      },
      {
        name: "a read, a create and a replace with a NUL on Docker",
        enters: ["a request with a NUL", "a Docker op"],
        build: () => nulOps("docker"),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, NUL_STATES),
  model: (plan) => expectations(plan, plan.runtime),
  driver: driveOn(onPlanRuntime, { countCommands: true }),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const result = returned(trace, owed.checkpoint, NUL_LAW);
      if ("verdict" in result) return result.verdict;
      const { record, summary } = result;
      if (summary.success) {
        return violation(owed.checkpoint, `the tool answered ${quote(owed.text)}`, NUL_LAW);
      }
      if (record.commands !== 0) {
        return violation(owed.checkpoint, `${quote(owed.text)} started remote commands`, NUL_LAW, {
          actual: record.commands,
          expected: 0,
        });
      }
      if (record.changes.length > 0) {
        return violation(
          owed.checkpoint,
          `${quote(owed.text)} changed ${record.changes[0].key}`,
          NUL_LAW
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "the replace with a NUL on SSH starts a command",
      law: NUL_LAW,
      history: { constructed: "a read, a create and a replace with a NUL on SSH" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "ssh 2"
            ? { ...observation, value: { ...(observation.value as OpRecord), commands: 1 } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// On SSH, an absolute path starts no remote command that resolves it.
// ---------------------------------------------------------------------------------------------

const SSH_RESOLVE_LAW = "an absolute path starts no remote resolve on SSH";
const SSH_RESOLVE_STATES = [
  "an SSH op",
  "a W-joined path whose rest starts with a tilde",
  "a request that starts with ~\\",
] as const satisfies readonly StateName[];

/** An absolute read, a create and a replace through W/~/, on SSH. */
const SSH_ABSOLUTE_OPS: PathHistory = {
  runtime: "ssh",
  ops: [
    op("read", req("W/", ["src", "main.ts"])),
    op("insert", req("", ["src", "new.txt"])),
    op("replace", req("W/~/", ["h.txt"])),
  ],
};

oracleProperty({
  id: "file-tool-path-ssh-resolve",
  owns: ["src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath"],
  law: {
    statement:
      "For every file-tool request (file_read, file_edit_insert, file_edit_replace_string) on SSH whose path, as fileCommon resolves it, is absolute (every request whose first name is not `~`), the tool starts no remote command that resolves the path.",
    authority: `${NUL_DECISION}. Runtime.ts readFile and writeFile: "Adapters canonicalize tilde and relative paths", so an absolute path needs no round trip to the host to name its file.`,
    limits: `${LINUX_LIMITS} SSH only: Docker and devcontainer resolve in TypeScript. A resolve command is one that starts a login shell, where SSHRuntime expands \`~\` with the remote user's HOME (no other file-tool command starts one), so a resolver that stopped using a login shell would go uncounted. A request whose first name is \`~\` is not judged: how often the host resolves the home is not part of the law.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, fc.constant<RuntimeKind>("ssh")),
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: SSH_RESOLVE_STATES,
    constructed: [
      {
        name: "a read, a create and a replace of absolute paths on SSH",
        enters: ["an SSH op", "a W-joined path whose rest starts with a tilde"],
        build: () => SSH_ABSOLUTE_OPS,
      },
      {
        name: "a read of ~\\x.txt, then of ~/h.txt, on SSH",
        enters: ["an SSH op", "a request that starts with ~\\"],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [op("read", req("~\\", ["x.txt"])), op("read", req("~/", ["h.txt"]))],
        }),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, SSH_RESOLVE_STATES),
  model: (plan) => expectations(plan, plan.runtime),
  driver: driveOn(onPlanRuntime, { countResolves: true }),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const record = recordOf(trace, owed.checkpoint);
      if (record === undefined) {
        return violation(owed.checkpoint, "the driver recorded no result", SSH_RESOLVE_LAW);
      }
      if (startsFromHome(owed.text.trim())) continue;
      if (record.resolves !== 0) {
        return violation(
          owed.checkpoint,
          `${quote(owed.text)} asked the host to resolve its path`,
          SSH_RESOLVE_LAW,
          { actual: record.resolves, expected: 0 }
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      // What RemoteRuntime.ts M165 (every path through the host's resolver) does.
      name: "the read of W/src/main.ts asks the host to resolve its path",
      law: SSH_RESOLVE_LAW,
      history: {
        constructed: "a read, a create and a replace of absolute paths on SSH",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "ssh 0"
            ? { ...observation, value: { ...(observation.value as OpRecord), resolves: 1 } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// L7: every runtime names the same file.
// ---------------------------------------------------------------------------------------------

const RUNTIMES_STATES = [
  "a folder link before ..",
  "a backslash after ~/",
  "an edit in a folder with a blank",
] as const satisfies readonly StateName[];

/** What two runtimes must agree on for one op: whether it worked, what it read, what it changed. */
function agreement(record: OpRecord): { outcome: unknown; changes: Change[] } {
  if ("threw" in record.outcome) return { outcome: record.outcome, changes: record.changes };
  const { success, content } = record.outcome.returned;
  return { outcome: { success, content }, changes: record.changes };
}

oracleProperty({
  id: "file-tool-path-runtimes-agree",
  owns: [
    "src/node/services/tools/fileCommon.ts#resolvePathWithinCwd",
    "src/node/services/tools/fileCommon.ts#resolveFileToolPath",
    "src/node/runtime/LocalBaseRuntime.ts#LocalBaseRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.normalizePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.buildWriteCommand",
    "src/node/runtime/DockerRuntime.ts#DockerRuntime.newFileMode",
    "src/node/runtime/DockerRuntime.ts#DockerRuntime.quoteForRemote",
    "src/node/runtime/tildeExpansion.ts#expandTilde",
    "src/node/runtime/tildeExpansion.ts#quoteForSSH",
    "src/node/utils/paths.main.ts#PlatformPaths.expandUserHome",
    "src/common/compat/legacyMux.ts#getLocalProductHomeTildeSuffix",
  ],
  law: {
    statement:
      "For every request that does not name the local Xum home, in a world where the SSH and Docker home is the world's home, local, SSH and Docker read the same file and change the same entries: each op succeeds on all three or on none, returns the same text and leaves the same changes.",
    authority: `runtimeContract.test.ts: the file members "must behave alike on LocalRuntime and on FakeRuntime"; ${DECISION}: PR3 A (the oracle owns the remote write commands) and PR5 A (\`..\` is text on every runtime, SSH \`~/\` paths too).`,
    limits: `${LINUX_LIMITS} \`~/.xum\`, \`~/.mux\` and \`~/.cmux\` name the Xum home locally and a folder in the remote home by design, so they are not compared.`,
  },
  histories: {
    arbitrary: historyArb(ALL_TOOLS, fc.constant<RuntimeKind>("local"), { maxOps: 2 }),
    runs: 4,
    fixedSeeds: [1],
    bases: 1,
    states: RUNTIMES_STATES,
    constructed: [
      {
        name: "a read of ~/link/../x.txt on every runtime",
        enters: ["a folder link before .."],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("~/", ["link", "..", "x.txt"]))],
        }),
      },
      {
        name: "a read of ~/a\\b.txt on every runtime",
        enters: ["a backslash after ~/"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("~/", ["a\\b.txt"]))],
        }),
      },
      {
        name: "edits under folders with a blank on every runtime",
        enters: ["an edit in a folder with a blank"],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [
            op("replace", req("", ["my docs", "readme.md"])),
            op("insert", req("./", ["new dir", "x.txt"])),
          ],
        }),
      },
      {
        name: "a read of src/zz/../main.ts on every runtime",
        enters: [],
        build: (): PathHistory => ({
          runtime: "local",
          ops: [op("read", req("", ["src", "main.ts"], { extras: [{ at: 1, extra: "zz/.." }] }))],
        }),
      },
    ],
  },
  reached: reachedOf(onEveryRuntime, RUNTIMES_STATES),
  // The model: which ops all runtimes must agree on. An op that names the local Xum home changes
  // or reads another file locally than remotely by design, and once one ran, the worlds may differ
  // in what a later op finds, so the ops from there on are not compared.
  model: (plan) => {
    const expected = expectations(plan, "local");
    return expected.map((owed, index) => ({
      index,
      text: owed.text,
      compared: !expected.slice(0, index + 1).some((earlier) => earlier.naming.productHome),
    }));
  },
  driver: driveOn(onEveryRuntime),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      const local = returned(trace, `local ${owed.index}`, RUNTIMES_LAW);
      if ("verdict" in local) return local.verdict;
      for (const runtime of ["ssh", "docker"] as const) {
        const checkpoint = `${runtime} ${owed.index}`;
        const remote = returned(trace, checkpoint, RUNTIMES_LAW);
        if ("verdict" in remote) return remote.verdict;
        if (!owed.compared) continue;
        const verdict = differs(
          checkpoint,
          RUNTIMES_LAW,
          agreement(remote.record),
          agreement(local.record),
          `${runtime} and local disagree on ${quote(owed.text)}`
        );
        if (verdict !== undefined) return verdict;
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "Docker reads W/x.txt for src/zz/../main.ts",
      law: RUNTIMES_LAW,
      history: { constructed: "a read of src/zz/../main.ts on every runtime" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "docker 0" && "returned" in record.outcome
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: {
                    returned: { ...record.outcome.returned, content: plantedContent("ws/x.txt") },
                  },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// An aborted file-tool call stops at once and changes nothing.
// ---------------------------------------------------------------------------------------------

const ABORT_LAW = "an aborted file-tool call stops at once and changes nothing";
const ABORT_DECISION =
  "Rulings by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07: a user reaches the abort arm of the path resolve with Stop during a slow SSH resolve; the law judges file_read too; an aborted call whose path the host resolves fails with the abort's own error, because the abort's reason is what the user's Stop produced and what callers see";
const ABORT_STATES = [
  "a resolve aborted before it starts",
  "an abort while a resolve runs",
  "an aborted edit of a ~ path on Docker",
  "an aborted read of a ~ path",
  "an aborted insert of a missing file",
  "an SSH op",
  "a Docker op",
] as const satisfies readonly StateName[];

/** The error an abort without a reason carries: what the driver's Stop produces. */
const ABORT_ERROR_MESSAGE = (() => {
  const controller = new AbortController();
  controller.abort();
  return (controller.signal.reason as Error).message;
})();

/**
 * Whether an op's abort fires during its call: an abort before the call always does, and one at
 * the resolve does when the call asks the host to resolve its path, which on SSH a path that
 * starts from the home does (Docker resolves in TypeScript).
 */
function abortFires(planned: Op, runtime: RuntimeKind, asked: string): boolean {
  return (
    planned.abort === "before" ||
    (planned.abort === "resolve" && runtime === "ssh" && startsFromHome(asked))
  );
}

/**
 * Whether the host resolves an op's path: on SSH and Docker, the runtime resolves a path that
 * starts from the home, and fileCommon hands it every other request as an absolute path.
 */
const hostResolves = (runtime: RuntimeKind, asked: string): boolean =>
  runtime !== "local" && startsFromHome(asked);

/** One insert and one replace of a planted `~` file, an insert of a missing one, and a read. */
const abortedOps = (runtime: RuntimeKind, point: AbortPoint): PathHistory => ({
  runtime,
  ops: [
    op("insert", req("~/", ["h.txt"]), point),
    op("replace", req("~/", ["x.txt"]), point),
    op("insert", req("~/", ["new.txt"]), point),
    op("read", req("~/", ["h.txt"]), point),
  ],
});

oracleProperty({
  id: "file-tool-path-abort",
  owns: [
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath",
    "src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveWithAbort",
  ],
  law: {
    statement:
      "For every file-tool request on SSH or Docker aborted before or while its path resolves, the tool settles without waiting for the resolver, starts no file command, changes no entry, and fails with an error that says it was aborted; an aborted call whose path the host resolves fails with the abort's own error, not a substitute.",
    authority: `${ABORT_DECISION}. RemoteRuntime.ts resolveWithAbort: a canceled file operation "must not wait out the resolver", it settles the caller "immediately and let[s] the orphaned resolver finish in the background"; RemoteRuntime.test.ts: "stat settles immediately when aborted instead of waiting out path resolution"; file_edit_operation.ts answers an aborted edit with "Failed to edit file: " and the abort's reason before it writes; RemoteRuntime.exec refuses an aborted signal ("Operation aborted before execution").`,
    limits: `${LINUX_LIMITS} The local runtime is not judged: its writeFile and stat ignore the signal (LocalBaseRuntime.ts). Docker resolves in TypeScript, so its aborts fire before the call only. An abort after the path resolved is not generated (an edit's is waitForFileEditOrAbort's). The abort's own error is judged only where the host resolves the path (a path from the home): an absolute path reaches exec, which refuses the aborted signal with its own error. The host holds a resolve back until the call returns, ${RESOLVE_HOLD_MS} ms at most; a resolve the host already started keeps running after the abort, by design.`,
  },
  histories: {
    arbitrary: historyArb(
      ["read", "insert", "replace"],
      fc.constantFrom<RuntimeKind>("ssh", "docker"),
      {
        maxOps: 4,
        nul: fc.constant(false),
        abort: fc.constantFrom<AbortPoint>("before", "resolve"),
      }
    ),
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: ABORT_STATES,
    constructed: [
      {
        name: "calls on ~ paths aborted while they resolve on SSH",
        enters: [
          "an abort while a resolve runs",
          "an aborted read of a ~ path",
          "an aborted insert of a missing file",
          "an SSH op",
        ],
        build: () => abortedOps("ssh", "resolve"),
      },
      {
        name: "calls aborted before they start on SSH",
        enters: [
          "a resolve aborted before it starts",
          "an aborted read of a ~ path",
          "an aborted insert of a missing file",
          "an SSH op",
        ],
        build: (): PathHistory => ({
          runtime: "ssh",
          ops: [
            op("insert", req("~/", ["h.txt"]), "before"),
            op("replace", req("W/", ["src", "main.ts"]), "before"),
            op("insert", req("", ["new dir", "x.txt"]), "before"),
            op("read", req("~/", ["x.txt"]), "before"),
          ],
        }),
      },
      {
        name: "calls on ~ paths aborted before they start on Docker",
        enters: [
          "a resolve aborted before it starts",
          "an aborted edit of a ~ path on Docker",
          "an aborted read of a ~ path",
          "an aborted insert of a missing file",
          "a Docker op",
        ],
        build: () => abortedOps("docker", "before"),
      },
    ],
  },
  reached: reachedOf(onPlanRuntime, ABORT_STATES),
  // The model: which ops' aborts fire, and which of them the host resolves. Every such op stops;
  // an op whose abort never fires runs as any other and is another law's.
  model: (plan) =>
    expectations(plan, plan.runtime).map((owed, index) => ({
      ...owed,
      aborts: abortFires(plan.ops[index], plan.runtime, owed.text.trim()),
      hostResolves: hostResolves(plan.runtime, owed.text.trim()),
    })),
  driver: driveOn(onPlanRuntime),
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      if (!owed.aborts) continue;
      const result = returned(trace, owed.checkpoint, ABORT_LAW);
      if ("verdict" in result) return result.verdict;
      const { record, summary } = result;
      const abort = record.aborted;
      if (abort?.fired !== true) {
        return violation(
          owed.checkpoint,
          `the abort of ${quote(owed.text)} never fired`,
          ABORT_LAW
        );
      }
      if (summary.success) {
        return violation(owed.checkpoint, `the aborted ${quote(owed.text)} succeeded`, ABORT_LAW);
      }
      if (!/abort/i.test(summary.error ?? "")) {
        return violation(
          owed.checkpoint,
          `the aborted ${quote(owed.text)} failed with ${quote(summary.error ?? "")}`,
          ABORT_LAW
        );
      }
      if (owed.hostResolves && !(summary.error ?? "").includes(ABORT_ERROR_MESSAGE)) {
        return violation(
          owed.checkpoint,
          `the aborted ${quote(owed.text)} failed with ${quote(summary.error ?? "")}, not its abort's own error`,
          ABORT_LAW,
          { actual: summary.error ?? "", expected: ABORT_ERROR_MESSAGE }
        );
      }
      if (record.changes.length > 0) {
        return violation(
          owed.checkpoint,
          `the aborted ${quote(owed.text)} changed ${record.changes[0].key}`,
          ABORT_LAW
        );
      }
      if (abort.commandsAfterAbort !== 0) {
        return violation(
          owed.checkpoint,
          `the aborted ${quote(owed.text)} started commands after its abort`,
          ABORT_LAW,
          { actual: abort.commandsAfterAbort, expected: 0 }
        );
      }
      if (abort.waitedForResolve) {
        return violation(
          owed.checkpoint,
          `the aborted ${quote(owed.text)} waited for its path's resolve to finish`,
          ABORT_LAW
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      // What RemoteRuntime.ts M188 (the resolve raced without the signal) does.
      name: "the aborted insert of ~/h.txt on SSH waits for its resolve",
      law: ABORT_LAW,
      history: { constructed: "calls on ~ paths aborted while they resolve on SSH" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "ssh 0" && record.aborted !== undefined
            ? {
                ...observation,
                value: { ...record, aborted: { ...record.aborted, waitedForResolve: true } },
              }
            : observation;
        }),
    },
    {
      // What RemoteRuntime.ts M190 (an aborted race read as resolved) does.
      name: "the aborted insert of ~/h.txt on Docker fails with a TypeError",
      law: ABORT_LAW,
      history: { constructed: "calls on ~ paths aborted before they start on Docker" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "docker 0" && "returned" in record.outcome
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: {
                    returned: {
                      ...record.outcome.returned,
                      error:
                        "Failed to insert content: Cannot read properties of undefined (reading 'startsWith')",
                    },
                  },
                },
              }
            : observation;
        }),
    },
    {
      // What RemoteRuntime.ts M192 (the race's abort answered with a substitute error) does.
      name: "the aborted read of ~/h.txt on SSH fails with a substitute error",
      law: ABORT_LAW,
      history: { constructed: "calls on ~ paths aborted while they resolve on SSH" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const record = observation.value as OpRecord;
          return observation.checkpoint === "ssh 3" && "returned" in record.outcome
            ? {
                ...observation,
                value: {
                  ...record,
                  outcome: {
                    returned: { ...record.outcome.returned, error: "Path resolution aborted" },
                  },
                },
              }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// A relative path handed to a remote file member names the file under the base folder.
// ---------------------------------------------------------------------------------------------

const RELATIVE_LAW = "a relative path names the file under the base folder";
const RELATIVE_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-07";

/** The runtime file members, which callers other than the file tools hand any path. */
type Member = "readFile" | "writeFile" | "stat" | "ensureDir";
const MEMBERS: readonly Member[] = ["readFile", "writeFile", "stat", "ensureDir"];
type RemoteKind = "ssh" | "docker";

interface MemberOp {
  member: Member;
  request: RequestSpec;
}

interface MemberHistory {
  runtime: RemoteKind;
  ops: MemberOp[];
}

/** A path that is neither absolute nor starts from the home: the members' relative case. */
const isRelative = (text: string) => !text.startsWith("/") && !startsFromHome(text);

/** The folder a remote runtime's relative paths name files in: SSH's srcBaseDir, Docker's W. */
const baseFolder = (kind: RemoteKind, w: World) => (kind === "ssh" ? w.root : w.ws);

/** What a member call returned: the text read, the stat, or only that it worked or failed. */
type MemberOutcome =
  | { read: string }
  | { stat: { size: number; isDirectory: boolean } }
  | { done: true }
  | { failed: true };

async function callMember(
  runtime: Runtime,
  member: Member,
  target: string,
  index: number
): Promise<MemberOutcome> {
  try {
    if (member === "readFile") return { read: await new Response(runtime.readFile(target)).text() };
    if (member === "stat") {
      const { size, isDirectory } = await runtime.stat(target);
      return { stat: { size, isDirectory } };
    }
    if (member === "ensureDir") await runtime.ensureDir(target);
    else {
      const writer = runtime.writeFile(target).getWriter();
      await writer.write(new TextEncoder().encode(`WROTE${index}\n`));
      await writer.close();
    }
    return { done: true } as const;
  } catch {
    // The error names the path as spelled, so only the failure is compared.
    return { failed: true } as const;
  }
}

interface MemberRecord {
  outcome: MemberOutcome;
  changes: Change[];
}

/**
 * Runs the members twice, each run in its own fresh world: once with each path as asked, once
 * with each relative path spelled as the absolute path the model says it names (the base folder
 * joined with it, `..` as text, Runtime.ts's "Adapters canonicalize tilde and relative paths").
 * Any other path goes as asked in both runs: the law does not judge it, and the ops after it
 * must run in the same world, so a `~` write lands in the home in both, not at `<base>/~` in one.
 * Checkpoints are `relative <i>` and `absolute <i>`.
 */
async function driveMembers(
  plan: MemberHistory,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const spellings = ["relative", "absolute"] as const;
  const runs = spellings.map((spelling) => ({
    spelling,
    w: worldAt(
      path.posix.join(WORLDS_FOLDER, `${WORLD_NAME}-${process.pid}-${threadId}-${spelling}`)
    ),
  }));
  try {
    const records = await Promise.all(
      runs.map(async ({ spelling, w }) => {
        plantWorld(w);
        const runtime = runtimeFor(plan.runtime, w, false);
        const out: MemberRecord[] = [];
        let before = snapshot(w);
        for (const [index, planned] of plan.ops.entries()) {
          const text = requestText(planned.request, w);
          const target =
            spelling === "relative" || !isRelative(text)
              ? text
              : path.posix.resolve(baseFolder(plan.runtime, w), text);
          const outcome = await callMember(runtime, planned.member, target, index);
          const after = snapshot(w);
          out.push({ outcome, changes: changesBetween(before, after) });
          before = after;
        }
        return out;
      })
    );
    for (const [at, run] of runs.entries()) {
      for (const [index, record] of records[at].entries()) {
        observe(`${run.spelling} ${index}`, asRecorded(record, run.w));
      }
    }
  } finally {
    for (const { w } of runs) {
      fs.rmSync(w.top, { recursive: true, force: true });
      fs.rmSync(`${w.top}.tmp`, { recursive: true, force: true });
    }
  }
}

const MEMBER_STATES = {
  "a relative path reaching the members": (_m: MemberOp, _kind: RemoteKind, text: string) =>
    isRelative(text),
  "a relative ensureDir": (m: MemberOp, _kind: RemoteKind, text: string) =>
    m.member === "ensureDir" && isRelative(text),
  "a relative path whose first name is ~ and a user": (
    _m: MemberOp,
    _kind: RemoteKind,
    text: string
  ) => /^~[^/]/.test(text),
  "a relative path above the base folder": (_m: MemberOp, _kind: RemoteKind, text: string) =>
    isRelative(text) && path.posix.normalize(text).startsWith(".."),
  // `./~` and `a/~/b`: a `~` name that is not the first is an ordinary name under the base folder.
  "a relative path with a later name of ~": (_m: MemberOp, _kind: RemoteKind, text: string) =>
    isRelative(text) && text.split("/").slice(1).includes("~"),
  "a relative member call on SSH": (_m: MemberOp, kind: RemoteKind, text: string) =>
    kind === "ssh" && isRelative(text),
  "a relative member call on Docker": (_m: MemberOp, kind: RemoteKind, text: string) =>
    kind === "docker" && isRelative(text),
} satisfies Record<string, (m: MemberOp, kind: RemoteKind, text: string) => boolean>;
type MemberStateName = keyof typeof MEMBER_STATES;
const MEMBER_STATE_NAMES = Object.keys(MEMBER_STATES) as MemberStateName[];

function memberStatesOf(plan: MemberHistory): MemberStateName[] {
  const texts = plan.ops.map((planned) => requestText(planned.request, RECORDED_WORLD));
  return MEMBER_STATE_NAMES.filter((name) =>
    plan.ops.some((planned, index) => MEMBER_STATES[name](planned, plan.runtime, texts[index]))
  );
}

/** A request of the relative prefixes only: the route, extras and tail as any other request's. */
const relativeRequestArb: fc.Arbitrary<RequestSpec> = fc.record({
  prefix: fc.constantFrom<PrefixToken>("", "./", "../"),
  route: fc.nat({ max: ROUTES.length - 1 }),
  extras: fc.array(fc.record({ at: fc.nat({ max: 3 }), extra: fc.constantFrom(...EXTRA_TOKENS) }), {
    maxLength: 2,
  }),
  sep: fc.constantFrom(...SEPARATORS),
  tail: fc.constantFrom(...TAILS),
  nul: fc.constant(false),
});

const memberOp = (member: Member, request: RequestSpec): MemberOp => ({ member, request });

oracleProperty({
  id: "file-tool-path-relative-member",
  owns: ["src/node/runtime/RemoteRuntime.ts#RemoteRuntime.resolveFilePath"],
  law: {
    statement:
      "For every relative path a caller hands readFile, writeFile, stat or ensureDir on SSH or Docker, the member names the file that path names under the runtime's base folder.",
    authority: `${RELATIVE_DECISION}. Runtime.ts readFile, writeFile, stat and ensureDir take an "Absolute or relative path", and "Adapters canonicalize tilde and relative paths"; RemoteRuntime.test.ts "resolves relative and tilde paths inside file operations" (#3997): \`nested/../read.txt\` reads /workspace/read.txt.`,
    limits: `${LINUX_LIMITS} The local runtimes are not judged: they resolve a relative path against the process's cwd, not a base folder. The base folder is SSH's srcBaseDir and Docker's workspace. A path is relative when it neither starts with \`/\` nor is \`~\` or starts with \`~/\` (so \`~u/x\` is relative). The file is named as the absolute path made by joining the base folder and the path, \`..\` as text, and the law compares the two calls' results and changed entries, not their error text, which names the path as spelled.`,
  },
  histories: {
    arbitrary: fc.record({
      runtime: fc.constantFrom<RemoteKind>("ssh", "docker"),
      ops: fc.array(
        fc.record({ member: fc.constantFrom(...MEMBERS), request: relativeRequestArb }),
        { minLength: 1, maxLength: 4 }
      ),
    }),
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: MEMBER_STATE_NAMES,
    constructed: [
      {
        name: "relative members on SSH",
        enters: [
          "a relative path reaching the members",
          "a relative ensureDir",
          "a relative member call on SSH",
        ],
        build: (): MemberHistory => ({
          runtime: "ssh",
          ops: [
            memberOp("ensureDir", req("", ["n1", "n2", "n.txt"])),
            memberOp("readFile", req("", ["ws", "src", "main.ts"])),
            memberOp("writeFile", req("./", ["new dir", "x.txt"])),
            memberOp(
              "stat",
              req("", ["ws", "src", "main.ts"], { extras: [{ at: 1, extra: "zz/.." }] })
            ),
          ],
        }),
      },
      {
        name: "relative members on Docker",
        enters: [
          "a relative path reaching the members",
          "a relative ensureDir",
          "a relative member call on Docker",
        ],
        build: (): MemberHistory => ({
          runtime: "docker",
          ops: [
            memberOp("ensureDir", req("", ["n1", "n2", "n.txt"])),
            memberOp(
              "readFile",
              req("", ["src", "main.ts"], { extras: [{ at: 0, extra: "zz/.." }] })
            ),
            memberOp("writeFile", req("", ["my docs", "new.txt"])),
          ],
        }),
      },
      {
        name: "a ~u path and a path above the base on SSH",
        enters: [
          "a relative path whose first name is ~ and a user",
          "a relative path above the base folder",
          "a relative member call on SSH",
        ],
        build: (): MemberHistory => ({
          runtime: "ssh",
          ops: [
            memberOp("writeFile", req("", ["x.txt"], { extras: [{ at: 0, extra: "~u" }] })),
            memberOp("readFile", req("../", ["outside", "x.txt"])),
          ],
        }),
      },
      {
        // The law judges no `~` path, but every later op runs in the world it left: CI's
        // counterexample (run 49398272206) wrote `~` and then read `./~`.
        name: "a write to ~, then ./~ and n1/~/n2/n.txt on SSH",
        enters: [
          "a relative path reaching the members",
          "a relative path with a later name of ~",
          "a relative member call on SSH",
        ],
        build: (): MemberHistory => ({
          runtime: "ssh",
          ops: [
            memberOp("writeFile", req("", [], { extras: [{ at: 0, extra: "~" }] })),
            memberOp(
              "readFile",
              req("", [], {
                extras: [
                  { at: 0, extra: "." },
                  { at: 1, extra: "~" },
                ],
              })
            ),
            memberOp("writeFile", req("./", [], { extras: [{ at: 0, extra: "~" }] })),
            memberOp(
              "ensureDir",
              req("", ["n1", "n2", "n.txt"], { extras: [{ at: 1, extra: "~" }] })
            ),
          ],
        }),
      },
      {
        name: "an ensureDir in ~, then ./~/n1/n2/n.txt and src/~/new.txt on Docker",
        enters: [
          "a relative path reaching the members",
          "a relative path with a later name of ~",
          "a relative member call on Docker",
        ],
        build: (): MemberHistory => ({
          runtime: "docker",
          ops: [
            memberOp(
              "ensureDir",
              req("", ["n1", "n2", "n.txt"], { extras: [{ at: 0, extra: "~" }] })
            ),
            memberOp("stat", req("./", ["n1", "n2", "n.txt"], { extras: [{ at: 0, extra: "~" }] })),
            memberOp("writeFile", req("", ["src", "new.txt"], { extras: [{ at: 1, extra: "~" }] })),
            memberOp(
              "readFile",
              req("./", ["src", "new.txt"], { extras: [{ at: 1, extra: "~" }] })
            ),
          ],
        }),
      },
    ],
  },
  reached: (plan: MemberHistory) => memberStatesOf(plan),
  // The model: which ops are relative. Each must agree with its absolute spelling.
  model: (plan: MemberHistory) =>
    plan.ops.map((planned, index) => ({
      index,
      text: requestText(planned.request, RECORDED_WORLD),
      judged: isRelative(requestText(planned.request, RECORDED_WORLD)),
    })),
  driver: driveMembers,
  check: (_plan, trace, expected) => {
    for (const owed of expected) {
      if (!owed.judged) continue;
      const find = (checkpoint: string) =>
        trace.find((observation) => observation.checkpoint === checkpoint)?.value as
          | MemberRecord
          | undefined;
      const asked = find(`relative ${owed.index}`);
      const named = find(`absolute ${owed.index}`);
      if (asked === undefined || named === undefined) {
        return violation(`relative ${owed.index}`, "the driver recorded no result", RELATIVE_LAW);
      }
      const verdict = differs(
        `relative ${owed.index}`,
        RELATIVE_LAW,
        asked,
        named,
        `${quote(owed.text)} named another file than its absolute spelling`
      );
      if (verdict !== undefined) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      // What RemoteRuntime.ts M174 (a relative path taken as absolute) does: ensureDir runs in
      // `/`, so n1/n2/n.txt lands at /n1/n2/n.txt, which the host refuses.
      name: "the relative ensureDir of n1/n2/n.txt on SSH lands at /n1/n2/n.txt",
      law: RELATIVE_LAW,
      history: { constructed: "relative members on SSH" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "relative 0"
            ? { ...observation, value: { outcome: { failed: true }, changes: [] } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// A write onto a folder fails and changes nothing.
// ---------------------------------------------------------------------------------------------

const FOLDER_WRITE_LAW = "a write onto a folder fails and changes nothing";
const FOLDER_WRITE_DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14";

/** One writeFile in the planted world, so the planted folders are the ones that exist. */
interface FolderWriteHistory {
  runtime: RemoteKind;
  request: RequestSpec;
}

/**
 * The entry a remote member names, the text taken as given (members do not trim): a first name
 * of `~` is the home, a leading `/` the root, any other path is under the base folder; `.` and
 * empty names drop and `..` drops the name before it, as text; then folder links are followed.
 */
function memberNamed(text: string, kind: RemoteKind, w: World): { lexical: string; file: string } {
  const fromHome = text === "~" || text.startsWith("~/");
  const base = fromHome ? w.home : text.startsWith("/") ? "/" : baseFolder(kind, w);
  const names = base.split("/").filter((name) => name !== "");
  for (const name of (fromHome ? text.slice(1) : text).split("/")) {
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  const lexical = `/${names.join("/")}`;
  return { lexical, file: followLinks(lexical, w) };
}

/** Whether the planted world holds a folder at `file`: a planted one, or one the top sits in. */
function plantedFolder(file: string, w: World): boolean {
  const key = keyOf(file, w);
  if (key !== null) return plantedEntries(w).get(key) === DIR;
  return file === "/" || file === w.top || w.top.startsWith(`${file}/`);
}

interface FolderWriteExpectation {
  text: string;
  /** The path the text names before folder links are followed. */
  lexical: string;
  file: string;
  /** Whether the write names an existing folder: the law judges only these. */
  judged: boolean;
}

function folderWriteExpectation(plan: FolderWriteHistory): FolderWriteExpectation {
  const text = requestText(plan.request, RECORDED_WORLD);
  const { lexical, file } = memberNamed(text, plan.runtime, RECORDED_WORLD);
  return { text, lexical, file, judged: plantedFolder(file, RECORDED_WORLD) };
}

const FOLDER_WRITE_STATES = {
  "a write onto a folder on SSH": (plan: FolderWriteHistory, owed: FolderWriteExpectation) =>
    owed.judged && plan.runtime === "ssh",
  "a write onto a folder on Docker": (plan: FolderWriteHistory, owed: FolderWriteExpectation) =>
    owed.judged && plan.runtime === "docker",
  // W/empty: nothing in it, so any entry the write leaves there is its own.
  "a write onto an empty folder": (_plan: FolderWriteHistory, owed: FolderWriteExpectation) =>
    owed.judged && owed.file === `${RECORDED_WORLD.root}/ws/empty`,
  "a write onto the home": (_plan: FolderWriteHistory, owed: FolderWriteExpectation) =>
    owed.judged && owed.file === RECORDED_WORLD.home,
  "a write onto a folder through a folder link": (
    _plan: FolderWriteHistory,
    owed: FolderWriteExpectation
  ) => owed.judged && owed.lexical !== owed.file,
} satisfies Record<string, (plan: FolderWriteHistory, owed: FolderWriteExpectation) => boolean>;
type FolderWriteStateName = keyof typeof FOLDER_WRITE_STATES;
const FOLDER_WRITE_STATE_NAMES = Object.keys(FOLDER_WRITE_STATES) as FolderWriteStateName[];

/** Plants the world, hands the path to writeFile as asked, and records the result and changes. */
async function driveFolderWrite(
  plan: FolderWriteHistory,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const w = worldFor(plan.runtime);
  try {
    plantWorld(w);
    const runtime = runtimeFor(plan.runtime, w, false);
    const before = snapshot(w, { temps: true });
    const outcome = await callMember(runtime, "writeFile", requestText(plan.request, w), 0);
    const record: MemberRecord = {
      outcome,
      changes: changesBetween(before, snapshot(w, { temps: true })),
    };
    observe("write", asRecorded(record, w));
  } finally {
    fs.rmSync(w.top, { recursive: true, force: true });
    fs.rmSync(`${w.top}.tmp`, { recursive: true, force: true });
  }
}

const folderWrite = (runtime: RemoteKind, request: RequestSpec): FolderWriteHistory => ({
  runtime,
  request,
});

oracleProperty({
  id: "file-tool-path-folder-write",
  owns: ["src/node/runtime/RemoteRuntime.ts#RemoteRuntime.buildWriteCommand"],
  law: {
    statement:
      "For every path a caller hands writeFile on SSH or Docker that names an existing folder, the write fails and leaves every entry as it was, its temp file included, as on LocalRuntime.",
    authority: `${FOLDER_WRITE_DECISION}. Runtime.ts writeFile takes an "Absolute or relative path to file" and "@throws RuntimeError if file cannot be written"; LocalRuntime's rename onto a folder fails with EISDIR and leaves no temp file.`,
    limits: `${LINUX_LIMITS} Each history is one writeFile in the planted world, so a folder that an earlier call created, or one created between the resolve and the mv, is not generated. The folder a path names follows the relative-member law: the base folder (SSH's srcBaseDir, Docker's workspace) for a relative path, the home for \`~\`, \`..\` as text, then folder links. The law compares the failure and the changed entries, \`.mux-tmp.*\` names included, not the error text. Devcontainer's write in the container is DevcontainerRuntime.test.ts's.`,
  },
  histories: {
    arbitrary: fc.record({
      runtime: fc.constantFrom<RemoteKind>("ssh", "docker"),
      request: requestArbWith(fc.constant(false)),
    }),
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: FOLDER_WRITE_STATE_NAMES,
    constructed: [
      {
        name: "a write of ./empty on Docker",
        enters: ["a write onto a folder on Docker", "a write onto an empty folder"],
        build: () => folderWrite("docker", req("./", ["empty"])),
      },
      {
        name: "a write of ~ on SSH",
        enters: ["a write onto a folder on SSH", "a write onto the home"],
        build: () => folderWrite("ssh", req("~", [])),
      },
      {
        name: "a write of W/src/ on SSH",
        enters: ["a write onto a folder on SSH"],
        build: () => folderWrite("ssh", req("W/", ["src"], { tail: "/" })),
      },
      {
        name: "a write of link/f.txt/.. on Docker",
        enters: ["a write onto a folder on Docker", "a write onto a folder through a folder link"],
        build: () =>
          folderWrite("docker", req("", ["link", "f.txt"], { extras: [{ at: 2, extra: ".." }] })),
      },
    ],
  },
  reached: (plan: FolderWriteHistory) => {
    const owed = folderWriteExpectation(plan);
    return FOLDER_WRITE_STATE_NAMES.filter((name) => FOLDER_WRITE_STATES[name](plan, owed));
  },
  // The model: the entry the path names, and whether the planted world holds a folder there.
  model: (plan: FolderWriteHistory) => folderWriteExpectation(plan),
  driver: driveFolderWrite,
  check: (_plan, trace, owed) => {
    if (!owed.judged) return pass;
    const record = trace.find((observation) => observation.checkpoint === "write")?.value;
    if (record === undefined) {
      return violation("write", "the driver recorded no result", FOLDER_WRITE_LAW);
    }
    // LocalRuntime's answer: the rename fails, and no entry changes.
    const refused: MemberRecord = { outcome: { failed: true }, changes: [] };
    return (
      differs(
        "write",
        FOLDER_WRITE_LAW,
        record,
        refused,
        `${quote(owed.text)} names the folder ${owed.file}, and the write did not fail as a no-op`
      ) ?? pass
    );
  },
  calibrations: [
    {
      // What the remote write did before: mv moved its temp file into the folder and the write
      // reported success.
      name: "the write of ./empty on Docker succeeds and leaves its temp file in W/empty",
      law: FOLDER_WRITE_LAW,
      history: { constructed: "a write of ./empty on Docker" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "write"
            ? {
                ...observation,
                value: {
                  outcome: { done: true },
                  changes: [
                    {
                      key: "r1/r2/r3/r4/ws/empty/.mux-tmp.*",
                      before: null,
                      after: fileEntry("WROTE0\n"),
                    },
                  ],
                },
              }
            : observation
        ),
    },
  ],
});
