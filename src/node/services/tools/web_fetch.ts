import { tool } from "ai";
import { clockOf, type HostClock } from "@/node/utils/hostClock";
import { Window } from "happy-dom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import type { WebFetchToolResult } from "@/common/types/tools";
import { shellQuote } from "@/common/utils/shell";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { pageToolText } from "@/common/utils/tools/pageToolText";
import {
  WEB_FETCH_TIMEOUT_SECS,
  WEB_FETCH_MAX_OUTPUT_BYTES,
  WEB_FETCH_MAX_HTML_BYTES,
  WEB_FETCH_MAX_ADDRESS_ATTEMPTS,
} from "@/common/constants/toolLimits";
import { EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";
import * as runtimeHelpers from "@/node/utils/runtime/helpers";
import { getErrorMessage } from "@/common/utils/errors";
import { assert } from "@/common/utils/assert";
import type { Runtime } from "@/node/runtime/Runtime";
import { log } from "@/node/services/log";
import { isIP } from "@/node/utils/ipAddress";
import {
  isBlockedHostname,
  isBlockedIpAddress,
  normalizeHostname,
} from "@/node/utils/network/blockedTargets";

const USER_AGENT = "Xum/1.0 (https://github.com/coder/mux; web-fetch tool)";
const WEB_FETCH_MAX_REDIRECTS = 10;
const WEB_FETCH_RESOLVE_TIMEOUT_SECS = 5;
const WEB_FETCH_RUNTIME_TIMEOUT_GRACE_SECS = 1;
const WEB_FETCH_ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const WEB_FETCH_BLOCKED_TARGET_ERROR =
  "Blocked URL: web_fetch cannot access loopback, private, link-local, or internal network targets";
const WEB_FETCH_RESOLVE_ERROR = "Failed to fetch URL: Could not resolve host";
const WEB_FETCH_TIMEOUT_ERROR = "Failed to fetch URL: Operation timed out";
const WEB_FETCH_CURL_PROBE_ERROR = "Failed to fetch URL: could not determine the curl version";
const CURL_ROUTE_MARKER = "XUM_CURL_ROUTE=";

class WebFetchValidationError extends Error {}

// parseHtmlDocument answers every request that happy-dom tries to send with this
// status instead of sending it.
const WEB_FETCH_REFUSED_STATUS = 403;
const WEB_FETCH_REFUSED_STATUS_TEXT = "Forbidden";

/**
 * Remove every `<tagName ...>...</tagName>` block, with the same matches as
 * /<tagName\b[^>]*>[\s\S]*?<\/tagName\s*>/gi. That regex restarts its scan at
 * every opener that has no ">" or no closer after it, so it takes quadratic
 * time on untrusted HTML full of unclosed openers. This scan runs in linear
 * time: each search starts where the last match ended, and the first failed
 * search ends the scan, because a later start cannot succeed where an earlier
 * one failed.
 */
function stripElementBlocks(html: string, tagName: string): string {
  assert(/^[a-z]+$/.test(tagName), `stripElementBlocks: unsupported tag name ${tagName}`);
  const opener = new RegExp(`<${tagName}\\b`, "gi");
  const closer = new RegExp(`<\\/${tagName}\\s*>`, "gi");
  const kept: string[] = [];
  let keptFrom = 0;
  for (let open = opener.exec(html); open !== null; open = opener.exec(html)) {
    const openerEnd = html.indexOf(">", opener.lastIndex);
    if (openerEnd === -1) break;
    // mutation-equivalent: a closer starts with "</", and html[openerEnd] is ">",
    // so a search from openerEnd - 1 or openerEnd finds the same closer.
    closer.lastIndex = openerEnd + 1;
    if (closer.exec(html) === null) break;
    kept.push(html.slice(keptFrom, open.index));
    keptFrom = closer.lastIndex;
    opener.lastIndex = keptFrom;
  }
  kept.push(html.slice(keptFrom));
  return kept.join("");
}

/**
 * Strip <style> and <script> blocks before happy-dom parsing. Large minified
 * blocks add substantial parsing work, while Readability only needs DOM
 * structure and visible text.
 */
// Exported for web_fetch.test.ts, which checks the matches and the linear time.
export function stripHeavyTags(html: string): string {
  return stripElementBlocks(stripElementBlocks(html, "style"), "script");
}

// Exported for web_fetch.bundle.test.ts: the no-subresource-fetch guarantee
// only reproduces under the node runtime, so it is verified in a node child
// process rather than in the bun test runner.
export function parseHtmlDocument(html: string, url: string): Document {
  // SECURITY: the HTML is untrusted. Parsing must never trigger network
  // fetches from the Mux backend (subresources like iframes or external
  // stylesheets would bypass the SSRF checks in assertWebFetchTargetAllowed).
  // The settings below turn off the loaders we know about, and the fetch
  // interceptor refuses every HTTP request: happy-dom sends all of them
  // (fetch, XMLHttpRequest, sendBeacon, <link> elements, stylesheets,
  // scripts, frames) through Fetch/SyncFetch, which call the interceptor
  // before they open a connection, so a refused request never reaches the
  // network and never follows a redirect. WebSocket is the one happy-dom
  // network path that skips the interceptor, and only script can open one:
  // keep JavaScript evaluation off (happy-dom's default, also set here).
  const window = new Window({
    url,
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      navigation: {
        disableMainFrameNavigation: true,
        disableChildFrameNavigation: true,
        disableChildPageNavigation: true,
      },
      fetch: {
        interceptor: {
          beforeAsyncRequest: ({ window: requestWindow }) =>
            Promise.resolve(
              new requestWindow.Response(null, {
                status: WEB_FETCH_REFUSED_STATUS,
                statusText: WEB_FETCH_REFUSED_STATUS_TEXT,
              })
            ),
          beforeSyncRequest: ({ window: requestWindow, request }) => ({
            status: WEB_FETCH_REFUSED_STATUS,
            statusText: WEB_FETCH_REFUSED_STATUS_TEXT,
            ok: false,
            url: request.url,
            redirected: false,
            headers: new requestWindow.Headers(),
            body: null,
          }),
        },
      },
    },
  });
  // Do not strip preload links from the raw HTML before this write: a regex
  // cannot tell a tag from text inside a quoted attribute, so it would cut
  // into the containing tag and drop the page content after it. The
  // interceptor above already refuses their requests.
  window.document.write(html);
  // happy-dom's Document is structurally DOM-compatible but uses its own type declarations.
  const document: unknown = window.document;
  return document as Document;
}

