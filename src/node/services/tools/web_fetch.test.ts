import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import type { ExecResult } from "@/node/utils/runtime/helpers";
import * as runtimeHelpers from "@/node/utils/runtime/helpers";
import { createWebFetchTool, parseHtmlDocument, stripHeavyTags } from "./web_fetch";
import type { WebFetchToolResult } from "@/common/types/tools";
import { TestTempDir, createTestToolConfig, expectPairSafeCut } from "./testHelpers";
import type { ToolExecutionOptions } from "ai";
import { WEB_FETCH_MAX_OUTPUT_BYTES, WEB_FETCH_TIMEOUT_SECS } from "@/common/constants/toolLimits";

const toolCallOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "test-call-id",
  messages: [],
  context: undefined,
};

function createTestWebFetchTool(clock?: HostClock) {
  const tempDir = new TestTempDir("test-web-fetch");
  const config = createTestToolConfig(tempDir.path);
  config.clock = clock;
  const tool = createWebFetchTool(config);

  return {
    tool,
    tempDir,
    [Symbol.dispose]() {
      tempDir[Symbol.dispose]();
    },
  };
}

function createExecResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    duration: 1,
    ...overrides,
  };
}

function isCurlCommand(command: string): boolean {
  return command.startsWith("curl ") && !isCurlVersionProbe(command);
}

function isCurlVersionProbe(command: string): boolean {
  return command === "curl -q --version";
}

type ExecBufferedArgs = Parameters<typeof runtimeHelpers.execBuffered>;

/**
 * Spy on execBuffered for one test. The once-per-runtime curl version probe is answered
 * with `probeStdout` (default: curl 8.5, which skips the post-request route check, so
 * canned curl output needs no route line) and is NOT recorded: the returned mock sees
 * only resolver and fetch commands.
 */
function mockRuntimeExec(
  handler: (...args: ExecBufferedArgs) => Promise<ExecResult>,
  probeStdout = "curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0\n"
) {
  const calls = mock(handler);
  spyOn(runtimeHelpers, "execBuffered").mockImplementation((...args: ExecBufferedArgs) =>
    isCurlVersionProbe(args[1])
      ? Promise.resolve(createExecResult({ stdout: probeStdout }))
      : calls(...args)
  );
  return calls;
}

function isRuntimeResolveCommand(command: string): boolean {
  return command.startsWith("if command -v python3 >/dev/null 2>&1; then");
}

function getCurlMaxTime(command: string): number {
  const match = /--max-time\s+([0-9.]+)/.exec(command);
  if (!match) {
    throw new Error(`Missing --max-time in curl command: ${command}`);
  }

  return Number.parseFloat(match[1]);
}

const TRUNCATED_NOTE = "\n\n[Content truncated]";
/** Emoji pairs past the output cap. A one-unit prefix puts the cut inside a pair. */
const EMOJI_RUN = "\u{1F600}".repeat(WEB_FETCH_MAX_OUTPUT_BYTES / 2 + 1000);
/** Both parities of a run's start, so one of them puts the cut inside a pair. */
const EMOJI_PREFIXES = ["", "a"];

function emojiArticleHtml(prefix: string): string {
  return `<!DOCTYPE html><html><head><title>Emoji</title></head><body><article><p>${prefix}${EMOJI_RUN}</p></article></body></html>`;
}

afterEach(() => {
  // Restore all spies so they never leak across test files: a global spy leaks
  // process-wide and breaks downstream suites in the same `bun test` run. Do not
  // remove this without restoring each global spy individually.
  mock.restore();
});

