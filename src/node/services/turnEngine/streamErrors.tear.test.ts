// Tear property tests for the retry class of a failed provider request (buildStreamErrorPayload
// and what RetryManager does with its type), ported from tests/oracles/retryClasses.oracle.ts.
// Generic properties first (no throw, wrapper invariance, Retry-After only on a rate limit), then
// the documented classes: Anthropic https://docs.claude.com/en/api/errors, OpenAI
// https://platform.openai.com/docs/guides/error-codes, Gemini
// https://ai.google.dev/gemini-api/docs/troubleshooting, and Thomas Kosiewski's decisions of
// 2026-12-06 (typed 4xx never retry, untyped gateway 4xx keep 10 retries, spend-cap 429s are
// config-fixable, x-should-retry: false is honored, a mid-stream error goes by its type first).
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { APICallError, RetryError, StreamProviderError } from "ai";
import {
  getConsecutiveAutoRetryLimit,
  isNonRetryableSendError,
  isNonRetryableStreamError,
  isProviderConfigFixableError,
} from "@/common/utils/messages/retryEligibility";
import { makeTestEffectRunner } from "@/node/services/di/testEffectRunner";
import { RetryManager, type RetryStatusEvent } from "@/node/services/retryManager";
import { buildStreamErrorPayload } from "@/node/services/turnEngine/streamErrors";
import type { WorkspaceStreamInfo } from "@/node/services/turnEngine/turnState";
import type { StreamErrorType } from "@/common/types/errors";

const SEED = { seed: 1 };

const ROUTES = [
  { model: "anthropic:claude-sonnet-4-5", routeProvider: "anthropic", sdk: "anthropic.messages" },
  { model: "openai:gpt-5", routeProvider: "openai", sdk: "openai.responses" },
  { model: "google:gemini-2.5-pro", routeProvider: "google", sdk: "google.generative-ai" },
  {
    model: "openrouter:anthropic/claude-sonnet-4.5",
    routeProvider: "openrouter",
    sdk: "openrouter.chat",
  },
] as const;

function streamInfo(route: number): WorkspaceStreamInfo {
  const r = ROUTES[route];
  return {
    messageId: "m",
    model: r.model,
    initialMetadata: { routeProvider: r.routeProvider },
    request: { model: { provider: r.sdk, modelId: "x", specificationVersion: "v3" } },
  } as unknown as WorkspaceStreamInfo;
}

interface HttpFailure {
  wire: "http";
  status: number | undefined;
  body: unknown;
  message: string;
  headers: Record<string, string>;
  parsed: boolean;
}
interface EventFailure {
  wire: "event";
  type: string | undefined;
  code: string | undefined;
  status: number | undefined;
  message: string;
}
type Failure = HttpFailure | EventFailure;

function httpError(f: Omit<HttpFailure, "wire">): APICallError {
  return new APICallError({
    message: f.message,
    url: "https://api.provider.test/v1/messages",
    requestBodyValues: {},
    statusCode: f.status,
    responseHeaders: { "content-type": "application/json", ...f.headers },
    responseBody: f.body === undefined ? f.message : JSON.stringify(f.body),
    ...(f.parsed && f.body !== undefined ? { data: f.body } : {}),
  });
}
function eventError(f: Omit<EventFailure, "wire">): StreamProviderError {
  return new StreamProviderError({
    message: f.message,
    // A generated event may have no type: the SDK reads such a field as missing.
    type: f.type!,
    ...(f.code !== undefined ? { code: f.code } : {}),
    ...(f.status !== undefined ? { statusCode: f.status } : {}),
    data: { type: "error", error: { type: f.type, code: f.code, message: f.message } },
  });
}
/** An Anthropic event a proxy wrapped in a generic one: type `error`, no status, body in the text. */
function proxyError(
  type: string,
  message: string,
  extra: Record<string, unknown> = {}
): StreamProviderError {
  const body = JSON.stringify({ type: "error", error: { type, message, ...extra } });
  const wrapped = `unknown stream error: received error while streaming: ${body}`;
  return new StreamProviderError({
    message: wrapped,
    type: "error",
    data: { type: "error", message: wrapped },
  });
}
function toError(f: Failure): Error {
  return f.wire === "http" ? httpError(f) : eventError(f);
}
const asCause = (e: Error) => new Error("The stream failed.", { cause: e });
const asSdkRetry = (e: Error) =>
  new RetryError({
    message: `Failed after 3 attempts. Last error: ${e.message}`,
    reason: "maxRetriesExceeded",
    errors: [e, e, e],
  });

