import * as path from "node:path";
import { assignXumEnvironmentValue, resolveXumEnvironmentValue } from "@/common/compat/legacyMux";
import { getXumHome } from "@/common/constants/paths";
import { SERVER_AUTH_TOKEN_ENV_NAMES } from "@/common/constants/xumToolBridge";

const CHILD_ENV_KEYS_TO_STRIP = [
  "AGENT_BROWSER_SESSION",
  "AGENT_BROWSER_STREAM_PORT",
  // Strip both generations so a child cannot re-inherit either vendored-bin pointer.
  "XUM_VENDORED_BIN_DIR",
  "MUX_VENDORED_BIN_DIR",
  // Linux desktop identity (app_id source). Electron sets it in our process env
  // (from package.json desktopName, or main.ts for launch modes without a
  // package.json). Chromium/Electron apps launched from a mux terminal would
  // inherit it and group under mux's taskbar entry.
  "CHROME_DESKTOP",
] as const;

// An agent inherits a root *default*, never an explicit root selection or server override.
// Drop both spellings, including alternate casing on Windows.
const overrides: NodeJS.ProcessEnv = {};
for (const suffix of ["ROOT", "SERVER_URL", "TOOL_URL", "TOOL_TOKEN"]) {
  assignXumEnvironmentValue(overrides, suffix, "");
}
const SERVER_OVERRIDES = new Set([...Object.keys(overrides), ...SERVER_AUTH_TOKEN_ENV_NAMES]);
const WORKSPACE_CONTEXT = new Set([
  "XUM_WORKSPACE_ROOT",
  "XUM_SERVER_AUTH_TOKEN_FILE",
  "XUM_TOOL_CALL_ID",
  "XUM_WORKSPACE_SANDBOX",
]);

function stripKeys(env: NodeJS.ProcessEnv, names: ReadonlySet<string>): void {
  for (const key of Object.keys(env)) {
    if (names.has(key.toUpperCase())) delete env[key];
  }
}

/** A sandbox cannot inherit a binding, discover an instance or start a private runner. */
export function stripSandboxedChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped: NodeJS.ProcessEnv = { ...env };
  for (const key of CHILD_ENV_KEYS_TO_STRIP) delete stripped[key];
  stripKeys(stripped, SERVER_OVERRIDES);
  stripKeys(stripped, WORKSPACE_CONTEXT);
  stripped.XUM_WORKSPACE_SANDBOX = "1";
  return stripped;
}

function normalizePathEntry(entry: string): string {
  const resolved = path.resolve(entry);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getXumVendoredBinDirs(env: NodeJS.ProcessEnv): string[] {
  const candidates = [
    resolveXumEnvironmentValue("VENDORED_BIN_DIR", env),
    path.join(getXumHome(), "bin"),
  ];
  return candidates
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => normalizePathEntry(value.trim()));
}

export function sanitizeXumChildPath(
  pathValue: string | undefined,
  env: NodeJS.ProcessEnv
): string | undefined {
  if (pathValue == null) {
    return pathValue;
  }

  const vendoredBinDirs = getXumVendoredBinDirs(env);
  if (vendoredBinDirs.length === 0) {
    return pathValue;
  }

  const sanitizedEntries = pathValue
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .filter((entry) => !vendoredBinDirs.includes(normalizePathEntry(entry)));

  return sanitizedEntries.join(path.delimiter);
}

/**
 * `pointerEnv` is where the vendored-bin pointer is looked up. It defaults to
 * `env`; pass the full host env when `env` is a reduced base (#6509), which
 * drops the pointer but must still lose the vendored PATH entries.
 */
export function sanitizeXumChildEnv(
  env: NodeJS.ProcessEnv,
  pointerEnv: NodeJS.ProcessEnv = env
): NodeJS.ProcessEnv {
  const sanitizedEnv: NodeJS.ProcessEnv = { ...env };
  const sanitizedPath = sanitizeXumChildPath(env.PATH ?? env.Path, pointerEnv);

  for (const key of CHILD_ENV_KEYS_TO_STRIP) {
    delete sanitizedEnv[key];
  }

  if (sanitizedPath !== undefined) {
    sanitizedEnv.PATH = sanitizedPath;
    sanitizedEnv.Path = sanitizedPath;
  }

  return sanitizedEnv;
}

/**
 * #6509: host variables a child started with `hostEnv: "minimal"` (managed
 * plugin stdio MCP servers) still receives. Mirrors Codex, the reference host
 * for the `.mcp.json` dialect: codex-rs/rmcp-client/src/utils.rs
 * DEFAULT_ENV_VARS (Unix) and protocol/src/shell_environment.rs
 * WINDOWS_CORE_ENV_VARS. The Agent Plugins spec lets a client choose this base
 * ("may inherit, omit, or sanitize ambient environment variables").
 * Proxy variables are left out on purpose, as in Codex: their URLs can carry
 * credentials.
 */