function assertSupportedWebFetchProtocol(url: URL): void {
  if (!WEB_FETCH_ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new WebFetchValidationError(
      "Blocked URL: web_fetch only supports http:// and https:// destinations"
    );
  }
}

function getRemainingWebFetchTimeoutSecs(
  clock: HostClock,
  deadlineMs: number,
  maxTimeoutSecs?: number
): number {
  const remainingMs = deadlineMs - clock.nowMs();
  if (remainingMs <= 0) {
    throw new WebFetchValidationError(WEB_FETCH_TIMEOUT_ERROR);
  }

  const remainingSecs = remainingMs / 1000;
  return maxTimeoutSecs != null ? Math.min(remainingSecs, maxTimeoutSecs) : remainingSecs;
}

function formatCurlTimeoutSecs(timeoutSecs: number): string {
  return timeoutSecs.toFixed(3);
}

function buildResolveHostnameCommand(hostname: string): string {
  const resolverScript = [
    "import json",
    "import socket",
    "import sys",
    "addresses = []",
    "seen = set()",
    "for entry in socket.getaddrinfo(sys.argv[1], None, proto=socket.IPPROTO_TCP):",
    "    address = entry[4][0]",
    "    if address not in seen:",
    "        seen.add(address)",
    "        addresses.append(address)",
    "print(json.dumps(addresses))",
  ].join("\n");
  const runResolver = (pythonExecutable: string) =>
    `${pythonExecutable} -c ${shellQuote(resolverScript)} ${shellQuote(hostname)}`;

  // Minimal SSH/Docker runtimes often omit Python, so keep fail-closed DNS
  // validation by falling back to common libc / BusyBox resolver utilities.
  return `
if command -v python3 >/dev/null 2>&1; then
  ${runResolver("python3")}
elif command -v python >/dev/null 2>&1; then
  ${runResolver("python")}
else
  hostname=${shellQuote(hostname)}
  dedupe_addresses() { awk 'NF && !seen[$0]++'; }
  resolve_with_getent() {
    command -v getent >/dev/null 2>&1 || return 1
    addresses="$({ getent ahosts "$hostname" 2>/dev/null || getent hosts "$hostname" 2>/dev/null; } | awk '{print $1}' | dedupe_addresses)"
    [ -n "$addresses" ] || return 1
    printf '%s\n' "$addresses"
  }
  resolve_with_nslookup() {
    command -v nslookup >/dev/null 2>&1 || return 1
    addresses="$(nslookup "$hostname" 2>/dev/null | awk 'BEGIN { in_answer = 0 } /^Name:/ { in_answer = 1; next } in_answer && /^Address([[:space:]]+[0-9]+)?:/ { line = $0; sub(/^[^:]*:[[:space:]]*/, "", line); count = split(line, fields, /[[:space:]]+/); for (i = 1; i <= count; i += 1) { if (fields[i] ~ /^([0-9]{1,3}\\.){3}[0-9]{1,3}$/ || fields[i] ~ /:/) { print fields[i]; break } } }' | dedupe_addresses)"
    [ -n "$addresses" ] || return 1
    printf '%s\n' "$addresses"
  }
  resolve_with_host() {
    command -v host >/dev/null 2>&1 || return 1
    addresses="$(host "$hostname" 2>/dev/null | awk '/ has address / { print $NF } / has IPv6 address / { print $NF }' | dedupe_addresses)"
    [ -n "$addresses" ] || return 1
    printf '%s\n' "$addresses"
  }
  if resolve_with_getent; then
    :
  elif resolve_with_nslookup; then
    :
  elif resolve_with_host; then
    :
  else
    exit 1
  fi
fi`.trim();
}