// Small pools so collisions with the classifier's signals come up often.
const STATUSES = [
  undefined,
  400,
  401,
  402,
  403,
  404,
  408,
  409,
  413,
  422,
  429,
  500,
  502,
  503,
  504,
  529,
];
const TYPES = [
  undefined,
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "timeout_error",
  "overloaded_error",
  "error",
  "response.failed",
  "insufficient_quota",
];
const CODES = [
  undefined,
  null,
  "model_not_found",
  "previous_response_not_found",
  "insufficient_quota",
  "rate_limit_exceeded",
  "credit_balance_exhausted",
  "context_length_exceeded",
  "invalid_access_program",
  "slow_down",
  "server_error",
];
const WORDS = [
  "Overloaded",
  "Request timed out",
  "Internal server error",
  "Rate limit exceeded",
  "Bad Request",
  "prompt is too long",
  "input tokens per minute",
  "Check the API key",
  "Request payload size exceeds the limit",
  "request entity too large",
  "model not found",
  "quota",
  "billing",
  "network",
  "fetch failed",
  "Too Many Requests",
  "token",
  "context",
  "limit",
  "exceeds",
  "auth",
  "You exceeded your current quota",
  "enforced_spend_limit_reached",
  "aborted",
  '{"error":{"type":"overloaded_error"}}',
  "",
];
const message = gen
  .array(gen.constantFrom(...WORDS), { minLength: 1, maxLength: 3 })
  .map((ws: string[]) => ws.join(" "));
const RETRY_AFTER = [undefined, "0", "12", "-5", "soon", "1.5"];

const body = gen.oneOf(
  gen.constant(undefined),
  gen
    .record({ t: gen.constantFrom(...TYPES), m: message })
    .map(({ t, m }) => ({ type: "error", error: { type: t, message: m } })),
  gen
    .record({ t: gen.constantFrom(...TYPES), c: gen.constantFrom(...CODES), m: message })
    .map(({ t, c, m }) => ({ error: { message: m, type: t, param: null, code: c } })),
  gen
    .record({
      s: gen.constantFrom(
        "RESOURCE_EXHAUSTED",
        "UNAVAILABLE",
        "INVALID_ARGUMENT",
        "PERMISSION_DENIED"
      ),
      m: message,
    })
    .map(({ s, m }) => ({ error: { code: 400, message: m, status: s } })),
  gen
    .record({ c: gen.constantFrom(...STATUSES), m: message })
    .map(({ c, m }) => ({ error: { message: m, code: c } })),
  gen
    .record({ c: gen.constantFrom("enforced_spend_limit_reached", "other"), m: message })
    .map(({ c, m }) => ({
      type: "error",
      error: { type: "rate_limit_error", message: m, details: { error_code: c } },
    }))
);

const httpFailure = gen
  .record({
    status: gen.constantFrom(...STATUSES),
    body,
    message,
    shouldRetry: gen.constantFrom(undefined, "true", "false"),
    retryAfter: gen.constantFrom(...RETRY_AFTER),
    retryAfterMs: gen.constantFrom(undefined, undefined, "2500", "-1"),
    parsed: gen.bool(),
  })
  .map((r): HttpFailure => {
    const headers: Record<string, string> = {};
    if (r.shouldRetry !== undefined) headers["x-should-retry"] = r.shouldRetry;
    if (r.retryAfter !== undefined) headers["retry-after"] = r.retryAfter;
    if (r.retryAfterMs !== undefined) headers["retry-after-ms"] = r.retryAfterMs;
    return {
      wire: "http",
      status: r.status,
      body: r.body,
      message: r.message,
      headers,
      parsed: r.parsed,
    };
  });

const eventFailure = gen
  .record({
    type: gen.constantFrom(...TYPES),
    code: gen.constantFrom(...CODES.filter((c) => c !== null)),
    status: gen.constantFrom(...STATUSES),
    message,
  })
  .map(
    (r): EventFailure => ({
      wire: "event",
      type: r.type,
      code: r.code ?? undefined,
      status: r.status,
      message: r.message,
    })
  );