describe("web_fetch tool", () => {
  // These cases used to hit live sites behind TEST_INTEGRATION, which nothing in CI sets.
  // Canned curl output keeps each response-handling branch deterministic; HTML-to-markdown
  // extraction and resolver failures are covered by the fixture tests below.
  it("returns plain text responses verbatim without HTML processing", async () => {
    using testEnv = createTestWebFetchTool();
    const url = "https://93.184.216.34/cdn-cgi/trace";
    const body = "fl=123f45\nh=example.com\n<b>not html</b>\n";
    mockRuntimeExec(() =>
      Promise.resolve(
        createExecResult({
          stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + body,
        })
      )
    );

    const result = (await testEnv.tool.execute!({ url }, toolCallOptions)) as WebFetchToolResult;

    expect(result).toEqual({ success: true, title: url, content: body, url, length: body.length });
  });

  it("cuts a long plain text response without splitting a surrogate pair", async () => {
    using testEnv = createTestWebFetchTool();
    const body = "a" + EMOJI_RUN;
    mockRuntimeExec(() =>
      Promise.resolve(
        createExecResult({
          stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + body,
        })
      )
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/emoji.txt" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(true);
    if (result.success) expectPairSafeCut(result.content, body, TRUNCATED_NOTE);
  });

  it("cuts a long HTML article without splitting a surrogate pair", async () => {
    using testEnv = createTestWebFetchTool();
    for (const prefix of EMOJI_PREFIXES) {
      mockRuntimeExec(() =>
        Promise.resolve(
          createExecResult({
            stdout:
              "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
              emojiArticleHtml(prefix),
          })
        )
      );

      const result = (await testEnv.tool.execute!(
        { url: "https://93.184.216.34/emoji" },
        toolCallOptions
      )) as WebFetchToolResult;

      expect(result.success).toBe(true);
      if (result.success) expectPairSafeCut(result.content, prefix + EMOJI_RUN, TRUNCATED_NOTE);
      mock.restore();
    }
  });

  it("cuts a long HTTP error page without splitting a surrogate pair", async () => {
    using testEnv = createTestWebFetchTool();
    for (const prefix of EMOJI_PREFIXES) {
      mockRuntimeExec(() =>
        Promise.resolve(
          createExecResult({
            exitCode: 22,
            stdout:
              "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/html\r\n\r\n" +
              emojiArticleHtml(prefix),
          })
        )
      );

      const result = (await testEnv.tool.execute!(
        { url: "https://93.184.216.34/emoji-error" },
        toolCallOptions
      )) as WebFetchToolResult;

      expect(result).toMatchObject({ success: false, error: "HTTP 500" });
      if (!result.success) expectPairSafeCut(result.content, prefix + EMOJI_RUN, TRUNCATED_NOTE);
      mock.restore();
    }
  });

  it.each([
    { exitCode: 6, error: "Failed to fetch URL: Could not resolve host" },
    { exitCode: 7, error: "Failed to fetch URL: Failed to connect" },
  ])("maps curl exit $exitCode to a readable error", async ({ exitCode, error }) => {
    using testEnv = createTestWebFetchTool();
    mockRuntimeExec(() =>
      Promise.resolve(createExecResult({ exitCode, stderr: "curl: transport failure" }))
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/page" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result).toEqual({ success: false, error });
  });

  it.each(["file:///tmp/secret.txt", "data:text/plain,hello", "javascript:alert(1)"])(
    "rejects non-http(s) URLs: %s",
    async (url: string) => {
      using testEnv = createTestWebFetchTool();

      const execSpy = spyOn(runtimeHelpers, "execBuffered");
      const result = (await testEnv.tool.execute!({ url }, toolCallOptions)) as WebFetchToolResult;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("Blocked URL");
        expect(result.error).toContain("http:// and https://");
      }
      expect(execSpy).not.toHaveBeenCalled();
    }
  );

  it.each([
    "http://localhost/page",
    "http://127.0.0.1/page",
    "http://0.0.0.0/page",
    "http://[::1]/page",
    "http://10.0.0.1/page",
    "http://172.16.0.1/page",
    "http://192.168.1.10/page",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://[::ffff:127.0.0.1]/page",
    "http://[::ffff:192.168.1.1]/page",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "http://[::127.0.0.1]/page",
    "http://[::192.168.1.1]/page",
    "http://[::169.254.169.254]/latest/meta-data",
  ])("rejects blocked internal targets: %s", async (url: string) => {
    using testEnv = createTestWebFetchTool();

    const execSpy = spyOn(runtimeHelpers, "execBuffered");
    const result = (await testEnv.tool.execute!({ url }, toolCallOptions)) as WebFetchToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Blocked URL");
      expect(result.error).toContain("internal network targets");
    }
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("rejects hostnames whose fallback runtime resolution returns private addresses", async () => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec(() =>
      Promise.resolve(createExecResult({ stdout: "10.0.0.5\n" }))
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://public.example/article" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Blocked URL");
      expect(result.error).toContain("internal network targets");
    }
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(isRuntimeResolveCommand(execSpy.mock.calls[0]?.[1] ?? "")).toBe(true);
    expect(execSpy.mock.calls[0]?.[1]).toContain("command -v getent");
    expect(execSpy.mock.calls[0]?.[1]).toContain("command -v nslookup");
    expect(execSpy.mock.calls.some(([, command]) => isCurlCommand(command))).toBe(false);
  });

  it.each([
    {
      name: "resolver failure",
      execResult: createExecResult({ exitCode: 1, stderr: "lookup failed" }),
    },
    {
      name: "empty resolver output",
      execResult: createExecResult({ stdout: "   " }),
    },
    {
      name: "unparseable resolver output",
      execResult: createExecResult({ stdout: "not-json" }),
    },
  ])("fails closed on $name", async ({ execResult }) => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec(() => Promise.resolve(execResult));

    const result = (await testEnv.tool.execute!(
      { url: "https://public.example/article" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe("Failed to fetch URL: Could not resolve host");
    }
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(isRuntimeResolveCommand(execSpy.mock.calls[0]?.[1] ?? "")).toBe(true);
    expect(execSpy.mock.calls.some(([, command]) => isCurlCommand(command))).toBe(false);
  });

  it("validates public hostnames through fallback runtime resolvers before fetching", async () => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec((_runtime, command) => {
      if (isRuntimeResolveCommand(command)) {
        expect(command).toContain("public.example");
        expect(command).toContain("command -v getent");
        expect(command).toContain("command -v nslookup");
        return Promise.resolve(createExecResult({ stdout: "93.184.216.34\n" }));
      }

      expect(isCurlCommand(command)).toBe(true);
      expect(command).toContain("https://public.example/article");
      return Promise.resolve(
        createExecResult({
          stdout:
            "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n\r\n" +
            "<!DOCTYPE html><html><head><title>Runtime Resolved</title></head><body><article><h1>Resolved</h1><p>Fetched after runtime validation.</p></article></body></html>",
        })
      );
    });

    const result = (await testEnv.tool.execute!(
      { url: "https://public.example/article" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.title).toBe("Runtime Resolved");
      expect(result.content).toContain("Fetched after runtime validation.");
    }
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(isRuntimeResolveCommand(execSpy.mock.calls[0]?.[1] ?? "")).toBe(true);
    expect(isCurlCommand(execSpy.mock.calls[1]?.[1] ?? "")).toBe(true);
  });

  it.each([
    { network: "allowlist" as const, resolvesAndPins: false },
    { network: "loopback" as const, resolvesAndPins: false },
    { network: "open" as const, resolvesAndPins: true },
  ])(
    "in the agent sandbox with the $network network, resolves and pins: $resolvesAndPins",
    async ({ network, resolvesAndPins }) => {
      using tempDir = new TestTempDir("test-web-fetch");
      const config = createTestToolConfig(tempDir.path);
      config.runtime.agentSandboxPolicy = () => ({
        writeRoots: [],
        gitCommonDirs: [],
        denyWrite: [],
        denyRead: [],
        allowRead: [],
        network,
        allowedHosts: [],
        allowLocalBinding: true,
      });
      const tool = createWebFetchTool(config);
      const execSpy = mockRuntimeExec((_runtime, command) =>
        Promise.resolve(
          isRuntimeResolveCommand(command)
            ? createExecResult({ stdout: "93.184.216.34\n" })
            : createExecResult({
                stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nproxied",
              })
        )
      );

      const result = (await tool.execute!(
        { url: "https://public.example/article" },
        toolCallOptions
      )) as WebFetchToolResult;

      expect(result.success).toBe(true);
      const commands = execSpy.mock.calls.map(([, command]) => command);
      expect(commands.some(isRuntimeResolveCommand)).toBe(resolvesAndPins);
      const curl = commands.find(isCurlCommand) ?? "";
      expect(curl.includes("--connect-to")).toBe(resolvesAndPins);
    }
  );

  it("revalidates redirect hostnames through the runtime before following them", async () => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec((_runtime, command) => {
      if (isRuntimeResolveCommand(command) && command.includes("public.example")) {
        return Promise.resolve(createExecResult({ stdout: '["93.184.216.34"]' }));
      }
      if (isCurlCommand(command)) {
        return Promise.resolve(
          createExecResult({
            stdout:
              "HTTP/1.1 302 Found\r\n" +
              "Location: https://redirect.example/private\r\n" +
              "Content-Type: text/plain\r\n\r\n",
          })
        );
      }
      if (isRuntimeResolveCommand(command) && command.includes("redirect.example")) {
        return Promise.resolve(createExecResult({ stdout: '["10.0.0.5"]' }));
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    const result = (await testEnv.tool.execute!(
      { url: "https://public.example/start" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Blocked URL");
      expect(result.error).toContain("internal network targets");
    }
    expect(execSpy).toHaveBeenCalledTimes(3);
    expect(isRuntimeResolveCommand(execSpy.mock.calls[0]?.[1] ?? "")).toBe(true);
    expect(isCurlCommand(execSpy.mock.calls[1]?.[1] ?? "")).toBe(true);
    expect(isRuntimeResolveCommand(execSpy.mock.calls[2]?.[1] ?? "")).toBe(true);
  });

  it("does not use runtime hostname resolution for public IP literals", async () => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec((_runtime, command) => {
      expect(isCurlCommand(command)).toBe(true);
      expect(command).toContain("https://93.184.216.34/article");
      return Promise.resolve(
        createExecResult({
          stdout:
            "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n\r\n" +
            "<!DOCTYPE html><html><head><title>IP Literal</title></head><body><article><h1>Literal</h1><p>No runtime DNS lookup.</p></article></body></html>",
        })
      );
    });

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/article" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.title).toBe("IP Literal");
      expect(result.content).toContain("No runtime DNS lookup.");
    }
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(isCurlCommand(execSpy.mock.calls[0]?.[1] ?? "")).toBe(true);
  });

  it("extracts readable article content while removing heavy and non-article chrome", async () => {
    using testEnv = createTestWebFetchTool();
    const articleHtml = `<!DOCTYPE html>
      <html>
        <head>
          <title>Happy DOM Article</title>
          <style>.secret-style { color: red; }</style>
          <script>window.secretScript = "hidden";</script>
        </head>
        <body>
          <nav>Navigation chrome that should be removed</nav>
          <main>
            <article>
              <h1>Reliable streaming</h1>
              <p>Docker users can read <strong>complete responses</strong> again.</p>
              <p><a href="/details">Read the implementation details</a>.</p>
            </article>
          </main>
          <footer>Footer chrome that should be removed</footer>
        </body>
      </html>`;
    const execSpy = mockRuntimeExec(() =>
      Promise.resolve(
        createExecResult({
          stdout:
            "HTTP/1.1 200 OK\r\n" + "Content-Type: text/html; charset=utf-8\r\n\r\n" + articleHtml,
        })
      )
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/article" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.title).toBe("Happy DOM Article");
      expect(result.content).toContain("# Reliable streaming");
      expect(result.content).toContain("**complete responses**");
      expect(result.content).toContain("https://93.184.216.34/details");
      expect(result.content).not.toContain("Navigation chrome");
      expect(result.content).not.toContain("Footer chrome");
      expect(result.content).not.toContain("secret-style");
      expect(result.content).not.toContain("secretScript");
    }
  });

  it("keeps content that follows tag-like text inside a quoted attribute", async () => {
    using testEnv = createTestWebFetchTool();
    const articleHtml = `<!DOCTYPE html><html><head><title>Quoted Markup</title></head><body>
      <article>
        <h1>Quoted markup</h1>
        <p><img alt="literal <link rel=preload">First paragraph.</p>
        <p>Second paragraph after the image.</p>
      </article></body></html>`;
    mockRuntimeExec(() =>
      Promise.resolve(
        createExecResult({
          stdout:
            "HTTP/1.1 200 OK\r\n" + "Content-Type: text/html; charset=utf-8\r\n\r\n" + articleHtml,
        })
      )
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/quoted" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.content).toContain("First paragraph.");
      expect(result.content).toContain("Second paragraph after the image.");
    }
  });

  it("follows validated public redirects and returns the final content", async () => {
    using testEnv = createTestWebFetchTool();

    const execSpy = mockRuntimeExec(
      mock<(...args: ExecBufferedArgs) => Promise<ExecResult>>()
        .mockResolvedValueOnce({
          stdout:
            "HTTP/1.1 302 Found\r\n" +
            "Location: https://93.184.216.35/final\r\n" +
            "Content-Type: text/plain\r\n\r\n",
          stderr: "",
          exitCode: 0,
          duration: 1,
        })
        .mockResolvedValueOnce({
          stdout:
            "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n\r\n" +
            "<!DOCTYPE html><html><head><title>Redirected Page</title></head><body><article><h1>Redirected</h1><p>Public content.</p></article></body></html>",
          stderr: "",
          exitCode: 0,
          duration: 1,
        })
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/start" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.title).toBe("Redirected Page");
      expect(result.content).toContain("Public content.");
    }
  });

  it("shares one overall timeout budget across redirect validation and fetch hops", async () => {
    let now = 1_000;
    // The tool reads the config's clock, so the test moves time without patching Date.now.
    using testEnv = createTestWebFetchTool({ ...nodeClock, nowMs: () => now });

    const execSpy = mockRuntimeExec((_runtime, command, options) => {
      if (isRuntimeResolveCommand(command) && command.includes("public.example")) {
        expect(options.timeout).toBeCloseTo(6, 5);
        now = 3_000;
        return Promise.resolve(createExecResult({ stdout: '["93.184.216.34"]' }));
      }
      if (isCurlCommand(command) && command.includes("https://public.example/start")) {
        expect(getCurlMaxTime(command)).toBeCloseTo(WEB_FETCH_TIMEOUT_SECS - 2, 5);
        expect(options.timeout).toBeCloseTo(WEB_FETCH_TIMEOUT_SECS - 1, 5);
        now = 12_000;
        return Promise.resolve(
          createExecResult({
            stdout:
              "HTTP/1.1 302 Found\r\n" +
              "Location: https://redirect.example/final\r\n" +
              "Content-Type: text/plain\r\n\r\n",
          })
        );
      }
      if (isRuntimeResolveCommand(command) && command.includes("redirect.example")) {
        expect(options.timeout).toBeCloseTo(5, 5);
        now = 13_500;
        return Promise.resolve(createExecResult({ stdout: '["93.184.216.35"]' }));
      }
      if (isCurlCommand(command) && command.includes("https://redirect.example/final")) {
        expect(getCurlMaxTime(command)).toBeCloseTo(2.5, 5);
        expect(options.timeout).toBeCloseTo(3.5, 5);
        return Promise.resolve(
          createExecResult({
            stdout:
              "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/html; charset=utf-8\r\n\r\n" +
              "<!DOCTYPE html><html><head><title>Shared Deadline</title></head><body><article><h1>Done</h1><p>Final content.</p></article></body></html>",
          })
        );
      }

      throw new Error(`Unexpected command: ${command}`);
    });

    const result = (await testEnv.tool.execute!(
      { url: "https://public.example/start" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(execSpy).toHaveBeenCalledTimes(4);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.title).toBe("Shared Deadline");
      expect(result.content).toContain("Final content.");
    }
  });

  it("reports the HTTP status for non-2xx responses", async () => {
    using testEnv = createTestWebFetchTool();
    // curl --fail-with-body exits 22 on HTTP errors but still prints the response.
    mockRuntimeExec(() =>
      Promise.resolve(
        createExecResult({
          exitCode: 22,
          stdout:
            "HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\n\r\n<html><body></body></html>",
        })
      )
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/missing" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result).toEqual({ success: false, error: "HTTP 404" });
  });

  it.each([
    {
      name: "cf-mitigated header",
      headers: "HTTP/2 403\r\ncf-mitigated: challenge\r\nContent-Type: text/html\r\n\r\n",
      body: "<html><body>Blocked</body></html>",
    },
    {
      name: "interstitial body",
      headers: "HTTP/2 403\r\nContent-Type: text/html\r\n\r\n",
      body: "<html><title>Just a moment...</title><body>Enable JavaScript and cookies to continue</body></html>",
    },
  ])("detects Cloudflare challenge pages from the $name", async ({ headers, body }) => {
    using testEnv = createTestWebFetchTool();
    mockRuntimeExec(() =>
      Promise.resolve(createExecResult({ exitCode: 22, stdout: headers + body }))
    );

    const result = (await testEnv.tool.execute!(
      { url: "https://93.184.216.34/" },
      toolCallOptions
    )) as WebFetchToolResult;

    expect(result).toEqual({
      success: false,
      error: "HTTP 403: Cloudflare security challenge (page requires JavaScript)",
    });
  });
});

describe("stripHeavyTags", () => {
  // The regexes that stripHeavyTags replaced: they define the expected matches.
  const referenceStrip = (html: string) =>
    html
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");

  it("removes the same blocks as the reference regexes", () => {
    const inputs = [
      "<p>keep</p>",
      "<style>a{}</style><p>keep</p><SCRIPT type=x>b()</script >",
      "<style>one</style>mid<style media=print>two</style>end",
      "<script>if (a < b) {}</script><stylesheet>keep</stylesheet>",
      "<style>no closer<p>keep</p>",
      "<style no opener end",
      "<script>a</script><script>unclosed<style>x</style>tail",
      "<style><script>x</style></script>after",
      "</style><style>a</style   ><style>b</STYLE>",
      "a</style>b<style c",
    ];
    for (const input of inputs) {
      expect(stripHeavyTags(input)).toBe(referenceStrip(input));
    }
  });

  it("strips 200 KB of unclosed openers in linear time", () => {
    // The reference regexes took 1 to 4 seconds on each of these inputs.
    const size = 200 * 1024;
    const started = performance.now();
    for (const opener of ["<style ", "<style>", "<script ", "<script>"]) {
      const html = opener.repeat(Math.ceil(size / opener.length));
      expect(stripHeavyTags(html)).toBe(html);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("parseHtmlDocument", () => {
  it("does not run inline scripts or event handler attributes", () => {
    // happy-dom's WebSocket connects outside the fetch interceptor, and only
    // script can open one, so parsing must never evaluate script.
    const document = parseHtmlDocument(
      '<body onload="document.title = \'handler ran\'"><p id="target">original</p>' +
        "<script>document.getElementById('target').textContent = 'script ran';</script></body>",
      "http://127.0.0.1/page"
    );
    expect(document.getElementById("target")?.textContent).toBe("original");
    expect(document.title).not.toBe("handler ran");
  });
});