function parseResolvedAddresses(output: string): string[] {
  const trimmedOutput = output.trim();
  if (!trimmedOutput) {
    throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
  }

  let rawAddresses: unknown[];
  try {
    const parsedOutput: unknown = JSON.parse(trimmedOutput);
    if (!Array.isArray(parsedOutput)) {
      throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
    }
    rawAddresses = parsedOutput;
  } catch (error) {
    if (error instanceof WebFetchValidationError) {
      throw error;
    }

    // Shell fallbacks in minimal runtimes emit newline-delimited addresses so
    // runtime DNS validation still works even when no JSON-capable interpreter exists.
    rawAddresses = trimmedOutput.split(/\r?\n/);
  }

  if (rawAddresses.length === 0) {
    throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
  }

  const resolvedAddresses = rawAddresses.map((value) => {
    if (typeof value !== "string") {
      throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
    }

    const normalizedAddress = normalizeHostname(value);
    if (isIP(normalizedAddress) === 0) {
      throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
    }

    return normalizedAddress;
  });

  return [...new Set(resolvedAddresses)];
}

async function resolveHostnameInRuntime(
  config: ToolConfiguration,
  hostname: string,
  deadlineMs: number,
  abortSignal?: AbortSignal
): Promise<string[]> {
  const resolveTimeoutSecs = getRemainingWebFetchTimeoutSecs(
    clockOf(config),
    deadlineMs,
    WEB_FETCH_RESOLVE_TIMEOUT_SECS
  );

  // Resolve hostnames inside the target runtime so DNS checks match the curl path,
  // including redirected hosts that may resolve differently from local Xum.
  const result = await runtimeHelpers.execBuffered(
    config.runtime,
    buildResolveHostnameCommand(hostname),
    {
      cwd: config.cwd,
      abortSignal,
      // Keep DNS validation inside the overall fetch deadline instead of granting
      // every redirect hop its own fresh resolve timeout budget.
      timeout: resolveTimeoutSecs + WEB_FETCH_RUNTIME_TIMEOUT_GRACE_SECS,
    }
  );

  if (result.exitCode !== 0) {
    throw new WebFetchValidationError(WEB_FETCH_RESOLVE_ERROR);
  }

  return parseResolvedAddresses(result.stdout);
}