const failure = gen.oneOf(httpFailure, eventFailure);
const WRAPS = ["raw", "cause", "sdk retry", "proxy"] as const;
type Wrap = (typeof WRAPS)[number];
function wrapped(f: Failure, wrap: Wrap): Error {
  if (wrap === "proxy")
    return proxyError(f.wire === "event" ? (f.type ?? "api_error") : "api_error", f.message);
  const e = toError(f);
  return wrap === "cause" ? asCause(e) : wrap === "sdk retry" ? asSdkRetry(e) : e;
}

const route = gen.int({ min: 0, max: ROUTES.length - 1 });
const payloadOf = (r: number, e: unknown) => buildStreamErrorPayload(streamInfo(r), e);
const neverRetried = (t: string) =>
  isNonRetryableStreamError({ type: t }) || isNonRetryableSendError({ type: t });

function firstAnswer(type: string, retryAfterMs?: number): RetryStatusEvent[] {
  const events: RetryStatusEvent[] = [];
  const m = new RetryManager(
    "w",
    () => Promise.resolve(),
    (e) => events.push(e)
  );
  try {
    m.handleStreamFailure({ type, ...(retryAfterMs != null ? { retryAfterMs } : {}) });
  } finally {
    m.dispose();
  }
  return events;
}

propTest(
  "building a payload never throws; a Retry-After only rides on a rate limit",
  SEED,
  property(failure, gen.constantFrom(...WRAPS), route, (f, wrap, r, cx) => {
    const p = payloadOf(r, wrapped(f, wrap));
    cx.collect(p.errorType);
    expect(typeof p.errorType, "type is a string").toBe("string");
    expect(p.errorType.length, "type is not empty").toBeGreaterThan(0);
    expect(typeof p.error, "message is a string").toBe("string");
    if (p.retryAfterMs !== undefined) {
      expect(p.errorType, "retry-after only on rate_limit").toBe("rate_limit");
      expect(Number.isFinite(p.retryAfterMs) && p.retryAfterMs >= 0, "retry-after usable").toBe(
        true
      );
    }
    // Whatever the type, RetryManager takes it without throwing and answers once.
    const events = firstAnswer(p.errorType, p.retryAfterMs);
    expect(events.length, "one answer").toBe(1);
  })
);

propTest(
  "a cause wrapper changes neither the type nor the Retry-After",
  SEED,
  property(failure, route, (f, r) => {
    const raw = payloadOf(r, toError(f));
    const wrappedPayload = payloadOf(r, asCause(toError(f)));
    expect(wrappedPayload.errorType, "same type").toBe(raw.errorType);
    expect(wrappedPayload.retryAfterMs, "same retry-after").toBe(raw.retryAfterMs);
  })
);

propTest(
  "the SDK's own retries keep the type or say retry_failed, and never lift a never-retried one",
  SEED,
  property(failure, route, (f, r) => {
    const raw = payloadOf(r, toError(f)).errorType;
    const retried = payloadOf(r, asSdkRetry(toError(f))).errorType;
    expect([raw, "retry_failed"], "kept or retry_failed").toContain(retried);
    if (neverRetried(raw)) expect(retried, "never-retried stays").toBe(raw);
  })
);

// The exhaustive properties enumerate every shape, wrap and noise per run; 25 runs vary the rest.
const EVERY = { seed: 1, maxRuns: 25 };
type Doc = "transient" | "never" | "fixable" | "untyped" | "bytes" | "not bytes";
interface Shape {
  name: string;
  doc: Doc;
  wire: "http" | "event";
  status?: number;
  body?: (m: string) => unknown;
  type?: string;
  code?: string;
  message: string;
  rateLimit?: boolean;
  proxyOnly?: boolean;
  extra?: Record<string, unknown>;
  headers?: Record<string, string>;
  wordsOnly?: boolean;
}
const A =
  (type: string, extra: Record<string, unknown> = {}) =>
  (message: string) => ({ type: "error", error: { type, message, ...extra } });