const MINIMAL_POSIX_ENV_VARS = [
  "HOME",
  "LOGNAME",
  "PATH",
  "SHELL",
  "USER",
  "__CF_USER_TEXT_ENCODING",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "TZ",
] as const;

const MINIMAL_WINDOWS_ENV_VARS = [
  "PATH",
  "PATHEXT",
  "SHELL",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "USERNAME",
  "USERDOMAIN",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PROGRAMDATA",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "POWERSHELL",
  "PWSH",
  // Not in the Codex list: Xum runs commands through Git Bash, which reads HOME.
  "HOME",
] as const;

/**
 * CA bundle paths, so servers behind a TLS-inspecting proxy still connect.
 * Codex's CUSTOM_CA_ENV_KEYS (codex-rs network-proxy certs.rs) minus its own
 * CODEX_CA_CERTIFICATE, plus SSL_CERT_DIR (OpenSSL's directory variant).
 */
const CA_BUNDLE_ENV_VARS = [
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
  "GIT_SSL_CAINFO",
  "CARGO_HTTP_CAINFO",
  "PIP_CERT",
  "BUNDLE_SSL_CA_CERT",
  "npm_config_cafile",
  "NPM_CONFIG_CAFILE",
] as const;

/**
 * Pick the minimal host environment for a sandboxed child. Windows names match
 * case-insensitively (the env block is case-insensitive there) and keep their
 * casing. Values that start with "()" are exported bash functions and are
 * dropped, as in the MCP TypeScript SDK's getDefaultEnvironment.
 */
export function pickMinimalChildEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const isWindows = platform === "win32";
  const allowed = new Set<string>(
    [...(isWindows ? MINIMAL_WINDOWS_ENV_VARS : MINIMAL_POSIX_ENV_VARS), ...CA_BUNDLE_ENV_VARS].map(
      (name) => (isWindows ? name.toUpperCase() : name)
    )
  );
  const picked: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.startsWith("()")) continue;
    if (allowed.has(isWindows ? name.toUpperCase() : name)) {
      picked[name] = value;
    }
  }
  return picked;
}

/**
 * `env` over the host base `base`. On Windows names match without case (the env block is
 * case-insensitive), so a base name that matches an `env` key is dropped: otherwise "Path" from
 * the host stays next to the caller's "PATH", and the child gets either one (#6821).
 */
export function mergeChildEnv(
  base: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  if (platform !== "win32") return { ...base, ...env };
  const overridden = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  const kept = Object.entries(base).filter(([name]) => !overridden.has(name.toUpperCase()));
  return { ...Object.fromEntries(kept), ...env };
}

/**
 * The host environment a child starts from, per ExecOptions.hostEnv (#6509). Never the `xum tool`
 * bridge of a bash call that started this Xum: a nested Xum's agents must not act on the outer
 * workspace (its own bash calls get their own bridge through the caller's env).
 */
export function hostChildEnv(mode: "inherit" | "minimal" | undefined): NodeJS.ProcessEnv {
  if (mode === "minimal") return pickMinimalChildEnv(process.env);
  const env = { ...process.env };
  stripKeys(env, WORKSPACE_CONTEXT);
  delete env.XUM_TOOL_URL;
  delete env.XUM_TOOL_TOKEN;
  return env;
}

const DEFAULT_EXEC_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The env of a local command whose caller passes `callerEnv` (the host env per `hostEnv` under
 * it, sanitized, without the `unsetHostEnv` names), and the PATH the command starts with. The
 * file tools take the same PATH for their sandbox policy as bash does.
 */
export function localExecEnv(
  callerEnv: NodeJS.ProcessEnv,
  hostEnv?: "inherit" | "minimal",
  unsetHostEnv: readonly string[] = []
): { env: NodeJS.ProcessEnv; path: string } {
  const env = sanitizeXumChildEnv(mergeChildEnv(hostChildEnv(hostEnv), callerEnv), {
    ...process.env,
    ...callerEnv,
  });
  for (const key of unsetHostEnv) delete env[key];
  if (callerEnv.XUM_WORKSPACE_ROOT !== undefined) stripKeys(env, SERVER_OVERRIDES);
  const callerSetPath = callerEnv.PATH !== undefined && callerEnv.PATH.length > 0;
  const execPath = (callerSetPath ? env.PATH : (env.PATH ?? env.Path)) ?? DEFAULT_EXEC_PATH;
  return { env, path: execPath };
}