// One probe per runtime instance, shared by concurrent first fetches. It resolves to
// whether curl reports %{proxy_used} (8.7+). A failed probe is not cached, so a later
// fetch probes again; this fetch refuses before any request.
const curlReportsProxyUsedByRuntime = new WeakMap<Runtime, Promise<boolean>>();

function probeCurlReportsProxyUsed(config: ToolConfiguration): Promise<boolean> {
  const cached = curlReportsProxyUsedByRuntime.get(config.runtime);
  if (cached) return cached;
  const probe = (async () => {
    // No abort signal: concurrent fetches share this probe, so one caller's abort must
    // not fail the others. The fixed timeout bounds it instead.
    const result = await runtimeHelpers.execBuffered(config.runtime, "curl -q --version", {
      cwd: config.cwd,
      timeout: WEB_FETCH_RESOLVE_TIMEOUT_SECS,
    });
    const match = /^curl (\d+)\.(\d+)\.\d+/.exec(result.stdout);
    if (result.exitCode !== 0 || !match) {
      throw new WebFetchValidationError(WEB_FETCH_CURL_PROBE_ERROR);
    }
    // No version floor: a curl without --connect-to rejects the unknown option (exit 2)
    // before it connects, so the pin cannot be skipped silently.
    const [major, minor] = [Number(match[1]), Number(match[2])];
    const reportsProxyUsed = major > 8 || (major === 8 && minor >= 7);
    if (!reportsProxyUsed) {
      log.debug("web_fetch: curl before 8.7 has no %{proxy_used}; skipping the route check");
    }
    return reportsProxyUsed;
  })();
  curlReportsProxyUsedByRuntime.set(config.runtime, probe);
  probe.catch(() => {
    if (curlReportsProxyUsedByRuntime.get(config.runtime) === probe) {
      curlReportsProxyUsedByRuntime.delete(config.runtime);
    }
  });
  return probe;
}

interface WebFetchTarget {
  url: URL;
  /**
   * The validated addresses this URL may connect to, in resolver order, or just the IP
   * literal. Each request pins one of them; never curl's own DNS (#5966).
   */
  addresses: string[];
  /** False for IP-literal URLs, which curl connects to without resolving. */
  pinned: boolean;
}

/**
 * `--connect-to <host>:<port>:<addr>:<port>` for one validated address. curl matches the
 * pin against the request's host and port exactly and silently ignores a mismatch (then
 * curl, or a proxy, resolves the hostname again), so build the key from the same URL the
 * command fetches and refuse anything that would not match. The hostname stays the URL's
 * for Host, SNI and certificate checks; only the TCP route is pinned.
 */
function buildConnectToPin(url: URL, address: string): string {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  // The hostname goes into the pin verbatim (trailing dot and punycode included): the
  // command fetches url.toString(), whose host is this same string.
  if (url.hostname.length === 0 || /[:[\]]/.test(url.hostname) || !/^\d+$/.test(port)) {
    throw new WebFetchValidationError(WEB_FETCH_BLOCKED_TARGET_ERROR);
  }
  const routedAddress = isIP(address) === 6 ? `[${address}]` : address;
  return `${url.hostname}:${port}:${routedAddress}:${port}`;
}

/**
 * Whether curl runs in the macOS agent sandbox with a restricted network. There getaddrinfo has
 * no mDNSResponder socket, so the host is neither resolved nor pinned: curl goes through the
 * proxy the sandbox sets (HTTP_PROXY and the like), which resolves it, enforces the allow list
 * and refuses private addresses. A direct connection is closed by the sandbox, and the route
 * check refuses its response. The "open" network has no proxy, so it keeps the pin.
 */
function routesThroughSandboxProxy(config: ToolConfiguration): boolean {
  try {
    const policy = config.runtime.agentSandboxPolicy?.({ cwd: config.cwd });
    return policy != null && policy.network !== "open";
  } catch {
    // No safe policy for this cwd: the curl command fails closed before it runs.
    return true;
  }
}