const O = (type: string, code: string | null) => (message: string) => ({
  error: { message, type, param: null, code },
});
const G = (status: number, name: string) => (message: string) => ({
  error: { code: status, message, status: name },
});
const GW = (status: number) => (message: string) => ({ error: { message, code: status } });
const h = (
  name: string,
  status: number,
  body: Shape["body"],
  message: string,
  doc: Doc,
  more: Partial<Shape> = {}
): Shape => ({ name, wire: "http", status, body, message, doc, ...more });
const ev = (
  name: string,
  type: string,
  status: number | undefined,
  message: string,
  doc: Doc,
  code?: string,
  more: Partial<Shape> = {}
): Shape => ({ name, wire: "event", type, status, message, doc, code, ...more });
const SPEND = { details: { error_code: "enforced_spend_limit_reached" } };

const SHAPES: Shape[] = [
  // Transient (A: 408/409/429/500/529 and the SDK's retry set; O: 429, 500, 503; G: 408, 429, 503).
  h("A 408", 408, A("timeout_error"), "Request timed out", "transient"),
  h("A 409", 409, A("conflict_error"), "Conflict", "transient"),
  h(
    "A 429",
    429,
    A("rate_limit_error"),
    "Number of request tokens has exceeded your per-minute rate limit",
    "transient",
    { rateLimit: true }
  ),
  h("A 500", 500, A("api_error"), "Internal server error", "transient"),
  h("A 503", 503, A("overloaded_error"), "Overloaded", "transient"),
  h("A 504", 504, A("timeout_error"), "Request timed out", "transient"),
  h("A 529", 529, A("overloaded_error"), "Overloaded", "transient"),
  h(
    "O 429",
    429,
    O("requests", "rate_limit_exceeded"),
    "Rate limit reached for requests",
    "transient",
    { rateLimit: true }
  ),
  h("O 429 slow_down", 429, O("rate_limit_error", "slow_down"), "Slow down", "transient", {
    rateLimit: true,
  }),
  h(
    "O 500",
    500,
    O("server_error", null),
    "The server had an error while processing your request",
    "transient"
  ),
  h(
    "O 503",
    503,
    O("service_unavailable_error", "server_is_overloaded"),
    "Model temporarily overloaded",
    "transient"
  ),
  h(
    "O 400 previous_response_not_found",
    400,
    O("invalid_request_error", "previous_response_not_found"),
    "Previous response with id 'resp_0a1b' not found.",
    "transient"
  ),
  h("G 408", 408, G(408, "DEADLINE_EXCEEDED"), "Deadline exceeded", "transient"),
  h(
    "G 429",
    429,
    G(429, "RESOURCE_EXHAUSTED"),
    "Resource has been exhausted (e.g. check quota).",
    "transient",
    { rateLimit: true }
  ),
  h(
    "G 503",
    503,
    G(503, "UNAVAILABLE"),
    "The model is overloaded. Please try again later.",
    "transient"
  ),
  h("gateway 502", 502, undefined, "Bad Gateway", "transient"),
  h("AWS 504", 504, (m) => ({ message: m }), "Endpoint request timed out", "transient"),
  h("gateway 504", 504, GW(504), "Gateway Timeout", "transient"),
  ev("A overloaded event", "overloaded_error", 529, "Overloaded", "transient"),
  ev("A api_error event", "api_error", 500, "Internal server error", "transient"),
  ev(
    "A rate limit event counting tokens",
    "rate_limit_error",
    429,
    "This request would exceed the rate limit for your organization of 450,000 input tokens per minute.",
    "transient"
  ),
  ev("A rate limit event", "rate_limit_error", 429, "Rate limit exceeded", "transient"),
  ev("A timeout event", "timeout_error", undefined, "Request timed out", "transient"),
  ev(
    "O previous_response_not_found event",
    "invalid_request_error",
    404,
    "Previous response with id 'resp_0a1b' not found.",
    "transient",
    "previous_response_not_found"
  ),
  ev(
    "O response.failed server_error",
    "response.failed",
    500,
    "The server had an error while processing your request",
    "transient",
    "server_error"
  ),
  ev(
    "O error event rate limit",
    "error",
    429,
    "Rate limit reached for requests",
    "transient",
    "rate_limit_exceeded"
  ),
  ev(
    "O response.failed rate limit",
    "response.failed",
    429,
    "Rate limit reached for requests",
    "transient",
    "rate_limit_exceeded"
  ),
  // Permanent (A: 400/401/402/403/404, spend cap 429, x-should-retry false; O: billing codes; G: 400, 403).
  h("A 400", 400, A("invalid_request_error"), "messages: field required", "never"),
  h(
    "A 400 workspace limit",
    400,
    A("invalid_request_error"),
    "You have reached your specified workspace API usage limits.",
    "never"
  ),
  h("A 401", 401, A("authentication_error"), "invalid x-api-key", "fixable"),
  h(
    "A 402",
    402,
    A("billing_error"),
    "Your credit balance is too low to access the Anthropic API.",
    "fixable"
  ),
  h(
    "A 400 prompt too long",
    400,
    A("invalid_request_error"),
    "prompt is too long: 210000 tokens > 200000 maximum",
    "never"
  ),
  h(
    "A 400 input too long",
    400,
    A("invalid_request_error"),
    "input is too long for requested model",
    "never"
  ),
  h(
    "O-compatible 400 token count",
    400,
    O("invalid_request_error", null),
    "prompt token count of 210000 exceeds the limit of 200000",
    "never"
  ),
  h(
    "A 403",
    403,
    A("permission_error"),
    "Your API key does not have permission to use the specified resource.",
    "never"
  ),
  h("A 404", 404, A("not_found_error"), "model: claude-nope", "never"),
  h(
    "A 429 spend cap",
    429,
    A("rate_limit_error", SPEND),
    "You have reached your API usage limits.",
    "fixable"
  ),
  h("A 500 x-should-retry false", 500, A("api_error"), "Internal server error", "never", {
    headers: { "x-should-retry": "false" },
  }),
  h(
    "O 401",
    401,
    O("invalid_request_error", "invalid_api_key"),
    "Incorrect API key provided",
    "fixable"
  ),
  h(
    "O 404 model_not_found",
    404,
    O("invalid_request_error", "model_not_found"),
    "The model `gpt-nope` does not exist or you do not have access to it.",
    "never"
  ),
  ...(
    ["invalid_access_program", "unsupported_access_program", "access_program_not_enabled"] as const
  ).map((code) =>
    h(
      `O 403 ${code}`,
      403,
      O("invalid_request_error", code),
      `Program rejected (${code}).`,
      "never"
    )
  ),
  h(
    "O 403 country",
    403,
    O("invalid_request_error", "unsupported_country_region_territory"),
    "Country, region, or territory not supported",
    "never"
  ),
  h(
    "O 429 insufficient_quota",
    429,
    O("insufficient_quota", "insufficient_quota"),
    "You exceeded your current quota",
    "fixable"
  ),
  ...(
    [
      ["credit_balance_exhausted", "Your organization has no prepaid credits remaining."],
      ["organization_spend_limit_exceeded", "Organization spend limit reached"],
      ["project_spend_limit_exceeded", "Project spend limit reached"],
      ["api_key_spend_limit_exceeded", "API key spend limit reached"],
      ["organization_usage_limit_exceeded", "Organization usage limit reached"],
    ] as const
  ).map(([code, m]) => h(`O 429 ${code}`, 429, O("invalid_request_error", code), m, "fixable")),
  h("G 400", 400, G(400, "INVALID_ARGUMENT"), "Request contains an invalid argument.", "never"),
  h(
    "G 403",
    403,
    G(403, "PERMISSION_DENIED"),
    "Your project has been denied access. Please contact support.",
    "never"
  ),
  h("gateway 401", 401, undefined, "Unauthorized", "fixable"),
  h("gateway 402", 402, GW(402), "Payment Required", "fixable"),
  ev(
    "A invalid_request event",
    "invalid_request_error",
    400,
    "messages.3: tool_use ids must be unique",
    "never"
  ),
  ev("A authentication event", "authentication_error", 401, "invalid x-api-key", "fixable"),
  ev(
    "A permission event",
    "permission_error",
    403,
    "Your organization does not have access to this model.",
    "never"
  ),
  ev(
    "A billing event",
    "billing_error",
    400,
    "Your credit balance is too low to access the Anthropic API.",
    "fixable"
  ),
  ev("A not_found event", "not_found_error", 404, "model: claude-nope", "never"),
  ev(
    "A spend cap event via proxy",
    "rate_limit_error",
    429,
    "You have reached your API usage limits.",
    "fixable",
    undefined,
    { proxyOnly: true, extra: SPEND }
  ),
  ev(
    "O response.failed insufficient_quota",
    "response.failed",
    429,
    "You exceeded your current quota, please check your plan and billing details.",
    "fixable",
    "insufficient_quota"
  ),
  ev(
    "O error event insufficient_quota",
    "error",
    429,
    "You exceeded your current quota",
    "fixable",
    "insufficient_quota"
  ),
  // Untyped gateway 4xx keep the bounded api retries (decision 2026-12-06).
  h("gateway 400", 400, GW(400), "Bad Request", "untyped"),
  h("gateway 403", 403, undefined, "Forbidden", "untyped"),
  h("gateway 404", 404, GW(404), "Not Found", "untyped"),
  h("gateway 422", 422, GW(422), "Unprocessable Entity", "untyped"),
  // Byte limits (A 413 request_too_large; G payload size; a proxy's 413), and two that are not.
  h(
    "A 413",
    413,
    A("request_too_large"),
    "Request exceeds the maximum allowed number of bytes.",
    "bytes"
  ),
  h("bare 413", 413, undefined, "Request Entity Too Large", "bytes"),
  h(
    "A request_too_large off 413",
    400,
    A("request_too_large"),
    "Request exceeds the maximum allowed number of bytes.",
    "bytes"
  ),
  h(
    "G 400 payload size",
    400,
    G(400, "INVALID_ARGUMENT"),
    "Request payload size exceeds the limit: 20971520 bytes.",
    "bytes",
    { wordsOnly: true }
  ),
  h("gateway 400 payload too large", 400, GW(400), "Payload Too Large", "bytes", {
    wordsOnly: true,
  }),
  ev(
    "A request_too_large event",
    "request_too_large",
    413,
    "Request exceeds the maximum allowed number of bytes.",
    "bytes"
  ),
  h(
    "O 429 too large for TPM",
    429,
    O("tokens", "rate_limit_exceeded"),
    "Request too large for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Requested 50000.",
    "not bytes",
    { rateLimit: true }
  ),
  h(
    "gateway 400 naming tokens",
    400,
    GW(400),
    "request too large: maximum token limit exceeded",
    "not bytes"
  ),
];

