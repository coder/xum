// Tear property tests of the promise that a file tool opens the file its `path` names: file_read,
// file_edit_insert and file_edit_replace_string on LocalRuntime, SSHRuntime and DockerRuntime,
// judged by the text a call returns, the entries it changes, its warning and the path it reports.
// Ported from tests/oracles/fileToolPath.oracle.ts: its world, request grammar, model (`named`)
// and driver are kept as they were; its laws are the assertions below, each with its authority.
//
// The plausible way to save tokens is to cut W off an absolute path inside W and resolve the
// rest. For `W//x`, `W/~/x` and `W/ /x` that rest is `/x`, `~/x` and ` /x`, which the tools read
// as the root, the home and a trimmed absolute path: another file, under a warning that called it
// the same one. Here the path resolves first, as bash reads it, and the shorter spelling is built
// from that file, so it is only ever a hint.
//
// Three rules make the name. The trim: blanks at either end drop, and the warning names the
// spelling used. The tilde: a first name of `~` is the home (the remote user's on SSH and Docker);
// locally `~/.xum`, `~/.mux` and `~/.cmux` are the Xum home, with empty and `.` names before it
// skipped, and so is the documented Windows form `~\.xum`, the only place on Linux where a
// backslash separates names. The text rule: `.` and empty names drop and `..` drops the name
// before it, as text, before any folder link is followed.
//
// Limits: Linux file systems only (case-sensitive, no Unicode normalization); Windows and
// devcontainer are not generated; HOME is always set; links are folder links before the last
// name, never dangling or looping; writes run one at a time.
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Tool, ToolExecutionOptions } from "ai";
import { expect } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { DockerRuntime } from "@/node/runtime/DockerRuntime";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { SpawnResult } from "@/node/runtime/RemoteRuntime";
import type { Runtime } from "@/node/runtime/Runtime";
import type { AgentSandboxPolicy } from "@/node/runtime/sandbox/agentSandboxTargets";
import { SSHRuntime } from "@/node/runtime/SSHRuntime";
import type { SSHTransport } from "@/node/runtime/transports";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createFileEditInsertTool } from "./file_edit_insert";
import { createFileEditReplaceStringTool } from "./file_edit_replace_string";
import { createFileReadTool } from "./file_read";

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

const WORLDS_FOLDER = await fs.realpath(os.tmpdir());
const WORLD_NAME = "xum-tear-file-tool-path";

/** The world of one runtime's run: its own temp folder (the runtimes of one history run at once). */
function worldFor(kind: string): World {
  return worldAt(path.posix.join(WORLDS_FOLDER, `${WORLD_NAME}-${process.pid}-${kind}`));
}

/** Removes a world and its temp folder. */
async function removeWorld(w: World): Promise<void> {
  await fs.rm(w.top, { recursive: true, force: true });
  await fs.rm(`${w.top}.tmp`, { recursive: true, force: true });
}

/** Plants the world afresh, removing whatever an earlier history left. */
async function plantWorld(w: World): Promise<void> {
  await removeWorld(w);
  await fs.mkdir(`${w.top}.tmp`, { recursive: true });
  for (const folder of [
    w.ws,
    w.home,
    w.xumHome,
    w.outside,
    ...EMPTY_FOLDERS.map((f) => `${w.root}/${f}`),
  ])
    await fs.mkdir(folder, { recursive: true });
  for (const file of FILES) {
    const absolute = `${w.root}/${file}`;
    await fs.mkdir(path.posix.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, plantedContent(file));
  }
  for (const [link, target] of Object.entries(LINKS)) {
    await fs.symlink(`${w.root}/${target}`, `${w.root}/${link}`);
  }
}

/**
 * Every entry under the top (lstat, so a link is recorded, not followed). The atomic write's
 * `.mux-tmp.*` siblings are the atomic-write oracle's, so the walk leaves them out, except for
 * the folder-write law (`temps`), which owes that a write onto a folder leaves no temp file
 * anywhere. A temp's random suffix is recorded as `*`, so a trace holds no random name.
 */
async function snapshot(
  w: World,
  { temps = false }: { temps?: boolean } = {}
): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  const walk = async (folder: string): Promise<void> => {
    for (const found of await fs.readdir(folder)) {
      const temp = found.includes(".mux-tmp.");
      if (temp && !temps) continue;
      const name = temp ? found.replace(/\.mux-tmp\..*$/, ".mux-tmp.*") : found;
      const absolute = path.posix.join(folder, found);
      const relative = path.posix.relative(w.top, path.posix.join(folder, name));
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) entries.set(relative, `link:${await fs.readlink(absolute)}`);
      else if (stat.isDirectory()) {
        entries.set(relative, DIR);
        await walk(absolute);
      } else entries.set(relative, fileEntry(await fs.readFile(absolute, "utf8")));
    }
  };
  await walk(w.top);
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