async function assertWebFetchTargetAllowed(
  config: ToolConfiguration,
  rawUrl: string,
  deadlineMs: number,
  abortSignal?: AbortSignal
): Promise<WebFetchTarget> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new WebFetchValidationError("Invalid URL");
  }

  assertSupportedWebFetchProtocol(parsedUrl);

  const hostname = normalizeHostname(parsedUrl.hostname);
  if (isBlockedHostname(hostname)) {
    throw new WebFetchValidationError(WEB_FETCH_BLOCKED_TARGET_ERROR);
  }

  if (isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new WebFetchValidationError(WEB_FETCH_BLOCKED_TARGET_ERROR);
    }
    return { url: parsedUrl, addresses: [hostname], pinned: false };
  }

  if (routesThroughSandboxProxy(config)) {
    return { url: parsedUrl, addresses: [hostname], pinned: false };
  }

  const resolvedAddresses = await resolveHostnameInRuntime(
    config,
    hostname,
    deadlineMs,
    abortSignal
  );
  for (const resolvedAddress of resolvedAddresses) {
    if (isBlockedIpAddress(resolvedAddress)) {
      throw new WebFetchValidationError(WEB_FETCH_BLOCKED_TARGET_ERROR);
    }
  }

  assert(resolvedAddresses.length > 0, "web_fetch: resolver returned no addresses");
  return { url: parsedUrl, addresses: resolvedAddresses, pinned: true };
}

/** Parse curl -i output into headers and body */
function parseResponse(output: string): {
  headers: string;
  lowercaseHeaders: string;
  body: string;
  statusCode: string;
} {
  // HTTP headers are always at the start of curl -i output, well within the
  // first 64 KB even after a long redirect chain. Restrict the header search
  // to a small prefix so that regex/indexOf never scan through megabytes of
  // minified CSS/JS body (which caused a CPU-pinning hang on ConsString ropes).
  const HEADER_SEARCH_LIMIT = 65_536;

  // Headers end with \r\n\r\n (or \n\n for some servers).
  // Search only the prefix to avoid scanning the entire body.
  const prefix =
    output.length > HEADER_SEARCH_LIMIT ? output.slice(0, HEADER_SEARCH_LIMIT) : output;
  const headerEndIndex = prefix.indexOf("\r\n\r\n");
  const altHeaderEndIndex = prefix.indexOf("\n\n");
  const splitIndex =
    headerEndIndex !== -1
      ? headerEndIndex + 4
      : altHeaderEndIndex !== -1
        ? altHeaderEndIndex + 2
        : 0;

  // Find the last HTTP status line within the header region.
  const headerRegion = splitIndex > 0 ? output.slice(0, splitIndex) : prefix;
  const httpMatches = [...headerRegion.matchAll(/HTTP\/[\d.]+ (\d{3})[^\r\n]*/g)];
  const lastStatusMatch = httpMatches.length > 0 ? httpMatches[httpMatches.length - 1] : null;
  const statusCode = lastStatusMatch ? lastStatusMatch[1] : "";

  const headers = splitIndex > 0 ? output.slice(0, splitIndex) : "";
  const body = splitIndex > 0 ? output.slice(splitIndex) : output;

  return { headers, lowercaseHeaders: headers.toLowerCase(), body, statusCode };
}

function parseRedirectLocation(headers: string): string | null {
  const locationMatch = /^location:\s*([^\r\n]+)/im.exec(headers);
  return locationMatch ? locationMatch[1].trim() : null;
}

function isRedirectStatusCode(statusCode: number): boolean {
  return (
    statusCode === 301 ||
    statusCode === 302 ||
    statusCode === 303 ||
    statusCode === 307 ||
    statusCode === 308
  );
}