const NOISE = [
  "",
  " Check the API key you sent.",
  " Count your input tokens.",
  " Stay under the per-minute limit.",
  ' The upstream said {"error":{"type":"overloaded_error"}}',
];
const SDK_RETRIED = (s?: number) =>
  s === 408 || s === 409 || s === 429 || (s !== undefined && s >= 500);
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const RA_FORMS = [
  "none",
  "seconds",
  "ms",
  "http date",
  "past http date",
  "zero",
  "negative",
  "malformed",
] as const;

interface Case {
  shape: Shape;
  route: number;
  message: string;
  wrap: string;
  headers: Record<string, string>;
  retryAfterMs: number | null;
  unparsed: boolean;
}
interface Draw {
  s: number;
  route: number;
  noise: number;
  wrap: string;
  header: boolean;
  ra: (typeof RA_FORMS)[number];
  secs: number;
  unparsed: boolean;
}
const drawGen = (shapes: Shape[]) =>
  gen.record({
    s: gen.int({ min: 0, max: shapes.length - 1 }),
    route: gen.int({ min: 0, max: 3 }),
    noise: gen.int({ min: 0, max: NOISE.length - 1 }),
    wrap: gen.constantFrom("raw", "cause", "sdk retry", "proxy"),
    header: gen.bool(),
    ra: gen.constantFrom(...RA_FORMS),
    secs: gen.int({ min: 5, max: 120 }),
    unparsed: gen.bool(),
  });