const ROUTES: ReadonlyArray<readonly string[]> = [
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
  extras: Array<{ at: number; extra: ExtraToken }>;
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
// string are production's; only the transport is the test's.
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
  held: Array<() => void>;
  ranEarly: boolean;
  commandsAfterAbort: number;
  exits: Array<Promise<unknown>>;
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
    getConfig: () => ({ host: "tear" }),
    createPtySession: () => Promise.reject(new Error("no PTY in the test")),
    openReverseForward: () => Promise.reject(new Error("no reverse forward in the test")),
  };
}

/** A container whose shell is a local bash: its home is the world's, its base folder is W. */
class LocalShellDockerRuntime extends DockerRuntime {
  private readonly world: World;

  constructor(world: World) {
    super({ image: "tear", containerName: "tear" });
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
    return new SSHRuntime({ host: "tear", srcBaseDir: w.root }, localTransport(w));
  if (kind === "docker") return new LocalShellDockerRuntime(w);
  const runtime = new LocalRuntime(w.ws);
  if (sandboxed) runtime.agentSandboxPolicy = () => sandboxPolicy(w);
  return runtime;
}

const CALL_OPTIONS: ToolExecutionOptions<unknown> = {
  toolCallId: "tear",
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
  // where the cut falls depends on the world folder's name (the process ID). Neither is judged.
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
  await plantWorld(w);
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
  let before = await snapshot(w);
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
    const after = await snapshot(w);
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

/** Runs the ops on each runtime at once, each in its own world; the worlds go afterwards. */
async function runOn(
  plan: PathHistory,
  kinds: readonly RuntimeKind[],
  options: DriveOptions = {}
): Promise<Array<{ kind: RuntimeKind; w: World; records: OpRecord[] }>> {
  const runs = kinds.map((kind) => ({ kind, w: worldFor(kind) }));
  // Only the local runtime reads HOME and the Xum home from the process (the remote shells get
  // HOME from the transport, the container its home from the seam).
  const envWorld = (runs.find((run) => run.kind === "local") ?? runs[0]).w;
  try {
    const records = await withWorldEnv(envWorld, () =>
      Promise.all(runs.map((run) => driveOne(plan, run.kind, run.w, options)))
    );
    return runs.map((run, at) => ({ ...run, records: records[at] }));
  } finally {
    await Promise.all(runs.map(({ w }) => removeWorld(w)));
  }
}

// ---------------------------------------------------------------------------------------------
// Generators and the oracle's constructed histories.
// ---------------------------------------------------------------------------------------------

function requestGen(nul: Gen<boolean>): Gen<RequestSpec> {
  return gen.record({
    prefix: gen.constantFrom(...PREFIX_TOKENS),
    route: gen.int(0, ROUTES.length - 1),
    extras: gen.array(gen.record({ at: gen.int(0, 3), extra: gen.constantFrom(...EXTRA_TOKENS) }), {
      maxLength: 2,
    }),
    sep: gen.constantFrom(...SEPARATORS),
    tail: gen.constantFrom(...TAILS),
    nul,
  });
}
const someNul: Gen<boolean> = gen.frequency([
  [9, gen.constant(false)],
  [1, gen.constant(true)],
]);
const noNul: Gen<boolean> = gen.constant(false);

// A remote op starts two to four shells and a local op none, so one generated history in twenty
// runs remotely; the constructed histories put every remote shape into every run.
const mostlyLocal: Gen<RuntimeKind> = gen.frequency([
  [38, gen.constant<RuntimeKind>("local")],
  [1, gen.constant<RuntimeKind>("ssh")],
  [1, gen.constant<RuntimeKind>("docker")],
]);

function historyGen(
  tools: readonly ToolName[],
  runtimes: Gen<RuntimeKind>,
  {
    maxOps = 3,
    nul = someNul,
    abort,
  }: { maxOps?: number; nul?: Gen<boolean>; abort?: Gen<AbortPoint> } = {}
): Gen<PathHistory> {
  const request = requestGen(nul);
  const tool = gen.constantFrom(...tools);
  const opGen: Gen<Op> =
    abort === undefined ? gen.record({ tool, request }) : gen.record({ tool, request, abort });
  return gen.record({
    runtime: runtimes,
    ops: gen.array(opGen, { minLength: 1, maxLength: maxOps }),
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
const history = (runtime: RuntimeKind, ...ops: Op[]): [PathHistory] => [{ runtime, ops }];
const ALL_TOOLS: readonly ToolName[] = ["read", "insert", "replace"];

/** Whether fileCommon hands the runtime a path that starts from the home (`~` as first name). */
const startsFromHome = (asked: string) => asked === "~" || asked.startsWith("~/");

/** The folders above a key, each a key too. */
function ancestorsOf(key: string): string[] {
  const names = key.split("/");
  return names.slice(0, -1).map((_, depth) => names.slice(0, depth + 1).join("/"));
}

/** The spelling a warning names first: it quotes spellings in single quotes. */
function firstSpelling(warning: string): string | undefined {
  return /'([^']*)'/.exec(warning)?.[1];
}

/** The text a key holds as a file, or null when it holds none. */
function fileText(entries: Map<string, Entry>, key: string | null): string | null {
  const entry = key === null ? undefined : entries.get(key);
  return entry?.startsWith("file:") === true ? entry.slice(5) : null;
}

/** The record's summary; an op that threw breaks "no throw" before any other rule can judge it. */
function summaryOf(record: OpRecord): ToolSummary {
  // file_edit_operation.ts, file_edit_insert.ts and file_read.ts turn every error into a result
  // (their catch blocks return { success: false, error }).
  expect("threw" in record.outcome ? record.outcome.threw : null, "no throw").toBeNull();
  expect(
    record.fedBack !== null && "threw" in record.fedBack ? record.fedBack.threw : null,
    "no throw: the fed-back read"
  ).toBeNull();
  return (record.outcome as { returned: ToolSummary }).returned;
}

// ---------------------------------------------------------------------------------------------
// One runtime: the file read is the file named, an edit changes only the file named, a rewrite
// says so, a reported path names the same file, no throw.
// ---------------------------------------------------------------------------------------------

/**
 * Judges each op of a history on its runtime against the model:
 * - The file read is the file named (toolDefinitions.ts: file_edit_* take "File path (absolute or
 *   workspace-relative)" and file_read "File path (absolute or relative)"; fileCommon.ts
 *   resolvePathWithinCwd: "bash reaches the same files, so file tools resolve the exact path asked
 *   for"; decisions by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06: PR1 A, PR4 B, PR5 A, PR6 A
 *   and F11; legacyMux.ts getLocalProductHomeTildeSuffix): a read of a regular file returns its
 *   current text, of a missing file or a folder fails, and changes nothing.
 * - An edit changes only the file named (runtimeContract.test.ts: "a written file reads back, and
 *   the write creates its parent folders"; Runtime.ts: "Adapters canonicalize tilde and relative
 *   paths"): a successful edit changes the named file's entry and creates only the missing folders
 *   on its way; a failed edit changes no entry, so a failed write leaves no folder of its own
 *   (decision by the oracle program lead under delegation from Thomas Kosiewski, 2026-12-06).
 * - A rewrite says so (commit ce69a5c38, #503; fileCommon.ts's hint "helps save tokens by
 *   encouraging relative paths"): a successful result warns exactly when the request had blanks at
 *   either end or is absolute and names a file inside W, and the first spelling the warning quotes
 *   names the same file.
 * - A reported path names the same file (decision PR7 A): the diff's `Index:` path or the
 *   directory error's path names the request's file, and file_read of it, sent right after,
 *   returns that file's current text, or fails when it is no file.
 */
async function judgeOneRuntime(plan: PathHistory): Promise<void> {
  const [{ w, records }] = await runOn(plan, [plan.runtime], { feedBack: true });
  const entries = plantedEntries(w);
  for (const [index, planned] of plan.ops.entries()) {
    const record = records[index];
    const summary = summaryOf(record);
    const text = requestText(planned.request, w);
    const naming = named(text, w, plan.runtime);
    const key = keyOf(naming.file, w);
    const before = fileText(entries, key);
    for (const change of record.changes) {
      if (change.after === null) entries.delete(change.key);
      else entries.set(change.key, change.after);
    }
    if (planned.tool === "read") {
      expect(record.changes, "a read changes nothing").toEqual([]);
      expect(summary.success, "a read succeeds exactly when it names a file").toBe(before !== null);
      if (summary.success) {
        expect(summary.content, "the file read is the file named").toBe(before);
      }
    } else if (!summary.success) {
      expect(record.changes, "a failed edit changes no entry").toEqual([]);
    } else {
      const ancestors = new Set(key === null ? [] : ancestorsOf(key));
      const others = record.changes.filter(
        (change) =>
          change.key !== key &&
          !(ancestors.has(change.key) && change.before === null && change.after === DIR)
      );
      expect(others, "an edit changes only the file named and the folders on its way").toEqual([]);
      expect(
        record.changes.find((change) => change.key === key)?.after?.startsWith("file:"),
        "a successful edit changes the file named"
      ).toBe(true);
    }
    if (summary.success) {
      expect(summary.warning !== null, "a rewrite says so, and only a rewrite").toBe(
        rewriteOwed(text, naming, w)
      );
      if (summary.warning !== null) {
        const spelling = firstSpelling(summary.warning);
        expect(
          spelling === undefined ? null : named(spelling, w, plan.runtime).file,
          "the warning's spelling names the file named"
        ).toBe(naming.file);
      }
    }
    if (summary.reported !== null) {
      expect(
        named(summary.reported, w, plan.runtime).file,
        "a reported path names the same file"
      ).toBe(naming.file);
      const fedBack =
        record.fedBack !== null && "returned" in record.fedBack ? record.fedBack.returned : null;
      expect(
        fedBack?.success === true ? fedBack.content : null,
        "a read of the reported path returns the file's current text"
      ).toBe(fileText(entries, key));
    }
  }
}

/** An insert of `~/src/<over-long>/main.ts` or of `a/b.txt/<over-long>`, on one runtime. */
const overLongInsert = (runtime: RuntimeKind, at: "folder" | "last"): [PathHistory] =>
  history(
    runtime,
    op(
      "insert",
      at === "folder"
        ? req("~/", ["src", "main.ts"], { extras: [{ at: 1, extra: "long" }] })
        : req("", ["a", "b.txt"], { extras: [{ at: 2, extra: "long" }] })
    )
  );

// The oracle's constructed histories of the read, edit, failed-write, rewrite, report and
// no-throw laws: W-joined rests that start with a slash, a tilde or a blank, blanks at an end, a
// backslash after ~/, ~\ forms, the Xum home behind an empty name, a project's own .xum folder,
// a link before .., %USERPROFILE%, a remote ~/.xum, two trailing slashes, folders with a blank,
// names too long for the file system, NULs, and names that end in a blank.
const ONE_RUNTIME_EXAMPLES: Array<[PathHistory]> = [
  history("local", op("read", req("W//", ["src", "main.ts"]))),
  history("docker", op("read", req("W/W/", ["src", "main.ts"]))),
  history("local", op("read", req("W/~/", ["h.txt"]))),
  history("ssh", op("read", req("W/ ", ["src", "main.ts"]))),
  history("local", op("read", req("", ["src", "main.ts"], { tail: " " }))),
  history(
    "local",
    op("read", req("~/", ["a\\b.txt"])),
    op("read", req("~/", [".xum", "x.md"], { sep: "\\" }))
  ),
  history(
    "local",
    op("read", req("~\\", ["h.txt"])),
    op("read", req("~\\", [".xum", "x.md"], { sep: "\\" }))
  ),
  history(
    "local",
    op("read", req("~/", [".xum", "x.md"], { extras: [{ at: 0, extra: "" }] })),
    op("read", req("~/", [".xum", "x.md"], { extras: [{ at: 0, extra: "." }] }))
  ),
  history(
    "local",
    op("read", req("./", [".xum", "x.md"])),
    op("read", req("../", [".mux", "x.md"]))
  ),
  history("ssh", op("read", req("~/", ["link", "..", "x.txt"]))),
  history("local", op("read", req("", ["x.txt"], { extras: [{ at: 0, extra: "userprofile" }] }))),
  history("docker", op("read", req("~/", [".xum", "x.md"]))),
  history("ssh", op("read", req("", ["x.txt"], { extras: [{ at: 1, extra: "" }], tail: "/" }))),
  history("ssh", op("replace", req("", ["my docs", "readme.md"]))),
  history("docker", op("insert", req("", ["new dir", "x.txt"]))),
  history("docker", op("insert", req("", ["my docs", "readme.md"]))),
  history("ssh", op("insert", req("", ["new dir", "x.txt"]))),
  history(
    "local",
    op("insert", req("W/W/", ["src", "main.ts"])),
    op("insert", req("W//", ["src", "main.ts"]))
  ),
  history("local", op("insert", req("W/~/", ["h.txt"]))),
  history("local", op("replace", req("", ["src", "main.ts"], { tail: " " }))),
  history("local", op("insert", req("~/", ["a\\b.txt"]))),
  // SSH resolves `~` with a remote echo, whose output it trimmed: the blank went too.
  history("ssh", op("insert", req("~/", ["src", "main.ts"], { tail: " /" }))),
  overLongInsert("local", "folder"),
  overLongInsert("local", "last"),
  overLongInsert("ssh", "folder"),
  overLongInsert("docker", "last"),
  history("local", op("insert", req("", ["empty"], { extras: [{ at: 1, extra: "long" }] }))),
  history("local", op("insert", req("", ["n1", "n2", "n.txt"], { nul: true }))),
  history("local", op("insert", req("W/", ["src", "main.ts"]))),
  history("local", op("replace", req("W/", ["src", "main.ts"]))),
  history(
    "local",
    op("read", req("W/~/", ["h.txt"])),
    op("read", req("R/", ["ws", "src", "main.ts"], { extras: [{ at: 0, extra: "zz/.." }] }))
  ),
  history(
    "local",
    op("replace", req(" ", ["src", "main.ts"])),
    op("read", req("~/", ["h.txt"], { tail: "\n" }))
  ),
  history(
    "ssh",
    op("read", req("W/", ["ws", "src", "main.ts"], { extras: [{ at: 0, extra: ".." }] }))
  ),
  history(
    "docker",
    op("read", req("W/", ["src", "main.ts"], { tail: " " })),
    op("read", req("W/", ["x.txt"]))
  ),
  history("local", op("insert", req("", ["src", "main.ts"], { tail: " /" }))),
  history(
    "local",
    op("insert", req("./", ["~", "h.txt"])),
    op("read", req("W/~/", [])),
    op("read", req("~", []))
  ),
  history("ssh", op("replace", req("", ["src", "main.ts"], { tail: " /" }))),
  history("ssh", op("replace", req("", ["src", "main.ts"], { nul: true }))),
  history("docker", op("replace", req("", ["src", "main.ts"], { nul: true }))),
  history(
    "local",
    op("insert", req("", ["new.txt"], { extras: [{ at: 0, extra: "long" }] })),
    op("read", req("~/", ["h.txt"], { nul: true }))
  ),
];

propTest(
  "a file tool opens the file its path names, warns of every rewrite, and reports that file",
  { seed: 1, maxRuns: 100, maxShrinkTrials: 100, timeout: 240_000 },
  ONE_RUNTIME_EXAMPLES.reduce(
    (prop, example) => prop.example(example),
    property(historyGen(ALL_TOOLS, mostlyLocal), judgeOneRuntime)
  )
);

// ---------------------------------------------------------------------------------------------
// The sandbox decides about the file named.
// ---------------------------------------------------------------------------------------------

/** The stub policy's answer for the named file: writes only in W, reads closed in the home. */
function policyRefuses(tool: ToolName, file: string, w: World): boolean {
  const under = (folder: string) => file === folder || file.startsWith(`${folder}/`);
  return tool === "read" ? under(w.home) && !under(w.ws) : !under(w.ws);
}

propTest(
  // fileCommon.ts resolvePathWithinCwd: the sandbox "throws AgentSandboxPathError for a path the
  // sandbox closes to bash"; fileToolSandbox.ts assertFileToolSandboxAllows: "so file tools follow
  // the same rules as the shell". The stub policy is fileCommon.test.ts's. Local runtime only, no
  // NUL: only the local runtime has a policy, and a NUL names no path a policy could judge.
  "the sandbox refuses a file tool exactly when its policy refuses the file named",
  { seed: 1, maxRuns: 40, maxShrinkTrials: 100, timeout: 120_000 },
  property(
    historyGen(["read", "insert"], gen.constant<RuntimeKind>("local"), { nul: noNul }),
    async (plan) => {
      const [{ w, records }] = await runOn(plan, ["local"], { sandboxed: true });
      for (const [index, planned] of plan.ops.entries()) {
        const summary = summaryOf(records[index]);
        const file = named(requestText(planned.request, w), w, "local").file;
        // fileToolSandbox.ts AgentSandboxPathError: what a refusal says.
        const refused =
          !summary.success && (summary.error ?? "").includes("The agent sandbox blocks");
        expect(refused, "the sandbox decides about the file named").toBe(
          policyRefuses(planned.tool, file, w)
        );
      }
    }
  )
    .example(
      history(
        "local",
        op("insert", req("W//", ["outside", "other.txt"])),
        op("insert", req("W/W/", ["x.txt"]))
      )
    )
    .example(history("local", op("insert", req("../", ["outside", "x.txt"]))))
    .example(
      history("local", op("read", req("~/", ["h.txt"])), op("read", req("\t", ["src", "main.ts"])))
    )
);

// ---------------------------------------------------------------------------------------------
// On SSH and Docker: a NUL is refused before any command; an absolute path starts no resolve.
// ---------------------------------------------------------------------------------------------

const remote: Gen<RuntimeKind> = gen.constantFrom<RuntimeKind>("ssh", "docker");

/** A read, a create below a missing folder and a replace, each with a NUL, on one runtime. */
const nulOps = (runtime: RuntimeKind): [PathHistory] =>
  history(
    runtime,
    op("read", req("~/", ["h.txt"], { nul: true })),
    op("insert", req("", ["new dir", "x.txt"], { nul: true })),
    op("replace", req("W/", ["src", "main.ts"], { nul: true }))
  );

propTest(
  // Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33),
  // 2026-12-07: a path that holds a NUL is refused on SSH, Docker and devcontainer before any
  // command runs; the SSH2 transport sends a command's bytes to the host as they are, NUL included.
  "a path with a NUL is refused on SSH and Docker before any remote command",
  { seed: 1, maxRuns: 10, maxShrinkTrials: 50, timeout: 120_000 },
  property(historyGen(ALL_TOOLS, remote, { nul: gen.constant(true) }), async (plan) => {
    const [{ records }] = await runOn(plan, [plan.runtime], { countCommands: true });
    for (const record of records) {
      expect(summaryOf(record).success, "a NUL is refused").toBe(false);
      expect(record.commands, "a NUL starts no remote command").toBe(0);
      expect(record.changes, "a NUL changes no entry").toEqual([]);
    }
  })
    .example(nulOps("ssh"))
    .example(nulOps("docker"))
);

propTest(
  // The same decision; Runtime.ts readFile and writeFile: "Adapters canonicalize tilde and
  // relative paths", so an absolute path needs no round trip to the host to name its file. A
  // resolve is a command that starts a login shell, where SSHRuntime expands `~`.
  "on SSH, an absolute path starts no remote command that resolves it",
  { seed: 1, maxRuns: 10, maxShrinkTrials: 50, timeout: 120_000 },
  property(historyGen(ALL_TOOLS, gen.constant<RuntimeKind>("ssh")), async (plan) => {
    const [{ w, records }] = await runOn(plan, ["ssh"], { countResolves: true });
    for (const [index, planned] of plan.ops.entries()) {
      if (startsFromHome(requestText(planned.request, w).trim())) continue;
      expect(records[index].resolves, "an absolute path starts no remote resolve").toBe(0);
    }
  })
    .example(
      history(
        "ssh",
        op("read", req("W/", ["src", "main.ts"])),
        op("insert", req("", ["src", "new.txt"])),
        op("replace", req("W/~/", ["h.txt"]))
      )
    )
    .example(history("ssh", op("read", req("~\\", ["x.txt"])), op("read", req("~/", ["h.txt"]))))
);

// ---------------------------------------------------------------------------------------------
// Every runtime names the same file.
// ---------------------------------------------------------------------------------------------

/** What two runtimes must agree on for one op: whether it worked, what it read, what it changed. */
function agreement(record: OpRecord, w: World): unknown {
  // Each runtime has its own world, so the keys hold its folder's name; compare them as one.
  const name = path.posix.basename(w.top);
  const same = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (_key, field: unknown) =>
        typeof field === "string" ? field.replaceAll(name, WORLD_NAME) : field
      )
    ) as unknown;
  if ("threw" in record.outcome) return same({ outcome: record.outcome, changes: record.changes });
  const { success, content } = record.outcome.returned;
  return same({ outcome: { success, content }, changes: record.changes });
}

propTest(
  // runtimeContract.test.ts: the file members "must behave alike on LocalRuntime and on
  // FakeRuntime"; decisions PR3 A and PR5 A (`..` is text on every runtime). `~/.xum`, `~/.mux`
  // and `~/.cmux` name the Xum home locally and a folder in the remote home by design, so the ops
  // from the first one on are not compared.
  "local, SSH and Docker read the same file and change the same entries",
  { seed: 1, maxRuns: 4, maxShrinkTrials: 30, timeout: 120_000 },
  property(
    historyGen(ALL_TOOLS, gen.constant<RuntimeKind>("local"), { maxOps: 2 }),
    async (plan) => {
      const runs = await runOn(plan, RUNTIMES);
      const local = runs[0];
      for (const [index, planned] of plan.ops.entries()) {
        const naming = named(requestText(planned.request, local.w), local.w, "local");
        if (naming.productHome) break;
        for (const run of runs.slice(1)) {
          summaryOf(run.records[index]);
          expect(agreement(run.records[index], run.w), `${run.kind} and local agree`).toEqual(
            agreement(local.records[index], local.w)
          );
        }
      }
    }
  )
    .example(history("local", op("read", req("~/", ["link", "..", "x.txt"]))))
    .example(history("local", op("read", req("~/", ["a\\b.txt"]))))
    .example(
      history(
        "local",
        op("replace", req("", ["my docs", "readme.md"])),
        op("insert", req("./", ["new dir", "x.txt"]))
      )
    )
    .example(
      history(
        "local",
        op("read", req("", ["src", "main.ts"], { extras: [{ at: 1, extra: "zz/.." }] }))
      )
    )
);

// ---------------------------------------------------------------------------------------------
// An aborted file-tool call stops at once and changes nothing.
// ---------------------------------------------------------------------------------------------

/** The error an abort without a reason carries: what the test's Stop produces. */
const ABORT_ERROR_MESSAGE = (() => {
  const controller = new AbortController();
  controller.abort();
  return (controller.signal.reason as Error).message;
})();

/** One insert and one replace of a planted `~` file, an insert of a missing one, and a read. */
const abortedOps = (runtime: RuntimeKind, point: AbortPoint): [PathHistory] =>
  history(
    runtime,
    op("insert", req("~/", ["h.txt"]), point),
    op("replace", req("~/", ["x.txt"]), point),
    op("insert", req("~/", ["new.txt"]), point),
    op("read", req("~/", ["h.txt"]), point)
  );

propTest(
  // Rulings by the oracle program lead under delegation from Thomas Kosiewski (GitHub
  // ThomasK33), 2026-12-07; RemoteRuntime.ts resolveWithAbort: a canceled file operation "must
  // not wait out the resolver"; file_edit_operation.ts answers an aborted edit with the abort's
  // reason before it writes; RemoteRuntime.exec refuses an aborted signal. An abort fires before
  // the call, or as soon as the call asks the host to resolve its path (SSH, a path from the home).
  "an aborted file-tool call on SSH or Docker stops at once, changes nothing and says so",
  { seed: 1, maxRuns: 10, maxShrinkTrials: 30, timeout: 180_000 },
  property(
    historyGen(ALL_TOOLS, remote, {
      maxOps: 4,
      nul: noNul,
      abort: gen.constantFrom<AbortPoint>("before", "resolve"),
    }),
    async (plan) => {
      const [{ w, records }] = await runOn(plan, [plan.runtime]);
      for (const [index, planned] of plan.ops.entries()) {
        const asked = requestText(planned.request, w).trim();
        const fromHome = startsFromHome(asked);
        const fires =
          planned.abort === "before" ||
          (planned.abort === "resolve" && plan.runtime === "ssh" && fromHome);
        if (!fires) continue;
        const record = records[index];
        const summary = summaryOf(record);
        expect(record.aborted?.fired, "the abort fired").toBe(true);
        expect(summary.success, "an aborted call fails").toBe(false);
        expect(/abort/i.test(summary.error ?? ""), "an aborted call says it was aborted").toBe(
          true
        );
        if (fromHome) {
          expect(
            summary.error ?? "",
            "an aborted resolve fails with the abort's own error"
          ).toContain(ABORT_ERROR_MESSAGE);
        }
        expect(record.changes, "an aborted call changes nothing").toEqual([]);
        expect(record.aborted?.commandsAfterAbort, "an aborted call starts no file command").toBe(
          0
        );
        expect(
          record.aborted?.waitedForResolve,
          "an aborted call does not wait for the resolver"
        ).toBe(false);
      }
    }
  )
    .example(abortedOps("ssh", "resolve"))
    .example(
      history(
        "ssh",
        op("insert", req("~/", ["h.txt"]), "before"),
        op("replace", req("W/", ["src", "main.ts"]), "before"),
        op("insert", req("", ["new dir", "x.txt"]), "before"),
        op("read", req("~/", ["x.txt"]), "before")
      )
    )
    .example(abortedOps("docker", "before"))
);

// ---------------------------------------------------------------------------------------------
// The remote file members: a relative path names the file under the base folder, and a write onto
// a folder fails and changes nothing.
// ---------------------------------------------------------------------------------------------

type Member = "readFile" | "writeFile" | "stat" | "ensureDir";
const MEMBERS: readonly Member[] = ["readFile", "writeFile", "stat", "ensureDir"];
type RemoteKind = "ssh" | "docker";
interface MemberOp {
  member: Member;
  request: RequestSpec;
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

/** Runs `run` in a fresh planted world of its own name, removed afterwards. */
async function inWorld<T>(name: string, run: (w: World) => Promise<T>): Promise<T> {
  const w = worldFor(name);
  try {
    await plantWorld(w);
    return await run(w);
  } finally {
    await removeWorld(w);
  }
}

/** Each member op's outcome and the entries it changed, keyed from the world's top. */
async function runMembers(
  kind: RemoteKind,
  ops: readonly MemberOp[],
  w: World,
  spell: (text: string) => string
) {
  const runtime = runtimeFor(kind, w, false);
  const out: Array<{ outcome: MemberOutcome; changes: Change[] }> = [];
  let before = await snapshot(w);
  for (const [index, planned] of ops.entries()) {
    const outcome = await callMember(
      runtime,
      planned.member,
      spell(requestText(planned.request, w)),
      index
    );
    const after = await snapshot(w);
    out.push({ outcome, changes: changesBetween(before, after) });
    before = after;
  }
  return out;
}

/** A request of the relative prefixes only: the route, extras and tail as any other request's. */
const relativeRequestGen: Gen<RequestSpec> = gen.record({
  prefix: gen.constantFrom<PrefixToken>("", "./", "../"),
  route: gen.int(0, ROUTES.length - 1),
  extras: gen.array(gen.record({ at: gen.int(0, 3), extra: gen.constantFrom(...EXTRA_TOKENS) }), {
    maxLength: 2,
  }),
  sep: gen.constantFrom(...SEPARATORS),
  tail: gen.constantFrom(...TAILS),
  nul: noNul,
});
const memberOp = (member: Member, request: RequestSpec): MemberOp => ({ member, request });
const remoteKind: Gen<RemoteKind> = gen.constantFrom<RemoteKind>("ssh", "docker");

propTest(
  // Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub
  // ThomasK33), 2026-12-07. Runtime.ts readFile, writeFile, stat and ensureDir take an "Absolute or
  // relative path", and "Adapters canonicalize tilde and relative paths"; RemoteRuntime.test.ts
  // "resolves relative and tilde paths inside file operations" (#3997). Each op runs twice, each
  // run in its own world: as asked, and with each relative path spelled as the base folder joined
  // with it (`..` as text). Any other path goes as asked in both runs, so later ops share a world.
  "a relative path handed a remote file member names the file under the base folder",
  { seed: 1, maxRuns: 10, maxShrinkTrials: 30, timeout: 120_000 },
  property(
    remoteKind,
    gen.array(gen.record({ member: gen.constantFrom(...MEMBERS), request: relativeRequestGen }), {
      minLength: 1,
      maxLength: 4,
    }),
    async (kind, ops) => {
      const relabel = (value: unknown, w: World) =>
        JSON.parse(
          JSON.stringify(value).replaceAll(path.posix.basename(w.top), WORLD_NAME)
        ) as unknown;
      const [asked, absolute] = await Promise.all([
        inWorld("relative", async (w) =>
          relabel(await runMembers(kind, ops, w, (text) => text), w)
        ),
        inWorld("absolute", async (w) =>
          relabel(
            await runMembers(kind, ops, w, (text) =>
              isRelative(text) ? path.posix.resolve(baseFolder(kind, w), text) : text
            ),
            w
          )
        ),
      ]);
      const askedRuns = asked as unknown[];
      const absoluteRuns = absolute as unknown[];
      for (const [index, planned] of ops.entries()) {
        if (!isRelative(requestText(planned.request, worldFor("relative")))) continue;
        expect(askedRuns[index], "a relative path names the file under the base folder").toEqual(
          absoluteRuns[index]
        );
      }
    }
  )
    .example([
      "ssh",
      [
        memberOp("ensureDir", req("", ["n1", "n2", "n.txt"])),
        memberOp("readFile", req("", ["ws", "src", "main.ts"])),
        memberOp("writeFile", req("./", ["new dir", "x.txt"])),
        memberOp(
          "stat",
          req("", ["ws", "src", "main.ts"], { extras: [{ at: 1, extra: "zz/.." }] })
        ),
      ],
    ])
    .example([
      "docker",
      [
        memberOp("ensureDir", req("", ["n1", "n2", "n.txt"])),
        memberOp("readFile", req("", ["src", "main.ts"], { extras: [{ at: 0, extra: "zz/.." }] })),
        memberOp("writeFile", req("", ["my docs", "new.txt"])),
      ],
    ])
    .example([
      "ssh",
      [
        memberOp("writeFile", req("", ["x.txt"], { extras: [{ at: 0, extra: "~u" }] })),
        memberOp("readFile", req("../", ["outside", "x.txt"])),
      ],
    ])
    // CI's counterexample (run 49398272206) wrote `~` and then read `./~`: the law judges no `~`
    // path, but every later op runs in the world it left.
    .example([
      "ssh",
      [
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
        memberOp("ensureDir", req("", ["n1", "n2", "n.txt"], { extras: [{ at: 1, extra: "~" }] })),
      ],
    ])
    .example([
      "docker",
      [
        memberOp("ensureDir", req("", ["n1", "n2", "n.txt"], { extras: [{ at: 0, extra: "~" }] })),
        memberOp("stat", req("./", ["n1", "n2", "n.txt"], { extras: [{ at: 0, extra: "~" }] })),
        memberOp("writeFile", req("", ["src", "new.txt"], { extras: [{ at: 1, extra: "~" }] })),
        memberOp("readFile", req("./", ["src", "new.txt"], { extras: [{ at: 1, extra: "~" }] })),
      ],
    ])
);

/**
 * The entry a remote member names, the text taken as given (members do not trim): a first name
 * of `~` is the home, a leading `/` the root, any other path is under the base folder; `.` and
 * empty names drop and `..` drops the name before it, as text; then folder links are followed.
 */
function memberNamed(text: string, kind: RemoteKind, w: World): string {
  const fromHome = text === "~" || text.startsWith("~/");
  const base = fromHome ? w.home : text.startsWith("/") ? "/" : baseFolder(kind, w);
  const names = base.split("/").filter((name) => name !== "");
  for (const name of (fromHome ? text.slice(1) : text).split("/")) {
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  return followLinks(`/${names.join("/")}`, w);
}

/** Whether the planted world holds a folder at `file`: a planted one, or one the top sits in. */
function plantedFolder(file: string, w: World): boolean {
  const key = keyOf(file, w);
  if (key !== null) return plantedEntries(w).get(key) === DIR;
  return file === "/" || file === w.top || w.top.startsWith(`${file}/`);
}

propTest(
  // Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14. Runtime.ts writeFile takes an
  // "Absolute or relative path to file" and "@throws RuntimeError if file cannot be written";
  // LocalRuntime's rename onto a folder fails with EISDIR and leaves no temp file. The walk keeps
  // the `.mux-tmp.*` names here: the remote write used to move its temp file into the folder.
  "a remote write onto a folder fails and leaves every entry, its temp file included",
  { seed: 1, maxRuns: 40, maxShrinkTrials: 50, timeout: 120_000 },
  property(remoteKind, requestGen(noNul), async (kind, request) => {
    await inWorld(kind, async (w) => {
      const text = requestText(request, w);
      if (!plantedFolder(memberNamed(text, kind, w), w)) return;
      const before = await snapshot(w, { temps: true });
      const outcome = await callMember(runtimeFor(kind, w, false), "writeFile", text, 0);
      expect(outcome, "a write onto a folder fails").toEqual({ failed: true });
      expect(
        changesBetween(before, await snapshot(w, { temps: true })),
        "a write onto a folder changes nothing"
      ).toEqual([]);
    });
  })
    .example(["docker", req("./", ["empty"])])
    .example(["ssh", req("~", [])])
    .example(["ssh", req("W/", ["src"], { tail: "/" })])
    .example(["docker", req("", ["link", "f.txt"], { extras: [{ at: 2, extra: ".." }] })])
);