function buildCurlCommand(
  url: string,
  timeoutSecs: number,
  connectTo: string | null,
  reportsProxyUsed: boolean
): string {
  return [
    "curl",
    "-q", // Must be first: ignore .curlrc (a `location` there would skip per-hop checks)
    "-sS", // Silent but show errors
    "-i", // Include headers in output
    "--fail-with-body", // Return exit code 22 for HTTP 4xx/5xx but still output body
    "--proto",
    shellQuote("=http,https"),
    "--proto-redir",
    shellQuote("=http,https"),
    "--max-time",
    formatCurlTimeoutSecs(timeoutSecs),
    "--max-filesize",
    String(WEB_FETCH_MAX_HTML_BYTES),
    "-A",
    shellQuote(USER_AGENT),
    "--compressed", // Accept gzip/deflate
    "-H",
    shellQuote(
      "Accept: text/markdown, text/x-markdown, text/plain, text/html, application/xhtml+xml"
    ),
    // Pin the validated address (#5966 security finding): curl must not resolve the
    // hostname again. --proxytunnel makes a configured proxy CONNECT to the pinned IP
    // instead of resolving the hostname itself.
    "--proxytunnel",
    // Keep the proxy's CONNECT reply out of the -i output, or it parses as the response.
    "--suppress-connect-headers",
    ...(connectTo != null ? ["--connect-to", shellQuote(connectTo)] : []),
    // Older curl only warns about an unknown %{proxy_used}, so ask for it only on 8.7+.
    ...(reportsProxyUsed
      ? ["-w", shellQuote(`%{stderr}${CURL_ROUTE_MARKER}%{remote_ip};%{proxy_used}\n`)]
      : []),
    shellQuote(url),
  ].join(" ");
}

/** curl's route report: the address it connected to and whether a proxy was used. */
interface CurlRoute {
  remoteIp: string;
  proxyUsed: boolean;
}

/** Remove curl's route line from stderr; `route` is null when it is missing or malformed. */
function takeCurlRouteLine(stderr: string): { route: CurlRoute | null; stderr: string } {
  const lines = stderr.split("\n");
  const index = lines.findLastIndex((line) => line.startsWith(CURL_ROUTE_MARKER));
  if (index === -1) return { route: null, stderr: stderr.trim() };
  const fields = lines[index].slice(CURL_ROUTE_MARKER.length).split(";");
  lines.splice(index, 1);
  const [remoteIp, proxyUsed] = fields;
  const wellFormed = fields.length === 2 && (proxyUsed === "0" || proxyUsed === "1");
  return {
    route: wellFormed ? { remoteIp, proxyUsed: proxyUsed === "1" } : null,
    stderr: lines.join("\n").trim(),
  };
}

/**
 * Remove curl's route line from stderr and check it. This is an invariant check, NOT the
 * SSRF defense: it runs after curl already connected, so it can only keep a wrong route's
 * response out of the result; pinning prevents the connection. It needs %{proxy_used}
 * (curl 8.7+) and checks direct connections only: through a proxy, %{remote_ip} is the
 * proxy. A missing or malformed route line with a response is treated as a wrong route,
 * and so is a direct connection that produced a response but reports no address (#5990).
 * An empty address with no response is curl failing before it connected: its own error
 * is reported instead.
 */
function checkCurlRoute(
  result: runtimeHelpers.ExecResult,
  expectedAddress: string
): { result: runtimeHelpers.ExecResult; route: CurlRoute | null } {
  const { route, stderr } = takeCurlRouteLine(result.stderr);
  const hasResponse = result.stdout.length > 0;
  const wrongRoute =
    route === null
      ? hasResponse
      : !route.proxyUsed &&
        (route.remoteIp === ""
          ? hasResponse
          : normalizeHostname(route.remoteIp) !== normalizeHostname(expectedAddress));
  if (wrongRoute) {
    throw new WebFetchValidationError(WEB_FETCH_BLOCKED_TARGET_ERROR);
  }
  return { result: { ...result, stderr }, route };
}

/**
 * #5977: whether the pinned address itself was unreachable. curl exits 7 also when a proxy
 * refuses the tunnel or is down, but then it reports proxy_used=1. Only a direct attempt
 * that got no response at all qualifies.
 */
function isPinnedAddressUnreachable(
  result: runtimeHelpers.ExecResult,
  route: CurlRoute | null
): boolean {
  return route?.proxyUsed === false && result.exitCode === 7 && result.stdout.length === 0;
}

/**
 * One request for one target. A later validated address is tried only when the pinned one
 * was unreachable (#5977): at most once each, at most WEB_FETCH_MAX_ADDRESS_ATTEMPTS in
 * total, inside the same deadline, never unpinned.
 * Without the route line (curl before 8.7) a refused CONNECT looks the same as a dead
 * address, so that curl makes one attempt only.
 */