/** Every shape with every wrap and every noise, the rest of the draw kept: what the oracle's constructed histories name. */
const everyCase = (shapes: Shape[]) =>
  drawGen(shapes).map((r) =>
    shapes.flatMap((_, s) =>
      ["raw", "cause", "sdk retry", "proxy"].flatMap((wrap) =>
        NOISE.map((__, noise) => resolveCase(shapes, { ...r, s, wrap, noise }))
      )
    )
  );
function resolveCase(shapes: Shape[], r: Draw): Case {
  const shape = shapes[r.s];
  const isHttp = shape.wire === "http";
  const legal =
    r.wrap === "sdk retry"
      ? isHttp && SDK_RETRIED(shape.status)
      : r.wrap !== "proxy" || (!isHttp && shape.name.startsWith("A "));
  const wrap = shape.proxyOnly ? "proxy" : legal ? r.wrap : "raw";
  const noise = shape.doc === "untyped" || (shape.wordsOnly && r.noise === 2) ? 0 : r.noise;
  const headers: Record<string, string> = { ...shape.headers };
  if (isHttp && r.header && shape.doc !== "untyped")
    headers["x-should-retry"] = shape.doc === "transient" ? "true" : "false";
  let retryAfterMs: number | null = null;
  const form = shape.rateLimit ? r.ra : "none";
  if (form === "seconds") {
    headers["retry-after"] = String(r.secs);
    retryAfterMs = r.secs * 1000;
  } else if (form === "ms") {
    headers["retry-after-ms"] = String(r.secs * 1000 + 250);
    retryAfterMs = r.secs * 1000 + 250;
  } else if (form === "http date") {
    headers["retry-after"] = new Date(NOW + r.secs * 1000).toUTCString();
    retryAfterMs = r.secs * 1000;
  } else if (form === "past http date")
    headers["retry-after"] = new Date(NOW - r.secs * 1000).toUTCString();
  else if (form === "zero") {
    headers["retry-after"] = "0";
    retryAfterMs = 0;
  } else if (form === "negative") headers["retry-after"] = String(-r.secs);
  else if (form === "malformed") headers["retry-after"] = "soon";
  return {
    shape,
    route: r.route,
    message: shape.message + NOISE[noise],
    wrap,
    headers,
    retryAfterMs,
    unparsed: isHttp && shape.status === 429 && shape.body !== undefined && r.unparsed,
  };
}