async function fetchTargetFromValidatedAddresses(
  config: ToolConfiguration,
  target: WebFetchTarget,
  deadlineMs: number,
  reportsProxyUsed: boolean,
  abortSignal?: AbortSignal
): Promise<runtimeHelpers.ExecResult> {
  let result: runtimeHelpers.ExecResult | undefined;
  for (const address of target.addresses.slice(0, WEB_FETCH_MAX_ADDRESS_ATTEMPTS)) {
    const curlTimeoutSecs = getRemainingWebFetchTimeoutSecs(clockOf(config), deadlineMs);
    const connectTo = target.pinned ? buildConnectToPin(target.url, address) : null;
    const raw = await runtimeHelpers.execBuffered(
      config.runtime,
      buildCurlCommand(target.url.toString(), curlTimeoutSecs, connectTo, reportsProxyUsed),
      {
        cwd: config.cwd,
        abortSignal,
        // Keep redirect hops inside the original fetch deadline instead of
        // letting each curl invocation block for a fresh full timeout.
        timeout: curlTimeoutSecs + WEB_FETCH_RUNTIME_TIMEOUT_GRACE_SECS,
      }
    );
    if (!reportsProxyUsed) return raw;
    const checked = checkCurlRoute(raw, address);
    result = checked.result;
    if (!isPinnedAddressUnreachable(result, checked.route) || abortSignal?.aborted) {
      return result;
    }
    log.debug("web_fetch: pinned address unreachable, trying the next validated one");
  }
  assert(result, "web_fetch: a target always has at least one address");
  return result;
}

async function executeWebFetchRequest(
  config: ToolConfiguration,
  rawUrl: string,
  abortSignal?: AbortSignal
): Promise<{ result: runtimeHelpers.ExecResult; finalUrl: string }> {
  const deadlineMs = clockOf(config).nowMs() + WEB_FETCH_TIMEOUT_SECS * 1000;
  let target = await assertWebFetchTargetAllowed(config, rawUrl, deadlineMs, abortSignal);
  // A curl that cannot be classified refuses here, before any HTTP request.
  const reportsProxyUsed = await probeCurlReportsProxyUsed(config);

  for (let redirectCount = 0; redirectCount <= WEB_FETCH_MAX_REDIRECTS; redirectCount++) {
    const currentUrl = target.url;
    const result = await fetchTargetFromValidatedAddresses(
      config,
      target,
      deadlineMs,
      reportsProxyUsed,
      abortSignal
    );

    if (result.exitCode !== 0) {
      return { result, finalUrl: currentUrl.toString() };
    }

    const response = parseResponse(result.stdout);
    const statusCode = Number.parseInt(response.statusCode, 10);
    if (!isRedirectStatusCode(statusCode)) {
      return { result, finalUrl: currentUrl.toString() };
    }

    const redirectLocation = parseRedirectLocation(response.headers);
    if (!redirectLocation) {
      return { result, finalUrl: currentUrl.toString() };
    }

    if (redirectCount === WEB_FETCH_MAX_REDIRECTS) {
      throw new WebFetchValidationError("Failed to fetch URL: Too many redirects");
    }

    target = await assertWebFetchTargetAllowed(
      config,
      new URL(redirectLocation, currentUrl).toString(),
      deadlineMs,
      abortSignal
    );
  }

  throw new WebFetchValidationError("Failed to fetch URL: Too many redirects");
}

/** Detect if error response is a Cloudflare challenge page */
function isCloudflareChallenge(headers: string, body: string): boolean {
  return (
    headers.includes("cf-mitigated") ||
    (body.includes("Just a moment") && body.includes("Enable JavaScript"))
  );
}

/** Cut content to `maxChars` units with a note; the cut never splits a surrogate pair. */
function truncateContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  return pageToolText(content, 0, maxChars).text + "\n\n[Content truncated]";
}

/** Try to extract readable content from HTML, returns null on failure */
function tryExtractContent(
  body: string,
  url: string,
  maxBytes: number
): { title: string; content: string } | null {
  try {
    const document = parseHtmlDocument(stripHeavyTags(body), url);
    const reader = new Readability(document);
    const article = reader.parse();
    if (!article?.content) return null;

    const turndown = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
    });
    const content = truncateContent(turndown.turndown(article.content), maxBytes);
    return { title: article.title ?? "Untitled", content };
  } catch {
    return null;
  }
}

/**
 * Web fetch tool factory for AI assistant
 * Creates a tool that fetches web pages and extracts readable content as markdown
 * Uses curl via Runtime to respect workspace network context
 * @param config Required configuration including runtime
 */
export const createWebFetchTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.web_fetch.description,
    inputSchema: TOOL_DEFINITIONS.web_fetch.schema,
    execute: async ({ url }, { abortSignal }): Promise<WebFetchToolResult> => {
      try {
        const { result, finalUrl } = await executeWebFetchRequest(config, url, abortSignal);

        if (result.exitCode !== 0) {
          // curl exit codes: https://curl.se/docs/manpage.html
          const exitCodeMessages: Record<number, string> = {
            [EXIT_CODE_TIMEOUT]: "Operation timed out",
            6: "Could not resolve host",
            7: "Failed to connect",
            28: "Operation timed out",
            35: "SSL/TLS handshake failed",
            56: "Network data receive error",
            63: "Maximum file size exceeded",
          };

          // For HTTP errors (exit 22), try to parse and include the error body
          if (result.exitCode === 22 && result.stdout) {
            const { lowercaseHeaders, body, statusCode } = parseResponse(result.stdout);
            const statusText = statusCode ? `HTTP ${statusCode}` : "HTTP error";

            // Detect Cloudflare challenge pages
            if (isCloudflareChallenge(lowercaseHeaders, body)) {
              return {
                success: false,
                error: `${statusText}: Cloudflare security challenge (page requires JavaScript)`,
              };
            }

            // Try to extract readable content from error page
            const extracted = tryExtractContent(body, finalUrl, WEB_FETCH_MAX_OUTPUT_BYTES);
            if (extracted) {
              return {
                success: false,
                error: statusText,
                content: extracted.content,
              };
            }

            return {
              success: false,
              error: statusText,
            };
          }

          const reason = exitCodeMessages[result.exitCode] || result.stderr || "Unknown error";
          return {
            success: false,
            error: `Failed to fetch URL: ${reason}`,
          };
        }

        // Parse headers and body from curl -i output
        const { lowercaseHeaders, body } = parseResponse(result.stdout);

        if (!body || body.trim().length === 0) {
          return {
            success: false,
            error: "Empty response from URL",
          };
        }

        // Check content-type to determine processing strategy
        const contentTypeMatch = /content-type:\s*([^\r\n;]+)/.exec(lowercaseHeaders);
        const contentType = contentTypeMatch ? contentTypeMatch[1].trim() : "";
        const isPlainText =
          contentType.includes("text/plain") ||
          contentType.includes("text/markdown") ||
          contentType.includes("text/x-markdown");

        // For plain text/markdown, return as-is without HTML processing
        if (isPlainText) {
          const content = truncateContent(body, WEB_FETCH_MAX_OUTPUT_BYTES);
          return {
            success: true,
            title: url,
            content,
            url,
            length: content.length,
          };
        }

        // Parse HTML with happy-dom locally in Xum, not over SSH. Strip heavy
        // tags first because Readability does not need them for extraction.
        const document = parseHtmlDocument(stripHeavyTags(body), finalUrl);

        // Extract article with Readability
        const reader = new Readability(document);
        const article = reader.parse();

        if (!article) {
          return {
            success: false,
            error: "Could not extract readable content from page",
          };
        }

        // Convert to markdown
        const turndown = new TurndownService({
          headingStyle: "atx",
          codeBlockStyle: "fenced",
        });
        const content = truncateContent(
          turndown.turndown(article.content ?? ""),
          WEB_FETCH_MAX_OUTPUT_BYTES
        );

        return {
          success: true,
          title: article.title ?? "Untitled",
          content,
          url,
          byline: article.byline ?? undefined,
          length: content.length,
        };
      } catch (error) {
        if (error instanceof WebFetchValidationError) {
          return {
            success: false,
            error: error.message,
          };
        }

        const message = getErrorMessage(error);
        return {
          success: false,
          error: `web_fetch error: ${message}`,
        };
      }
    },
  });
};