function errorOf(c: Case): Error {
  const { shape, message } = c;
  let e: Error;
  if (c.wrap === "proxy") e = proxyError(shape.type!, message, shape.extra);
  else if (shape.wire === "event")
    e = eventError({ type: shape.type, code: shape.code, status: shape.status, message });
  else {
    const body = shape.body?.(message);
    e = httpError({
      status: shape.status,
      body,
      message: c.unparsed ? "Too Many Requests" : message,
      headers: c.headers,
      parsed: body !== undefined && !c.unparsed,
    });
    if (c.unparsed) (e as { responseBody?: string }).responseBody = JSON.stringify(body);
  }
  return c.wrap === "cause" ? asCause(e) : c.wrap === "sdk retry" ? asSdkRetry(e) : e;
}
function drive(c: Case) {
  const wall = Date.now;
  Date.now = () => NOW;
  const events: RetryStatusEvent[] = [];
  const m = new RetryManager(
    "w",
    () => Promise.resolve(),
    (e) => events.push(e)
  );
  try {
    const p = buildStreamErrorPayload(streamInfo(c.route), errorOf(c));
    m.handleStreamFailure({
      type: p.errorType,
      ...(p.errorType === "rate_limit" && p.retryAfterMs != null
        ? { retryAfterMs: p.retryAfterMs }
        : {}),
    });
    return { type: p.errorType, retryAfterMs: p.retryAfterMs ?? null, events };
  } finally {
    m.dispose();
    Date.now = wall;
  }
}

const of = (doc: Doc[]) => SHAPES.filter((s) => doc.includes(s.doc));

propTest(
  "transient failures retry, no sooner than a 429's Retry-After",
  EVERY,
  property(everyCase(of(["transient"])), (cases, cx) => {
    for (const c of cases) {
      cx.collect(c.wrap);
      const r = drive(c);
      const ev0 = r.events[0];
      expect(ev0?.type, `${c.shape.name}: scheduled (got ${r.type})`).toBe("auto-retry-scheduled");
      if (c.retryAfterMs !== null && ev0?.type === "auto-retry-scheduled")
        expect(ev0.delayMs, "no sooner than Retry-After").toBeGreaterThanOrEqual(
          Math.min(c.retryAfterMs, 300_000)
        );
      // A 408/409 the SDK gave up on is retry_failed (PL-3).
      if (c.wrap === "sdk retry" && (c.shape.status === 408 || c.shape.status === 409))
        expect(r.type, "the SDK's give-up is retry_failed").toBe("retry_failed");
    }
  })
);

propTest(
  "permanent failures abandon at once; billing and credentials are config-fixable; untyped 4xx keep 10",
  EVERY,
  property(everyCase(of(["never", "fixable", "untyped"])), (cases) => {
    for (const c of cases) {
      const r = drive(c);
      if (c.shape.doc === "untyped") {
        expect(getConsecutiveAutoRetryLimit(r.type), `${c.shape.name}: limit 10`).toBe(10);
        expect(r.events[0]?.type, "retried").toBe("auto-retry-scheduled");
        continue;
      }
      expect(r.events[0], `${c.shape.name}: abandoned (got ${r.type})`).toEqual({
        type: "auto-retry-abandoned",
        reason: r.type,
      });
      if (c.shape.doc === "fixable")
        expect(isProviderConfigFixableError(r.type), "config-fixable").toBe(true);
    }
  })
);

propTest(
  "byte limits retry once",
  EVERY,
  property(everyCase(of(["bytes", "not bytes"])), (cases) => {
    for (const c of cases) {
      const r = drive(c);
      if (c.shape.doc === "bytes") {
        expect(r.type, c.shape.name).toBe("request_too_large");
        expect(getConsecutiveAutoRetryLimit(r.type), "k = 1").toBe(1);
      } else expect(r.type, c.shape.name).not.toBe("request_too_large");
    }
  })
);

propTest(
  "a rate limit carries its Retry-After",
  EVERY,
  property(everyCase(SHAPES.filter((s) => s.rateLimit)), (cases) => {
    for (const c of cases) {
      const r = drive(c);
      expect(r.type, c.shape.name).toBe("rate_limit");
      expect(r.retryAfterMs, "retry-after ms").toBe(c.retryAfterMs);
    }
  })
);

// Bounded types (Decision 2026-12-06): api k = 10, request_too_large k = 1, a never-retried type k = 0.
propTest(
  "bounded types: api retries 10 times, request_too_large once, then abandon",
  SEED,
  property(
    gen.constantFrom(["api", 10], ["request_too_large", 1], ["quota", 0], ["rate_limit", null]),
    async ([type, k]) => {
      const clock = makeTestEffectRunner();
      const events: RetryStatusEvent[] = [];
      const m = new RetryManager(
        "w",
        () => Promise.resolve(),
        (e) => events.push(e),
        clock.runner
      );
      try {
        for (let i = 1; i <= 12; i++) {
          events.length = 0;
          m.handleStreamFailure({ type: type as string });
          const want =
            k === null || i <= (k as number) ? "auto-retry-scheduled" : "auto-retry-abandoned";
          expect(events[0]?.type, `${type} failure ${i}`).toBe(want);
          if (want === "auto-retry-abandoned") break;
          await clock.adjust(60_000);
        }
      } finally {
        m.dispose();
        await clock.dispose();
      }
    }
  )
);

const WORDED: Array<[string, StreamErrorType]> = [
  ["fetch failed", "network"],
  ["request to https://oauth2.googleapis.com/token failed, reason: ECONNRESET", "network"],
  ["The model `claude-nope` does not exist", "model_not_found"],
  ["Request Entity Too Large", "request_too_large"],
  ["The context window is full", "context_exceeded"],
  ["Your credit balance is too low; add credits", "quota"],
  ["Invalid API key provided", "authentication"],
  ["stream closed before message_stop", "stream_truncated"],
  ["Something went wrong", "api"],
];
propTest(
  "undocumented failures go by their words",
  SEED,
  property(
    gen.constantFrom(...WORDED),
    gen.constantFrom("plain", "transport", "cause", "event", "sdk give-up"),
    gen.int({ min: 0, max: 3 }),
    ([text, words], form, route) => {
      if (form === "sdk give-up" && words === "api") form = "plain";
      const e =
        form === "transport"
          ? new TypeError(text)
          : form === "cause"
            ? new Error("The stream failed.", { cause: new Error(text) })
            : form === "event"
              ? new StreamProviderError({ message: text, type: "mystery" })
              : form === "sdk give-up"
                ? new RetryError({
                    message: `Failed after 2 attempts. Last error: ${text}`,
                    reason: "errorNotRetryable",
                    errors: [
                      new APICallError({
                        message: "Rate limit exceeded",
                        url: "https://x.test",
                        requestBodyValues: {},
                        statusCode: 429,
                        responseBody: "{}",
                      }),
                      new Error(text),
                    ],
                  })
                : new Error(text);
      expect(buildStreamErrorPayload(streamInfo(route), e).errorType, `${form}: ${text}`).toBe(
        words
      );
    }
  )
);
