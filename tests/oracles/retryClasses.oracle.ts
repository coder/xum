/**
 * This oracle owns the retry class of a failed provider request: the stream error type
 * `buildStreamErrorPayload` gives a documented provider failure, and what `RetryManager` does
 * with that type, live and after a restart. It owns `classifyDocumentedFailure` (the classifier
 * of documented signals in `streamErrors.ts`, with `classify429Capacity` and
 * `coerceStreamErrorTypeForMessage`), the retry tables in `retryEligibility.ts`, RetryManager's
 * run count (`exceedsConsecutiveRetryLimit`, `hasExhaustedRetryLimit`) and `calculateRetryDelay`.
 * The wording rules, messages and self-classified attempt-loop errors that
 * `buildStreamErrorPayload` also calls are not owned, nor RetryManager's Stop and ownership
 * contract (the retry fiber, a Stop, a disabled manager, re-entrant observers, a failing retry
 * callback): formal-stop-retry and retryManager.test.ts check that one, outside oracle A.
 *
 * ```ts
 * buildStreamErrorPayload(info, http(429, { type: "rate_limit_error" }, { "retry-after": "12" }))
 *   // → a type RetryManager retries, no sooner than 12 s
 * buildStreamErrorPayload(info, event("rate_limit_error", "…450,000 input tokens per minute."))
 *   // → a type RetryManager retries
 * buildStreamErrorPayload(info, http(429, { details: { error_code: "enforced_spend_limit_reached" } }))
 *   // → the first failure abandons, and the type is provider config-fixable
 * buildStreamErrorPayload(info, http(400, { type: "invalid_request_error" })) // → never retried
 * buildStreamErrorPayload(info, gateway(400, "Bad Request")) // → up to 10 retries in a row
 * isStartupAbandonReason("api") // → true: a restart after 10 api retries starts none
 * ```
 *
 * A 429 is a rate limit, and a rate limit retries, so what does a 429 whose body says
 * `enforced_spend_limit_reached` get? A spend cap "keeps failing until access resumes": it never
 * retries, and the user has to change the provider's settings. And an error event that arrives in a
 * 200 stream saying "…450,000 input tokens per minute": its words read as a full context window,
 * but its type is `rate_limit_error`, which retries.
 *
 * Three parts make the class. The documented signals: the status (a stream event's type stands for
 * the status Anthropic documents for it), the typed body (`error.type`, `error.code`, Gemini's
 * `error.status`, `error.details.error_code`) and `x-should-retry`. The wording rules, which read
 * the message of a failure that carries no such signal. And the run: RetryManager's count of
 * failures of one type in a row, which the startup abandon marker carries over a restart once the
 * run is used up.
 *
 * For every documented transient failure, on any route, wrapped or not, and whatever its message
 * says, the type Xum gives it is one RetryManager schedules, and no sooner than a 429's Retry-After
 * ("transient failures retry"). For every documented permanent failure (a 401, a 402, a typed 4xx,
 * a 404 `not_found_error`, a 429 with a documented billing or spend code, a 500 with
 * `x-should-retry: false`), the first failure abandons, and a billing or credential one is provider
 * config-fixable; an untyped gateway 4xx keeps up to 10 retries ("permanent failures never
 * retry"). For every type with limit k and every run of same-type failures, the first k start a
 * retry and the next abandons; a deferred retry or a repeated report counts nothing, another type
 * or a success starts the count over, and a restart after a used-up run starts none ("bounded types
 * stay bounded"). Never-retried types have k = 0; the force-all-retryable debug flag lifts every k.
 * For every byte-limit failure (a 413, a body or event typed request_too_large, Google's
 * payload-size text), the type is request_too_large, which retries once ("byte limits retry
 * once"). For every 408 or 409 the SDK retried and gave up on, the type is retry_failed ("the
 * SDK's give-up is retry_failed"). For every rate limit, the payload carries its Retry-After when
 * it is zero or more, and none when it is negative, malformed or past ("a rate limit carries its
 * Retry-After"). For every failure with no documented signal, the type is the one its words give,
 * and building it never throws ("undocumented failures go by their words"). For every attempt and
 * Retry-After, `calculateRetryDelay` returns a finite delay when both are usable and throws when
 * either is not ("a retry delay needs usable inputs").
 *
 * The model is a table: each documented failure with the class its docs give it, and each type
 * with its k. The histories cross every documented shape with four routes, message noise (an API
 * key, tokens, a limit, a quoted body), a cause wrapper, the SDK's own RetryError or a proxy's
 * generic error event, a 429 body the SDK could not parse, `x-should-retry` and the Retry-After
 * forms; and runs of failures with repeats, deferred retries, type switches,
 * successes and restarts. The driver builds each failure as the AI SDK does, calls
 * `buildStreamErrorPayload`, and hands its type to a real RetryManager on a test clock; it records
 * what RetryManager emits, its exhausted flag, and the startup abandon check a restart runs. For
 * the marker, the driver stands in for AgentSession, which saves it exactly when the type is never
 * retried or its run is used up.
 *
 * Limits: the wording rules are not owned. A failure known only by its wording (a transport
 * error, a gateway that rewrites the body, a billing 400 told apart only by its message) is judged
 * only at the sampled messages of "undocumented failures go by their words". A Retry-After on
 * another status or past RetryManager's five-minute bound is not judged, nor the backoff above
 * the Retry-After.
 */

import fc from "fast-check";
import { APICallError, RetryError, StreamProviderError } from "ai";
import { oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import {
  getConsecutiveAutoRetryLimit,
  isProviderConfigFixableError,
  isStartupAbandonReason,
} from "@/common/utils/messages/retryEligibility";
import { calculateRetryDelay } from "@/common/utils/messages/retryState";
import { makeTestEffectRunner } from "@/node/services/di/testEffectRunner";
import { RetryManager, type RetryStatusEvent } from "@/node/services/retryManager";
import { buildStreamErrorPayload } from "@/node/services/turnEngine/streamErrors";
import type { WorkspaceStreamInfo } from "@/node/services/turnEngine/turnState";

// Where each documented rule comes from. The fact ids name the provider pages fetched for the
// oracle's probes: A* https://docs.claude.com/en/api/errors, O*
// https://platform.openai.com/docs/guides/error-codes, G*
// https://ai.google.dev/gemini-api/docs/troubleshooting.
const DOCS_AUTHORITY =
  'Anthropic errors page: 401 authentication_error, 402 billing_error, 403 permission_error, 404 not_found_error; a spend-cap 429 "keeps failing until access resumes" and carries error.details.error_code enforced_spend_limit_reached; 500 api_error, do not retry when x-should-retry is false; 529 overloaded_error; an error can arrive after a 200 as a stream event; the SDK retries 408, 409, 429 and 5xx and honors retry-after. OpenAI error codes: 429 rate limit and slow_down "follow the Retry-After header"; the billing codes credit_balance_exhausted, organization_spend_limit_exceeded, project_spend_limit_exceeded, api_key_spend_limit_exceeded and organization_usage_limit_exceeded, and "Retrying billing, spend, or quota errors won\'t restore API access"; 500 and 503 server_is_overloaded retry; previous_response_not_found: "Retry with full input context". Gemini troubleshooting: retry 429 RESOURCE_EXHAUSTED, 503 UNAVAILABLE, 408 and 5xx; "Do not retry on client errors (like 400, 402, or 403)".';
const DELEGATED_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06: typed provider errors (invalid_request_error, permission_error, PERMISSION_DENIED, documented 403s) never retry, and untyped gateway 4xx keep up to 10 retries; a mid-stream error is classified by the SDK's event type and statusCode before message keywords; documented spend-cap and usage-limit 429 codes never retry and are config-fixable; a restart with a used-up bounded-type marker starts no retry; x-should-retry: false is honored.";

// ---------------------------------------------------------------------------------------------
// The documented failures. `doc` is the class the provider's docs (or the decision) give each.
// ---------------------------------------------------------------------------------------------

type DocClass =
  | { kind: "transient" }
  | { kind: "permanent"; configFixable: boolean }
  | { kind: "untyped 4xx" }
  | { kind: "byte limit" }
  | { kind: "not a byte limit" };

interface FailureShape {
  name: string;
  /** How it arrives: an HTTP error response, or an error event inside a 200 stream (A12). */
  wire: "http" | "event";
  /**
   * HTTP: the response status. Event: the status the provider SDK sets on the event
   * (`createAnthropicStreamError` in @ai-sdk/anthropic sets none for timeout_error and 400 for
   * billing_error; the OpenAI SDK reads `not_found` in a code as 404).
   */
  status: number | undefined;
  /** The provider's message, which the noise extends. */
  message: string;
  /** HTTP: the JSON error body around the message, or none for a plain-text body. */
  body?: (message: string) => unknown;
  /** Event: the event's error type and code. */
  eventType?: string;
  eventCode?: string;
  /** Event: more fields of the event's error object (Anthropic's `details`). */
  eventFields?: Readonly<Record<string, unknown>>;
  /**
   * Its documented code reaches Xum only inside a proxy's wrapper: the provider SDK's own parse
   * keeps no `details` (@ai-sdk/anthropic's stream error chunk schema has none), so the raw event
   * carries no documented code.
   */
  proxyOnly?: boolean;
  headers?: Readonly<Record<string, string>>;
  /** A 429 rate limit, which may carry a Retry-After (O5, A13). */
  rateLimit?: boolean;
  /** Only its words say it is a byte limit, so noise that names tokens would make it another. */
  wordsOnly?: boolean;
  doc: DocClass;
}

const TRANSIENT: DocClass = { kind: "transient" };
const NEVER: DocClass = { kind: "permanent", configFixable: false };
const FIXABLE: DocClass = { kind: "permanent", configFixable: true };
const UNTYPED: DocClass = { kind: "untyped 4xx" };
const BYTES: DocClass = { kind: "byte limit" };
const NOT_BYTES: DocClass = { kind: "not a byte limit" };

const anthropicBody =
  (type: string, extra: Record<string, unknown> = {}) =>
  (message: string) => ({ type: "error", error: { type, message, ...extra } });
const openAIBody = (type: string, code: string | null) => (message: string) => ({
  error: { message, type, param: null, code },
});
const geminiBody = (status: number, name: string) => (message: string) => ({
  error: { code: status, message, status: name },
});
// A gateway's own body (OpenRouter's shape): a message and the status, no type.
const gatewayBody = (status: number) => (message: string) => ({ error: { message, code: status } });

const http = (
  name: string,
  status: number,
  body: FailureShape["body"],
  message: string,
  doc: DocClass,
  extra: Partial<FailureShape> = {}
): FailureShape => ({ name, wire: "http", status, body, message, doc, ...extra });
const event = (
  name: string,
  eventType: string,
  status: number | undefined,
  message: string,
  doc: DocClass,
  eventCode?: string,
  extra: Partial<FailureShape> = {}
): FailureShape => ({ name, wire: "event", status, eventType, eventCode, message, doc, ...extra });

/** Documented transient failures ("transient failures retry"). */
const TRANSIENT_SHAPES: readonly FailureShape[] = [
  http(
    "Anthropic 408 timeout_error",
    408,
    anthropicBody("timeout_error"),
    "Request timed out",
    TRANSIENT
  ),
  http("Anthropic 409 conflict_error", 409, anthropicBody("conflict_error"), "Conflict", TRANSIENT),
  http(
    "Anthropic 429 rate_limit_error",
    429,
    anthropicBody("rate_limit_error"),
    "Number of request tokens has exceeded your per-minute rate limit",
    TRANSIENT,
    { rateLimit: true }
  ),
  http(
    "Anthropic 500 api_error",
    500,
    anthropicBody("api_error"),
    "Internal server error",
    TRANSIENT
  ),
  http(
    "Anthropic 503 overloaded_error",
    503,
    anthropicBody("overloaded_error"),
    "Overloaded",
    TRANSIENT
  ),
  http(
    "Anthropic 504 timeout_error",
    504,
    anthropicBody("timeout_error"),
    "Request timed out",
    TRANSIENT
  ),
  http(
    "Anthropic 529 overloaded_error",
    529,
    anthropicBody("overloaded_error"),
    "Overloaded",
    TRANSIENT
  ),
  http(
    "OpenAI 429 rate_limit_exceeded",
    429,
    openAIBody("requests", "rate_limit_exceeded"),
    "Rate limit reached for requests",
    TRANSIENT,
    { rateLimit: true }
  ),
  http(
    "OpenAI 429 slow_down",
    429,
    openAIBody("rate_limit_error", "slow_down"),
    "Slow down",
    TRANSIENT,
    {
      rateLimit: true,
    }
  ),
  http(
    "OpenAI 500 server_error",
    500,
    openAIBody("server_error", null),
    "The server had an error while processing your request",
    TRANSIENT
  ),
  http(
    "OpenAI 503 server_is_overloaded",
    503,
    openAIBody("service_unavailable_error", "server_is_overloaded"),
    "Model temporarily overloaded",
    TRANSIENT
  ),
  http(
    "OpenAI 400 previous_response_not_found",
    400,
    openAIBody("invalid_request_error", "previous_response_not_found"),
    "Previous response with id 'resp_0a1b2c3d' not found.",
    TRANSIENT
  ),
  http(
    "Gemini 408 DEADLINE_EXCEEDED",
    408,
    geminiBody(408, "DEADLINE_EXCEEDED"),
    "Deadline exceeded",
    TRANSIENT
  ),
  http(
    "Gemini 429 RESOURCE_EXHAUSTED",
    429,
    geminiBody(429, "RESOURCE_EXHAUSTED"),
    "Resource has been exhausted (e.g. check quota).",
    TRANSIENT,
    { rateLimit: true }
  ),
  http(
    "Gemini 503 UNAVAILABLE",
    503,
    geminiBody(503, "UNAVAILABLE"),
    "The model is overloaded. Please try again later.",
    TRANSIENT
  ),
  http("gateway 502", 502, undefined, "Bad Gateway", TRANSIENT),
  // AWS API Gateway's own body: a message and no `error` object.
  http(
    "AWS API Gateway 504",
    504,
    (message) => ({ message }),
    "Endpoint request timed out",
    TRANSIENT
  ),
  http("gateway 504", 504, gatewayBody(504), "Gateway Timeout", TRANSIENT),
  event("Anthropic overloaded_error event", "overloaded_error", 529, "Overloaded", TRANSIENT),
  event("Anthropic api_error event", "api_error", 500, "Internal server error", TRANSIENT),
  event(
    "Anthropic rate_limit_error event counting tokens",
    "rate_limit_error",
    429,
    "This request would exceed the rate limit for your organization of 450,000 input tokens per minute.",
    TRANSIENT
  ),
  event(
    "Anthropic rate_limit_error event",
    "rate_limit_error",
    429,
    "Rate limit exceeded",
    TRANSIENT
  ),
  event(
    "Anthropic timeout_error event",
    "timeout_error",
    undefined,
    "Request timed out",
    TRANSIENT
  ),
  event(
    "OpenAI previous_response_not_found event",
    "invalid_request_error",
    404,
    "Previous response with id 'resp_0a1b2c3d' not found.",
    TRANSIENT,
    "previous_response_not_found"
  ),
  // OpenAI Responses `response.failed`: the SDK types it so and reads the status off its code.
  event(
    "OpenAI response.failed server_error",
    "response.failed",
    500,
    "The server had an error while processing your request",
    TRANSIENT,
    "server_error"
  ),
  // OpenAI Responses' `error` event: the SDK keeps its type, `error`, and reads the status off
  // its code, as for a proxy's generic event, but its message holds no body.
  event(
    "OpenAI error event rate_limit_exceeded",
    "error",
    429,
    "Rate limit reached for requests",
    TRANSIENT,
    "rate_limit_exceeded"
  ),
  event(
    "OpenAI response.failed rate_limit_exceeded",
    "response.failed",
    429,
    "Rate limit reached for requests",
    TRANSIENT,
    "rate_limit_exceeded"
  ),
];

/** Documented permanent failures, and the untyped gateway 4xx ("permanent failures never retry"). */
const PERMANENT_SHAPES: readonly FailureShape[] = [
  http(
    "Anthropic 400 invalid_request_error",
    400,
    anthropicBody("invalid_request_error"),
    "messages: field required",
    NEVER
  ),
  // A billing 400 that only its wording tells apart: never retried, config-fixability not judged.
  http(
    "Anthropic 400 workspace spend limit",
    400,
    anthropicBody("invalid_request_error"),
    "You have reached your specified workspace API usage limits.",
    NEVER
  ),
  http(
    "Anthropic 401 authentication_error",
    401,
    anthropicBody("authentication_error"),
    "invalid x-api-key",
    FIXABLE
  ),
  http(
    "Anthropic 402 billing_error",
    402,
    anthropicBody("billing_error"),
    "Your credit balance is too low to access the Anthropic API.",
    FIXABLE
  ),
  // A typed 400 whose words name a full context window, which context recovery reads.
  http(
    "Anthropic 400 prompt is too long",
    400,
    anthropicBody("invalid_request_error"),
    "prompt is too long: 210000 tokens > 200000 maximum",
    NEVER
  ),
  http(
    "Anthropic 400 input is too long",
    400,
    anthropicBody("invalid_request_error"),
    "input is too long for requested model",
    NEVER
  ),
  // Copilot and other OpenAI-compatible APIs count the prompt's tokens against the limit.
  http(
    "OpenAI-compatible 400 prompt token count",
    400,
    openAIBody("invalid_request_error", null),
    "prompt token count of 210000 exceeds the limit of 200000",
    NEVER
  ),
  http(
    "Anthropic 403 permission_error",
    403,
    anthropicBody("permission_error"),
    "Your API key does not have permission to use the specified resource.",
    NEVER
  ),
  http(
    "Anthropic 404 not_found_error",
    404,
    anthropicBody("not_found_error"),
    "model: claude-nope",
    NEVER
  ),
  http(
    "Anthropic 429 enforced_spend_limit_reached",
    429,
    anthropicBody("rate_limit_error", { details: { error_code: "enforced_spend_limit_reached" } }),
    "You have reached your API usage limits.",
    FIXABLE
  ),
  http(
    "Anthropic 500 x-should-retry: false",
    500,
    anthropicBody("api_error"),
    "Internal server error",
    NEVER,
    {
      headers: { "x-should-retry": "false" },
    }
  ),
  http(
    "OpenAI 401 invalid_api_key",
    401,
    openAIBody("invalid_request_error", "invalid_api_key"),
    "Incorrect API key provided",
    FIXABLE
  ),
  // OpenAI types an unknown model as an invalid request and names it in the code.
  http(
    "OpenAI 404 model_not_found",
    404,
    openAIBody("invalid_request_error", "model_not_found"),
    "The model `gpt-nope` does not exist or you do not have access to it.",
    NEVER
  ),
  // OpenAI's Daybreak access programs (docs/config/providers.mdx, "Cyber mode"). Never retried;
  // config-fixability is not judged here.
  ...(
    [
      ["invalid_access_program", 400],
      ["unsupported_access_program", 400],
      ["access_program_not_enabled", 403],
    ] as const
  ).map(([code, status]) =>
    http(
      `OpenAI ${status} ${code}`,
      status,
      openAIBody("invalid_request_error", code),
      `Program rejected (${code}).`,
      NEVER
    )
  ),
  http(
    "OpenAI 403 unsupported country",
    403,
    openAIBody("invalid_request_error", "unsupported_country_region_territory"),
    "Country, region, or territory not supported",
    NEVER
  ),
  http(
    "OpenAI 429 insufficient_quota",
    429,
    openAIBody("insufficient_quota", "insufficient_quota"),
    "You exceeded your current quota",
    FIXABLE
  ),
  ...(
    [
      ["credit_balance_exhausted", "Your organization has no prepaid credits remaining."],
      ["organization_spend_limit_exceeded", "Organization spend limit reached"],
      ["project_spend_limit_exceeded", "Project spend limit reached"],
      ["api_key_spend_limit_exceeded", "Your project API key reached its monthly spend limit."],
      ["organization_usage_limit_exceeded", "Organization usage limit reached"],
    ] as const
  ).map(([code, message]) =>
    http(`OpenAI 429 ${code}`, 429, openAIBody("invalid_request_error", code), message, FIXABLE)
  ),
  http(
    "Gemini 400 INVALID_ARGUMENT",
    400,
    geminiBody(400, "INVALID_ARGUMENT"),
    "Request contains an invalid argument.",
    NEVER
  ),
  http(
    "Gemini 403 PERMISSION_DENIED",
    403,
    geminiBody(403, "PERMISSION_DENIED"),
    "Your project has been denied access. Please contact support.",
    NEVER
  ),
  http("gateway 401", 401, undefined, "Unauthorized", FIXABLE),
  http("gateway 402", 402, gatewayBody(402), "Payment Required", FIXABLE),
  event(
    "Anthropic invalid_request_error event",
    "invalid_request_error",
    400,
    "messages.3: tool_use ids must be unique",
    NEVER
  ),
  event(
    "Anthropic authentication_error event",
    "authentication_error",
    401,
    "invalid x-api-key",
    FIXABLE
  ),
  event(
    "Anthropic permission_error event",
    "permission_error",
    403,
    "Your organization does not have access to this model.",
    NEVER
  ),
  event(
    "Anthropic billing_error event",
    "billing_error",
    400,
    "Your credit balance is too low to access the Anthropic API.",
    FIXABLE
  ),
  event("Anthropic not_found_error event", "not_found_error", 404, "model: claude-nope", NEVER),
  // A spend cap after a 200: only a proxy that passes Anthropic's body through keeps its code.
  event(
    "Anthropic rate_limit_error event enforced_spend_limit_reached",
    "rate_limit_error",
    429,
    "You have reached your API usage limits.",
    FIXABLE,
    undefined,
    { eventFields: { details: { error_code: "enforced_spend_limit_reached" } }, proxyOnly: true }
  ),
  event(
    "OpenAI response.failed insufficient_quota",
    "response.failed",
    429,
    "You exceeded your current quota, please check your plan and billing details.",
    FIXABLE,
    "insufficient_quota"
  ),
  event(
    "OpenAI error event insufficient_quota",
    "error",
    429,
    "You exceeded your current quota",
    FIXABLE,
    "insufficient_quota"
  ),
  // The same failure with the message's first sentence only: its code alone names the billing.
  event(
    "OpenAI response.failed insufficient_quota, short message",
    "response.failed",
    429,
    "You exceeded your current quota",
    FIXABLE,
    "insufficient_quota"
  ),
  // RE1's other half: a gateway 4xx without a provider type.
  http("gateway 400", 400, gatewayBody(400), "Bad Request", UNTYPED),
  http("gateway 403", 403, undefined, "Forbidden", UNTYPED),
  http("gateway 404", 404, gatewayBody(404), "Not Found", UNTYPED),
  http("gateway 404, plain text", 404, undefined, "Not Found", UNTYPED),
  http("gateway 422", 422, gatewayBody(422), "Unprocessable Entity", UNTYPED),
];

// Each route as `buildStreamErrorPayload` reads it: the model string, the route's provider, and
// the resolved SDK model.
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
const GATEWAY_ROUTE = 3;

// Words a provider message may carry that the wording rules read: an API key, tokens, a limit,
// and another failure's body quoted in it (only a proxy's generic event is read for a body).
const NOISE = [
  "",
  " Check the API key you sent.",
  " Count your input tokens.",
  " Stay under the per-minute limit.",
  ' The upstream said {"error":{"type":"overloaded_error"}}',
];
const API_KEY_NOISE = 1;
const TOKENS_NOISE = 2;
const QUOTED_BODY_NOISE = 4;

/**
 * raw: the error as the SDK throws it. cause: inside an Error as its cause. sdk retry: the AI SDK
 * retried it itself and gave up (RetryError), which it does only for a retryable status. proxy:
 * an Anthropic error event that a proxy in front of Anthropic wrapped in a generic one (type
 * `error`, the provider's body in its message), which the SDK gives no status.
 */
const WRAPS = ["raw", "cause", "sdk retry", "proxy"] as const;
const SDK_RETRIED = (status: number | undefined): boolean =>
  status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500);

const RETRY_AFTER_FORMS = [
  "none",
  "seconds",
  "ms",
  "http date",
  "past http date",
  "zero",
  "negative",
  "malformed",
] as const;

// The driver's wall clock while it runs: a whole second, so an HTTP date reads back exactly.
const DRIVER_NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

// ---------------------------------------------------------------------------------------------
// Failure histories: "transient failures retry" and "permanent failures never retry" share the
// grammar, the plan and the driver.
// ---------------------------------------------------------------------------------------------

interface FailureHistory {
  shape: number;
  route: number;
  noise: number;
  wrap: number;
  /** x-should-retry on an HTTP failure: 0 none, 1 the shape's opposite ("true" or "false"). */
  header: number;
  retryAfter: number;
  seconds: number;
  /** A 429's body: 0 the route's SDK parsed it, 1 it could not (another provider's shape). */
  body: number;
}

interface FailurePlan {
  shape: FailureShape;
  route: (typeof ROUTES)[number];
  routeIndex: number;
  message: string;
  noise: number;
  wrap: (typeof WRAPS)[number];
  headers: Readonly<Record<string, string>>;
  /** The Retry-After the response carries, in ms, or null. */
  retryAfterMs: number | null;
  retryAfterForm: (typeof RETRY_AFTER_FORMS)[number];
  /** The SDK could not parse the body: the error has the status text and the raw body only. */
  unparsedBody: boolean;
}

const failureHistory = (shapes: readonly FailureShape[]): fc.Arbitrary<FailureHistory> =>
  fc.record({
    shape: fc.nat({ max: shapes.length - 1 }),
    route: fc.nat({ max: ROUTES.length - 1 }),
    noise: fc.nat({ max: NOISE.length - 1 }),
    wrap: fc.nat({ max: WRAPS.length - 1 }),
    header: fc.nat({ max: 1 }),
    retryAfter: fc.nat({ max: RETRY_AFTER_FORMS.length - 1 }),
    seconds: fc.integer({ min: 5, max: 120 }),
    body: fc.nat({ max: 1 }),
  });

/**
 * The plan of a failure history. Legality: the SDK retries only a retryable HTTP status, a stream
 * event has no headers, only a rate limit carries a Retry-After, a transient failure may say
 * `x-should-retry: true` and a permanent one `false` (the opposite would change its documented
 * class), an untyped gateway 4xx has neither noise nor `x-should-retry` (no rule decides
 * what either does to it), a code that only a proxy keeps comes wrapped by one, and only a 429's
 * body may be one the SDK could not parse (createJsonErrorResponseHandler then keeps the raw body
 * and the status text, and no data).
 */
function resolveFailure(shapes: readonly FailureShape[], history: FailureHistory): FailurePlan {
  const shape = shapes[history.shape];
  const isHttp = shape.wire === "http";
  const drawn = WRAPS[history.wrap];
  const legal =
    drawn === "sdk retry"
      ? isHttp && SDK_RETRIED(shape.status)
      : drawn !== "proxy" || (!isHttp && shape.name.startsWith("Anthropic"));
  const wrap = shape.proxyOnly === true ? "proxy" : legal ? drawn : "raw";
  const noise =
    shape.doc.kind === "untyped 4xx" || (shape.wordsOnly === true && history.noise === TOKENS_NOISE)
      ? 0
      : history.noise;
  const shouldRetry = shape.doc.kind === "transient" ? "true" : "false";
  const headers: Record<string, string> = { ...shape.headers };
  if (isHttp && history.header === 1 && shape.doc.kind !== "untyped 4xx")
    headers["x-should-retry"] = shouldRetry;
  const retryAfterForm = shape.rateLimit === true ? RETRY_AFTER_FORMS[history.retryAfter] : "none";
  const seconds = history.seconds;
  let retryAfterMs: number | null = null;
  if (retryAfterForm === "seconds") {
    headers["retry-after"] = String(seconds);
    retryAfterMs = seconds * 1000;
  } else if (retryAfterForm === "ms") {
    headers["retry-after-ms"] = String(seconds * 1000 + 250);
    retryAfterMs = seconds * 1000 + 250;
  } else if (retryAfterForm === "http date") {
    headers["retry-after"] = new Date(DRIVER_NOW + seconds * 1000).toUTCString();
    retryAfterMs = seconds * 1000;
  } else if (retryAfterForm === "past http date") {
    // A date in the past (a clock behind the provider's) is no Retry-After: the backoff decides.
    headers["retry-after"] = new Date(DRIVER_NOW - seconds * 1000).toUTCString();
  } else if (retryAfterForm === "zero") {
    headers["retry-after"] = "0";
    retryAfterMs = 0;
  } else if (retryAfterForm === "negative") {
    headers["retry-after"] = String(-seconds);
  } else if (retryAfterForm === "malformed") {
    headers["retry-after"] = "soon";
  }
  return {
    shape,
    route: ROUTES[history.route],
    routeIndex: history.route,
    message: shape.message + NOISE[noise],
    noise,
    wrap,
    headers,
    retryAfterMs,
    retryAfterForm,
    unparsedBody: isHttp && shape.status === 429 && shape.body !== undefined && history.body === 1,
  };
}

/** The failure as the AI SDK raises it. */
function failureError(plan: FailurePlan): Error {
  const { shape, message } = plan;
  let error: Error;
  if (plan.wrap === "proxy") {
    const body = JSON.stringify({
      type: "error",
      error: { type: shape.eventType, message, ...shape.eventFields },
    });
    const wrapped = `unknown stream error: received error while streaming: ${body}`;
    error = new StreamProviderError({
      message: wrapped,
      type: "error",
      data: { type: "error", message: wrapped },
    });
  } else if (shape.wire === "event") {
    error = new StreamProviderError({
      message,
      type: shape.eventType,
      ...(shape.eventCode !== undefined ? { code: shape.eventCode } : {}),
      ...(shape.status !== undefined ? { statusCode: shape.status } : {}),
      data: { type: "error", error: { type: shape.eventType, code: shape.eventCode, message } },
    });
  } else {
    const body = shape.body?.(message);
    const parsed = body !== undefined && !plan.unparsedBody;
    error = new APICallError({
      message: plan.unparsedBody ? "Too Many Requests" : message,
      url: "https://api.provider.test/v1/messages",
      requestBodyValues: {},
      statusCode: shape.status,
      responseHeaders: { "content-type": "application/json", ...plan.headers },
      responseBody: body === undefined ? message : JSON.stringify(body),
      ...(parsed ? { data: body } : {}),
    });
  }
  if (plan.wrap === "cause") return new Error("The stream failed.", { cause: error });
  if (plan.wrap === "sdk retry")
    return new RetryError({
      message: `Failed after 3 attempts. Last error: ${message}`,
      reason: "maxRetriesExceeded",
      errors: [error, error, error],
    });
  return error;
}

/** The fields of a stream `buildStreamErrorPayload` reads. */
function streamInfoFor(route: FailurePlan["route"]): WorkspaceStreamInfo {
  return {
    messageId: "oracle-message",
    model: route.model,
    initialMetadata: { routeProvider: route.routeProvider },
    request: {
      model: { provider: route.sdk, modelId: "oracle-model", specificationVersion: "v3" },
    },
  } as unknown as WorkspaceStreamInfo;
}

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** A retry status event as data: the wall-clock stamp is left out. */
function eventData(retryEvent: RetryStatusEvent): Record<string, unknown> {
  if (retryEvent.type === "auto-retry-scheduled")
    return { type: retryEvent.type, attempt: retryEvent.attempt, delayMs: retryEvent.delayMs };
  return { ...retryEvent };
}

/**
 * Builds the failure, classifies it the way a failed stream does, and hands the type to a fresh
 * RetryManager as AgentSession does (`streamErrorRetryFailure`: the Retry-After only for a
 * rate_limit). Date.now is pinned so an HTTP-date Retry-After reads back exactly.
 */
function driveFailure(
  plan: FailurePlan,
  observe: (checkpoint: string, value: unknown) => void
): void {
  const wallClock = Date.now;
  Date.now = () => DRIVER_NOW;
  const events: RetryStatusEvent[] = [];
  const retries = new RetryManager(
    "oracle-retry-classes",
    () => Promise.resolve(),
    (retryEvent) => events.push(retryEvent)
  );
  try {
    const payload = attempt(() => {
      const built = buildStreamErrorPayload(streamInfoFor(plan.route), failureError(plan));
      return { errorType: built.errorType, retryAfterMs: built.retryAfterMs ?? null };
    });
    observe("payload", payload);
    if ("threw" in payload) return;
    const { errorType, retryAfterMs } = payload.returned;
    const handled = attempt(() =>
      retries.handleStreamFailure({
        type: errorType,
        message: plan.message,
        ...(errorType === "rate_limit" && retryAfterMs != null ? { retryAfterMs } : {}),
      })
    );
    observe("retry manager", {
      threw: "threw" in handled ? handled.threw : null,
      events: events.map(eventData),
    });
    observe("config fixable", isProviderConfigFixableError(errorType));
    observe("consecutive limit", getConsecutiveAutoRetryLimit(errorType) ?? null);
  } finally {
    retries.dispose();
    Date.now = wallClock;
  }
}

/** The observation at `checkpoint`. */
function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

interface RetryVerdict {
  threw: string | null;
  events: readonly { type: string; delayMs?: number; reason?: string }[];
}

/** What RetryManager did with the failure's type, or the verdict when the driver saw no type. */
function retryVerdictOf(
  observations: readonly Observation[],
  law: string
): { verdict: RetryVerdict; errorType: string } | { failed: Verdict } {
  const payload = observed(observations, "payload") as Outcome<{ errorType: string }> | undefined;
  if (payload === undefined)
    return { failed: violation("payload", "the driver recorded no payload", law) };
  if ("threw" in payload)
    return { failed: violation("payload", `buildStreamErrorPayload threw ${payload.threw}`, law) };
  const verdict = observed(observations, "retry manager") as RetryVerdict;
  if (verdict.threw !== null)
    return {
      failed: violation("retry manager", `handleStreamFailure threw ${verdict.threw}`, law),
    };
  return { verdict, errorType: payload.returned.errorType };
}

const firstEvent = (verdict: RetryVerdict) => verdict.events[0]?.type ?? "no event";

const failureReached = (plan: FailurePlan): string[] => [
  ...(plan.shape.wire === "event" ? ["stream error event"] : []),
  ...(plan.wrap === "sdk retry" ? ["retried by the SDK first"] : []),
  ...(plan.wrap === "cause" ? ["wrapped as a cause"] : []),
  ...(plan.wrap === "proxy" ? ["wrapped by a proxy"] : []),
  ...(plan.noise === API_KEY_NOISE ? ["an API key in the message"] : []),
  ...(plan.noise === QUOTED_BODY_NOISE ? ["a body quoted in the message"] : []),
  ...(plan.unparsedBody ? ["a body the SDK could not parse"] : []),
  ...(plan.routeIndex === GATEWAY_ROUTE ? ["gateway route"] : []),
  ...(plan.headers["x-should-retry"] === "false" ? ["x-should-retry: false"] : []),
];

/** Every state `failureReached` reports. */
const FAILURE_STATES = [
  "stream error event",
  "retried by the SDK first",
  "wrapped as a cause",
  "wrapped by a proxy",
  "an API key in the message",
  "a body quoted in the message",
  "a body the SDK could not parse",
  "gateway route",
  "x-should-retry: false",
] as const;
/** The `failureReached` states a property counts but does not need. */
const measuredBesides = (states: readonly string[]): string[] =>
  FAILURE_STATES.filter((state) => !states.includes(state));

// ---------------------------------------------------------------------------------------------
// "transient failures retry"
// ---------------------------------------------------------------------------------------------

const transientHistory = failureHistory(TRANSIENT_SHAPES);
const transientShape = (name: string): number =>
  TRANSIENT_SHAPES.findIndex((shape) => shape.name === name);

oracleProperty({
  id: "retry-classes-transient-failures-retry",
  owns: [
    "src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure",
    "src/common/utils/errors/classify429Capacity.ts#classify429Capacity",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableStreamError",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableSendError",
    "src/node/services/retryManager.ts#RetryManager.exceedsConsecutiveRetryLimit",
    "src/node/services/retryManager.ts#RetryManager.hasExhaustedRetryLimit",
    "src/common/utils/messages/retryState.ts#calculateRetryDelay",
  ],
  law: {
    statement:
      "For every documented transient failure (408, 409, a 429 without a billing code, a 500 without x-should-retry: false, 502, 503, 504, 529; the stream events overloaded_error, api_error, rate_limit_error and timeout_error; OpenAI rate_limit_exceeded, slow_down, server_is_overloaded and previous_response_not_found; Gemini RESOURCE_EXHAUSTED, UNAVAILABLE and DEADLINE_EXCEEDED), on any route, raw, as a cause, after the SDK's own retries or (an Anthropic event) wrapped by a proxy in a generic error event, and whatever its message says, the type buildStreamErrorPayload gives it is one RetryManager schedules a retry for, and for a 429 that retry comes no sooner than its Retry-After (seconds, milliseconds or an HTTP date, where a date in the past asks for no wait).",
    authority: `${DOCS_AUTHORITY} src/common/orpc/schemas/errors.ts: "rate_limit", // 429 rate limiting. streamErrors.ts buildStreamErrorPayload: "Xum's auto-retry must not come back sooner than the provider asked". ${DECISION}`,
    limits:
      "Failures known only by their wording (transport errors, a gateway that rewrites the body) are not judged. A Retry-After on a status other than 429, or past MAX_RETRY_AFTER_DELAY_MS (retryState.ts), is not judged, nor the backoff.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: transientHistory,
    runs: 200,
    fixedSeeds: [1],
    states: [
      "stream error event",
      "a rate limit event counting tokens",
      "Retry-After in seconds",
      "Retry-After in ms",
      "Retry-After as an HTTP date",
      "Retry-After in the past",
      "retried by the SDK first",
      "wrapped as a cause",
      "wrapped by a proxy",
      "an API key in the message",
      "a body the SDK could not parse",
      "gateway route",
    ],
    measured: ["x-should-retry: false", "a body quoted in the message"],
    constructed: [
      {
        name: "a rate limit event counting tokens",
        enters: ["stream error event", "a rate limit event counting tokens"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic rate_limit_error event counting tokens"),
          noise: 0,
          wrap: 0,
        }),
      },
      ...(["seconds", "ms", "http date"] as const).map((form) => ({
        name: `a 429 with Retry-After in ${form}`,
        enters: [form === "http date" ? "Retry-After as an HTTP date" : `Retry-After in ${form}`],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("OpenAI 429 rate_limit_exceeded"),
          retryAfter: RETRY_AFTER_FORMS.indexOf(form),
          seconds: 30,
        }),
      })),
      {
        name: "a 429 with a Retry-After in the past",
        enters: ["Retry-After in the past"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Gemini 429 RESOURCE_EXHAUSTED"),
          retryAfter: RETRY_AFTER_FORMS.indexOf("past http date"),
        }),
      },
      ...(
        [
          "Anthropic overloaded_error event",
          "Anthropic rate_limit_error event counting tokens",
          "Anthropic timeout_error event",
        ] as const
      ).map((name) => ({
        name: `a proxy-wrapped ${name}`,
        enters: ["stream error event", "wrapped by a proxy"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape(name),
          wrap: WRAPS.indexOf("proxy"),
        }),
      })),
      {
        name: "an OpenAI response.failed server error that counts tokens",
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("OpenAI response.failed server_error"),
          noise: NOISE.indexOf(" Count your input tokens."),
        }),
      },
      {
        name: "a 429 the SDK retried, with a Retry-After",
        enters: ["retried by the SDK first", "Retry-After in seconds"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic 429 rate_limit_error"),
          wrap: WRAPS.indexOf("sdk retry"),
          retryAfter: RETRY_AFTER_FORMS.indexOf("seconds"),
          seconds: 45,
        }),
      },
      {
        name: "an overload as a cause",
        enters: ["wrapped as a cause"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic 529 overloaded_error"),
          wrap: WRAPS.indexOf("cause"),
        }),
      },
      {
        name: "a 429 whose message names an API key",
        enters: ["an API key in the message"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Gemini 429 RESOURCE_EXHAUSTED"),
          noise: API_KEY_NOISE,
        }),
      },
      {
        name: "a 408 whose message names an API key",
        enters: ["an API key in the message"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic 408 timeout_error"),
          noise: API_KEY_NOISE,
          wrap: 0,
        }),
      },
      {
        name: "an overload event on a gateway route",
        enters: ["stream error event", "gateway route"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic overloaded_error event"),
          route: GATEWAY_ROUTE,
        }),
      },
      {
        name: "a timeout event with no status",
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("Anthropic timeout_error event"),
        }),
      },
      {
        name: "a lost previous response event",
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("OpenAI previous_response_not_found event"),
        }),
      },
      {
        name: "an OpenAI Responses error event",
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("OpenAI error event rate_limit_exceeded"),
        }),
      },
      {
        name: "a rate limit whose body the SDK could not parse",
        enters: ["a body the SDK could not parse", "Retry-After in seconds"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: transientShape("OpenAI 429 rate_limit_exceeded"),
          wrap: 0,
          body: 1,
          retryAfter: RETRY_AFTER_FORMS.indexOf("seconds"),
        }),
      },
    ],
  },
  resolve: (history) => resolveFailure(TRANSIENT_SHAPES, history),
  reached: (plan) => [
    ...failureReached(plan),
    ...(plan.shape.name === "Anthropic rate_limit_error event counting tokens"
      ? ["a rate limit event counting tokens"]
      : []),
    ...(plan.retryAfterForm === "seconds" ? ["Retry-After in seconds"] : []),
    ...(plan.retryAfterForm === "ms" ? ["Retry-After in ms"] : []),
    ...(plan.retryAfterForm === "http date" ? ["Retry-After as an HTTP date"] : []),
    ...(plan.retryAfterForm === "past http date" ? ["Retry-After in the past"] : []),
  ],
  // The model: the retry is owed, no sooner than the Retry-After the response carries.
  model: (plan) => ({ minDelayMs: plan.retryAfterMs ?? 0 }),
  driver: driveFailure,
  check: (_plan, observations, expected) => {
    const law = "transient failures retry";
    const result = retryVerdictOf(observations, law);
    if ("failed" in result) return result.failed;
    const scheduled = result.verdict.events[0];
    if (scheduled?.type !== "auto-retry-scheduled")
      return violation(
        "retry manager",
        `type ${result.errorType}: RetryManager answered ${firstEvent(result.verdict)}, not a scheduled retry`,
        law
      );
    // A delay that is no number is no wait at all: NaN is never at least the floor.
    if (!((scheduled.delayMs ?? Number.NaN) >= expected.minDelayMs))
      return violation(
        "retry manager",
        `the retry comes after ${scheduled.delayMs} ms, before the provider's Retry-After of ${expected.minDelayMs} ms`,
        law
      );
    return pass;
  },
  calibrations: [
    {
      name: "a rate limit event classed as quota",
      law: "transient failures retry",
      history: { constructed: "a rate limit event counting tokens" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "retry manager"
            ? {
                ...observation,
                value: { threw: null, events: [{ type: "auto-retry-abandoned", reason: "quota" }] },
              }
            : observation
        ),
    },
    {
      name: "a retry that ignores the Retry-After",
      law: "transient failures retry",
      history: { constructed: "a 429 with Retry-After in http date" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "retry manager"
            ? {
                ...observation,
                value: {
                  threw: null,
                  events: [{ type: "auto-retry-scheduled", attempt: 1, delayMs: 2000 }],
                },
              }
            : observation
        ),
    },
    {
      name: "a retry whose delay is no number",
      law: "transient failures retry",
      history: { constructed: "a 429 with Retry-After in seconds" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "retry manager"
            ? {
                ...observation,
                value: {
                  threw: null,
                  events: [{ type: "auto-retry-scheduled", attempt: 1, delayMs: Number.NaN }],
                },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "permanent failures never retry"
// ---------------------------------------------------------------------------------------------

const permanentHistory = failureHistory(PERMANENT_SHAPES);
const permanentShape = (name: string): number =>
  PERMANENT_SHAPES.findIndex((shape) => shape.name === name);
// The untyped gateway 4xx keep the bound of `api`, their class before the decision.
const UNTYPED_4XX_LIMIT = 10;

oracleProperty({
  id: "retry-classes-permanent-failures-never-retry",
  owns: [
    "src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure",
    "src/common/utils/errors/classify429Capacity.ts#classify429Capacity",
    "src/node/services/utils/sendMessageError.ts#coerceStreamErrorTypeForMessage",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableStreamError",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableSendError",
    "src/common/utils/messages/retryEligibility.ts#getConsecutiveAutoRetryLimit",
    "src/common/utils/messages/retryEligibility.ts#isProviderConfigFixableError",
    "src/node/services/retryManager.ts#RetryManager.exceedsConsecutiveRetryLimit",
    "src/node/services/retryManager.ts#RetryManager.hasExhaustedRetryLimit",
    "src/common/utils/messages/retryState.ts#calculateRetryDelay",
  ],
  law: {
    statement:
      "For every documented permanent failure (a 401, a 402, a typed 4xx: invalid_request_error, permission_error, PERMISSION_DENIED, INVALID_ARGUMENT or another documented 403; a 404 not_found_error; a 429 with a documented billing or spend code; a 500 with x-should-retry: false), as an HTTP response or a stream event, on any route, raw, as a cause, after the SDK's own retries or (an Anthropic event) wrapped by a proxy in a generic error event, and whatever its message says, RetryManager abandons at the first failure, and a billing or credential failure (401, 402, a billing code, billing_error, authentication_error) gets a provider config-fixable type. For every untyped gateway 4xx, the first failure schedules a retry and its type allows 10 in a row.",
    authority: `${DOCS_AUTHORITY} retryEligibility.ts PROVIDER_CONFIG_FIXABLE_STREAM_ERRORS: "Error types that should NOT be auto-retried because they require user action". ${DECISION}`,
    limits:
      "A billing failure that only its wording tells apart (Anthropic's spend-limit 400) is judged as never retried, not as config-fixable. An untyped gateway 4xx with a message the wording rules read (an API key, a model, a context) or with x-should-retry is not generated, and x-should-retry: false decides only a 5xx here (every other failure that carries it is permanent already). A 403 or 404 that a gateway rewrites is not judged.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: permanentHistory,
    runs: 200,
    fixedSeeds: [1],
    states: [
      "a billing code on a 429",
      "x-should-retry: false",
      "a typed 4xx",
      "an untyped gateway 4xx",
      "stream error event",
      "a billing stream event",
      "retried by the SDK first",
      "wrapped as a cause",
      "wrapped by a proxy",
      "an API key in the message",
      "a body quoted in the message",
      "a body the SDK could not parse",
    ],
    measured: ["gateway route"],
    constructed: [
      {
        name: "Anthropic's spend cap 429",
        enters: ["a billing code on a 429"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic 429 enforced_spend_limit_reached"),
          noise: 0,
        }),
      },
      ...(
        [
          "credit_balance_exhausted",
          "organization_spend_limit_exceeded",
          "project_spend_limit_exceeded",
          "api_key_spend_limit_exceeded",
          "organization_usage_limit_exceeded",
        ] as const
      ).map((code) => ({
        name: `OpenAI's ${code} 429`,
        enters: ["a billing code on a 429"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape(`OpenAI 429 ${code}`),
          noise: 0,
        }),
      })),
      {
        name: "a spend cap the SDK retried",
        enters: ["a billing code on a 429", "retried by the SDK first"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("OpenAI 429 organization_spend_limit_exceeded"),
          wrap: WRAPS.indexOf("sdk retry"),
        }),
      },
      {
        name: "a 500 that says not to retry",
        enters: ["x-should-retry: false"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic 500 x-should-retry: false"),
        }),
      },
      {
        name: "a 500 that says not to retry, after the SDK's retries",
        enters: ["x-should-retry: false", "retried by the SDK first"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic 500 x-should-retry: false"),
          wrap: WRAPS.indexOf("sdk retry"),
        }),
      },
      ...(
        [
          "Anthropic 400 invalid_request_error",
          "Anthropic 400 prompt is too long",
          "Anthropic 400 input is too long",
          "OpenAI-compatible 400 prompt token count",
          "Gemini 403 PERMISSION_DENIED",
          "OpenAI 403 unsupported country",
          "OpenAI 404 model_not_found",
          "OpenAI 400 invalid_access_program",
          "OpenAI 400 unsupported_access_program",
          "OpenAI 403 access_program_not_enabled",
        ] as const
      ).map((name) => ({
        name: `a typed 4xx: ${name}`,
        enters: ["a typed 4xx"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape(name),
          noise: 0,
        }),
      })),
      {
        name: "a typed 400 as a cause",
        enters: ["a typed 4xx", "wrapped as a cause"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Gemini 400 INVALID_ARGUMENT"),
          wrap: WRAPS.indexOf("cause"),
        }),
      },
      ...(
        [
          "gateway 400",
          "gateway 403",
          "gateway 404",
          "gateway 404, plain text",
          "gateway 422",
        ] as const
      ).map((name) => ({
        name: `an untyped ${name}`,
        enters: ["an untyped gateway 4xx"],
        build: (base: FailureHistory): FailureHistory => ({ ...base, shape: permanentShape(name) }),
      })),
      ...(
        [
          "Anthropic invalid_request_error event",
          "Anthropic permission_error event",
          "Anthropic not_found_error event",
        ] as const
      ).map((name) => ({
        name: `a permanent stream event: ${name}`,
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape(name),
          noise: 0,
        }),
      })),
      ...(
        [
          "Anthropic billing_error event",
          "Anthropic permission_error event",
          "Anthropic authentication_error event",
          "Anthropic invalid_request_error event",
          "Anthropic not_found_error event",
        ] as const
      ).map((name) => ({
        name: `a proxy-wrapped ${name}`,
        enters: ["stream error event", "wrapped by a proxy"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape(name),
          wrap: WRAPS.indexOf("proxy"),
        }),
      })),
      {
        name: "an OpenAI insufficient_quota event",
        enters: ["stream error event", "a billing code on a 429"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("OpenAI response.failed insufficient_quota"),
          noise: 0,
        }),
      },
      {
        name: "a billing stream event",
        enters: ["stream error event", "a billing stream event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic billing_error event"),
          noise: 0,
        }),
      },
      {
        name: "a typed 400 whose message names an API key",
        enters: ["a typed 4xx", "an API key in the message"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic 400 invalid_request_error"),
          noise: API_KEY_NOISE,
        }),
      },
      // Where a billing code lives: only in the raw body, only in the event's code, or only in
      // the message of a proxy's wrapper.
      {
        name: "a spend cap whose body the SDK could not parse",
        enters: ["a billing code on a 429", "a body the SDK could not parse"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("OpenAI 429 credit_balance_exhausted"),
          wrap: 0,
          body: 1,
        }),
      },
      {
        name: "an OpenAI insufficient_quota event with a short message",
        enters: ["stream error event", "a billing code on a 429"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("OpenAI response.failed insufficient_quota, short message"),
          noise: 0,
        }),
      },
      {
        name: "a spend-cap event a proxy passed through",
        enters: ["stream error event", "wrapped by a proxy", "a billing code on a 429"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic rate_limit_error event enforced_spend_limit_reached"),
          noise: 0,
        }),
      },
      {
        name: "a typed event whose message quotes another body",
        enters: ["stream error event", "a body quoted in the message"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: permanentShape("Anthropic invalid_request_error event"),
          noise: QUOTED_BODY_NOISE,
          wrap: 0,
        }),
      },
    ],
  },
  resolve: (history) => resolveFailure(PERMANENT_SHAPES, history),
  reached: (plan) => [
    ...failureReached(plan),
    ...(plan.shape.status === 429 ? ["a billing code on a 429"] : []),
    ...(plan.shape.doc.kind === "untyped 4xx" ? ["an untyped gateway 4xx"] : []),
    ...(plan.shape.wire === "http" &&
    plan.shape.body !== undefined &&
    [400, 403, 404].includes(plan.shape.status ?? 0) &&
    plan.shape.doc.kind === "permanent"
      ? ["a typed 4xx"]
      : []),
    ...(plan.shape.name === "Anthropic billing_error event" ? ["a billing stream event"] : []),
  ],
  // The model: the documented class of the failure.
  model: (plan) => plan.shape.doc,
  driver: driveFailure,
  check: (_plan, observations, doc) => {
    const law = "permanent failures never retry";
    const result = retryVerdictOf(observations, law);
    if ("failed" in result) return result.failed;
    const answer = firstEvent(result.verdict);
    if (doc.kind === "untyped 4xx") {
      if (answer !== "auto-retry-scheduled")
        return violation(
          "retry manager",
          `an untyped gateway 4xx got ${result.errorType}, and RetryManager answered ${answer}, not a scheduled retry`,
          law
        );
      const limit = observed(observations, "consecutive limit");
      return limit === UNTYPED_4XX_LIMIT
        ? pass
        : violation(
            "consecutive limit",
            `an untyped gateway 4xx got ${result.errorType}, whose limit is ${String(limit)}, not ${UNTYPED_4XX_LIMIT}`,
            law
          );
    }
    if (doc.kind !== "permanent") return pass;
    if (answer !== "auto-retry-abandoned")
      return violation(
        "retry manager",
        `type ${result.errorType}: RetryManager answered ${answer} to the first failure, not an abandon`,
        law
      );
    if (doc.configFixable && observed(observations, "config fixable") !== true)
      return violation(
        "config fixable",
        `a billing or credential failure got ${result.errorType}, which is not provider config-fixable`,
        law
      );
    return pass;
  },
  calibrations: [
    {
      name: "a spend cap classed as a rate limit",
      law: "permanent failures never retry",
      history: { constructed: "Anthropic's spend cap 429" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "retry manager"
            ? {
                ...observation,
                value: {
                  threw: null,
                  events: [{ type: "auto-retry-scheduled", attempt: 1, delayMs: 2000 }],
                },
              }
            : observation
        ),
    },
    {
      name: "a spend cap that is not config-fixable",
      law: "permanent failures never retry",
      history: { constructed: "Anthropic's spend cap 429" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "config fixable"
            ? { ...observation, value: false }
            : observation
        ),
    },
    {
      name: "an untyped gateway 400 never retried",
      law: "permanent failures never retry",
      history: { constructed: "an untyped gateway 400" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "retry manager"
            ? {
                ...observation,
                value: { threw: null, events: [{ type: "auto-retry-abandoned", reason: "api" }] },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "bounded types stay bounded": runs of failures through one RetryManager.
// ---------------------------------------------------------------------------------------------

/**
 * Each type a run can fail with, and its limit k: a number, 0 for a type that is never retried, or
 * null for no limit. Sources: retryEligibility.ts CONSECUTIVE_AUTO_RETRY_LIMITS (request_too_large
 * 1: "The retry is smaller"; api 10: "Bounded so one cannot retry for hours"), the never-retried
 * lists' comments (each says why a retry fails the same way), and getConsecutiveAutoRetryLimit's
 * "undefined for no limit". `__proto__` and `constructor` stand for any other string.
 */
const RUN_TYPES: readonly { type: string; k: number | null }[] = [
  { type: "api", k: 10 },
  { type: "request_too_large", k: 1 },
  { type: "rate_limit", k: null },
  { type: "server_error", k: null },
  { type: "network", k: null },
  { type: "unknown", k: null },
  { type: "retry_failed", k: null },
  { type: "stream_truncated", k: null },
  { type: "runtime_start_failed", k: null },
  { type: "constructor", k: null },
  { type: "__proto__", k: null },
  // Never retried: the user must change something first.
  { type: "authentication", k: 0 },
  { type: "quota", k: 0 },
  { type: "model_not_found", k: 0 },
  { type: "context_exceeded", k: 0 },
  { type: "context_budget_blocked", k: 0 },
  { type: "aborted", k: 0 },
  { type: "runtime_not_ready", k: 0 },
  { type: "model_refusal", k: 0 },
  { type: "agent_resolution", k: 0 },
  { type: "reasoning_rejected", k: 0 },
  { type: "session_tape_replay", k: 0 },
  { type: "plugin_blocked", k: 0 },
  // Send failures of resumeStream, which reach RetryManager under their own types.
  { type: "api_key_not_found", k: 0 },
  { type: "oauth_not_connected", k: 0 },
  { type: "provider_disabled", k: 0 },
  { type: "provider_not_supported", k: 0 },
  { type: "model_not_available", k: 0 },
  { type: "invalid_model_string", k: 0 },
  { type: "incompatible_workspace", k: 0 },
  { type: "task_checkout_unsanitized", k: 0 },
  { type: "context_budget_exceeded", k: 0 },
  { type: "plan_review_feedback_edit_blocked", k: 0 },
];
const runType = (type: string): number => RUN_TYPES.findIndex((entry) => entry.type === type);
const API = runType("api");
const REQUEST_TOO_LARGE = runType("request_too_large");
const MAX_FAILURES = 12;

const END = ["none", "success", "restart"] as const;
interface Segment {
  type: number;
  failures: number;
  /** The failure reported twice before its retry runs, or -1. */
  repeat: number;
  /** The failure whose retry sends no request (the session was busy), or -1. */
  deferred: number;
  end: number;
}
interface RunHistory {
  force: boolean;
  segments: Segment[];
}

type RunStep =
  | { kind: "report"; type: string; deferred: boolean; repeat: boolean }
  | { kind: "fire" }
  | { kind: "success" }
  | { kind: "restart"; type: string };
interface RunPlan {
  force: boolean;
  steps: RunStep[];
}

// Weighted to the bounded types, whose limits a run must reach.
const segment: fc.Arbitrary<Segment> = fc.record({
  type: fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom(API, REQUEST_TOO_LARGE) },
    { weight: 2, arbitrary: fc.nat({ max: RUN_TYPES.length - 1 }) }
  ),
  failures: fc.integer({ min: 1, max: MAX_FAILURES }),
  repeat: fc.integer({ min: -1, max: MAX_FAILURES - 1 }),
  deferred: fc.integer({ min: -1, max: MAX_FAILURES - 1 }),
  end: fc.nat({ max: END.length - 1 }),
});
const runHistory: fc.Arbitrary<RunHistory> = fc.record({
  force: fc.oneof(
    { weight: 6, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) }
  ),
  segments: fc.array(segment, { minLength: 1, maxLength: 4 }),
});

/**
 * The plan of a run history. Each failure's retry runs before the next failure, except for a
 * repeated report, which arrives while the retry still sleeps. Legality: a deferred retry needs a
 * retry that ran, so it sits only on one of a segment's first k failures; a segment that ends
 * with neither a success nor a restart is followed by another type (a run that goes on is one
 * longer segment).
 */
function resolveRuns(history: RunHistory): RunPlan {
  const steps: RunStep[] = [];
  history.segments.forEach((part, index) => {
    const { type, k } = RUN_TYPES[part.type];
    const retried = history.force || k === null ? part.failures : Math.min(k, part.failures);
    for (let failure = 0; failure < part.failures; failure++) {
      steps.push({ kind: "report", type, deferred: false, repeat: false });
      if (failure === part.repeat)
        steps.push({ kind: "report", type, deferred: false, repeat: true });
      steps.push({ kind: "fire" });
      if (failure === part.deferred && failure < retried) {
        steps.push({ kind: "report", type: "unknown", deferred: true, repeat: false });
        steps.push({ kind: "fire" });
      }
    }
    const next = history.segments[index + 1];
    const end = END[part.end] === "none" && next?.type === part.type ? "success" : END[part.end];
    if (end === "success") steps.push({ kind: "success" });
    if (end === "restart") steps.push({ kind: "restart", type });
  });
  return { force: history.force, steps };
}

// The types with a limit above 0, whose exhausted flag every step reads.
const BOUNDED_TYPES = ["api", "request_too_large"] as const;

interface StepExpectation {
  /** report: RetryManager's answer; fire: the retries that start. */
  answer?: "auto-retry-scheduled" | "auto-retry-abandoned";
  starts?: number;
  exhausted?: boolean;
  limit?: number | null;
  /** restart: the startup abandon check must honor the marker the session saved. */
  honored?: true;
  /** Every step: hasExhaustedRetryLimit of each bounded type, after the step. */
  bounded: Record<(typeof BOUNDED_TYPES)[number], boolean>;
}

/**
 * The model: a run is the type of the last counted failure and how many of that type came in a
 * row. A failure of the run's type counts one more, another type starts a run of one, a success or
 * a restart ends the run, and a deferred retry or a repeat of a failure whose retry still sleeps
 * changes nothing. The failure past the type's k abandons; a never-retried type's k is 0.
 */
function expectRuns(plan: RunPlan): StepExpectation[] {
  const limitOf = (type: string): number | null => {
    if (plan.force) return null;
    const k = RUN_TYPES.find((entry) => entry.type === type)?.k;
    return k === undefined ? null : k;
  };
  const boundOf = (type: string): number | null => {
    const k = limitOf(type);
    return k !== null && k > 0 ? k : null;
  };
  let run: { type: string; count: number } | null = null;
  let retryPending = false;
  const exhaustedOf = (type: string): boolean => {
    const bound = boundOf(type);
    return bound !== null && run?.type === type && run.count > bound;
  };
  const bounded = () => ({
    api: exhaustedOf("api"),
    request_too_large: exhaustedOf("request_too_large"),
  });
  return plan.steps.map((step): StepExpectation => {
    if (step.kind === "fire") {
      const starts = retryPending ? 1 : 0;
      retryPending = false;
      return { starts, bounded: bounded() };
    }
    if (step.kind === "success") {
      run = null;
      retryPending = false;
      return { bounded: bounded() };
    }
    if (step.kind === "restart") {
      const k = limitOf(step.type);
      const usedUp = k === 0 || (k !== null && run?.type === step.type && run.count > k);
      const owed = { exhausted: exhaustedOf(step.type), bounded: bounded() };
      run = null;
      retryPending = false;
      return usedUp ? { ...owed, honored: true } : owed;
    }
    const k = step.deferred ? null : limitOf(step.type);
    const repeatsPending = step.repeat && retryPending;
    if (!step.deferred && !repeatsPending) {
      run =
        run?.type === step.type
          ? { type: step.type, count: run.count + 1 }
          : { type: step.type, count: 1 };
    }
    const count = run?.type === step.type ? run.count : 0;
    const retries = k === null || (k > 0 && count <= k) || step.deferred;
    retryPending = retries;
    return {
      answer: retries ? "auto-retry-scheduled" : "auto-retry-abandoned",
      exhausted: exhaustedOf(step.type),
      limit: step.deferred ? null : limitOf(step.type) === 0 ? null : limitOf(step.type),
      bounded: bounded(),
    };
  });
}

// Past every backoff (60 s at most); runs carry no Retry-After.
const FIRE_AFTER_MS = 60_000;

/**
 * What a report's first event says, as its type requires it: an abandon names its reason, a
 * scheduled retry a positive attempt number, a delay and the time it was scheduled. The values of
 * the attempt, the delay and the time are not judged.
 */
function eventShape(retryEvent: RetryStatusEvent | undefined): Record<string, unknown> | null {
  if (retryEvent?.type === "auto-retry-abandoned") return { reason: retryEvent.reason };
  if (retryEvent?.type !== "auto-retry-scheduled") return null;
  return {
    wellFormed:
      Number.isInteger(retryEvent.attempt) &&
      retryEvent.attempt > 0 &&
      Number.isFinite(retryEvent.delayMs) &&
      Number.isFinite(retryEvent.scheduledAt),
  };
}

/**
 * Runs the plan through one RetryManager on a test clock, as AgentSession does: each failure is
 * reported, its retry fires, and the next failure is that retry's. A restart is a new process: the
 * driver reads the exhausted flag the session's marker writer reads (agentSession.ts
 * updateStartupAutoRetryAbandonFromFailure) and the startup abandon check, then starts a fresh
 * RetryManager.
 */
async function driveRuns(
  plan: RunPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const clock = makeTestEffectRunner();
  const flags = globalThis as { __MUX_FORCE_ALL_RETRYABLE?: boolean };
  if (plan.force) flags.__MUX_FORCE_ALL_RETRYABLE = true;
  let events: RetryStatusEvent[] = [];
  let starts = 0;
  const fresh = () =>
    new RetryManager(
      "oracle-retry-runs",
      () => {
        starts++;
        return Promise.resolve();
      },
      (retryEvent) => events.push(retryEvent),
      clock.runner
    );
  let retries = fresh();
  // Each bounded type's exhausted flag, whatever the step's type: a run of another type, or none,
  // has used up no bounded type's limit.
  const bounded = () =>
    Object.fromEntries(
      BOUNDED_TYPES.map((type) => [type, attempt(() => retries.hasExhaustedRetryLimit(type))])
    );
  try {
    for (const [index, step] of plan.steps.entries()) {
      const checkpoint = `step ${index}`;
      events = [];
      if (step.kind === "report") {
        const handled = attempt(() =>
          retries.handleStreamFailure({
            type: step.type,
            ...(step.deferred ? { deferred: true } : {}),
          })
        );
        observe(checkpoint, {
          threw: "threw" in handled ? handled.threw : null,
          answer: events[0]?.type ?? "no event",
          event: eventShape(events[0]),
          exhausted: retries.hasExhaustedRetryLimit(step.type),
          limit: getConsecutiveAutoRetryLimit(step.type) ?? null,
          bounded: bounded(),
        });
      } else if (step.kind === "fire") {
        starts = 0;
        await clock.adjust(FIRE_AFTER_MS);
        observe(checkpoint, {
          starts,
          started: events.filter((e) => e.type === "auto-retry-starting").length,
          bounded: bounded(),
        });
      } else if (step.kind === "success") {
        retries.handleStreamSuccess();
        observe(checkpoint, { bounded: bounded() });
      } else {
        observe(checkpoint, {
          exhausted: retries.hasExhaustedRetryLimit(step.type),
          honored: isStartupAbandonReason(step.type),
          bounded: bounded(),
        });
        retries.dispose();
        retries = fresh();
      }
    }
  } finally {
    retries.dispose();
    delete flags.__MUX_FORCE_ALL_RETRYABLE;
    await clock.dispose();
  }
}

/** Put `segments` first, keeping the history within the grammar's bounds. */
const withSegments = (base: RunHistory, ...segments: Segment[]): RunHistory => ({
  force: false,
  segments: [...segments, ...base.segments].slice(0, 4),
});
const run = (
  type: number,
  failures: number,
  end: (typeof END)[number],
  extra: Partial<Segment> = {}
): Segment => ({
  type,
  failures,
  repeat: -1,
  deferred: -1,
  end: END.indexOf(end),
  ...extra,
});

oracleProperty({
  id: "retry-classes-bounded-types-stay-bounded",
  owns: [
    "src/node/services/retryManager.ts#RetryManager.exceedsConsecutiveRetryLimit",
    "src/node/services/retryManager.ts#RetryManager.hasExhaustedRetryLimit",
    "src/common/utils/messages/retryState.ts#calculateRetryDelay",
    "src/common/utils/messages/retryEligibility.ts#getConsecutiveAutoRetryLimit",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableStreamError",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableSendError",
    "src/common/utils/messages/retryEligibility.ts#isStartupAbandonReason",
  ],
  law: {
    statement:
      "For every type with limit k (10 for api, 1 for request_too_large, 0 for a never-retried type, none for the rest) and every run of failures of one type in a row, the first k start a retry and the next abandons, and hasExhaustedRetryLimit holds from then until the run ends; a deferred retry or a repeated report of a failure whose retry still sleeps counts nothing, another type or a success starts the count over, and a restart after a used-up run (whose marker the session saves) starts no retry: isStartupAbandonReason holds for its type. With the force-all-retryable debug flag, no type has a limit.",
    authority: `retryEligibility.ts CONSECUTIVE_AUTO_RETRY_LIMITS: "RetryManager retries each at most this many times in a row, then abandons". retryManager.ts exceedsConsecutiveRetryLimit: "A repeated report before the retry runs is the same failure, and a deferred retry sent no request: neither counts nor breaks the run"; hasExhaustedRetryLimit: "True once handleStreamFailure abandoned type at its consecutive limit, until cancel()". agentSession.ts updateStartupAutoRetryAbandonFromFailure: "A type past its consecutive retry limit would only fail the same way after a restart"; agentSession.requestTooLarge.test.ts: "Nor does a restart start the episode again." retryEligibility.ts FORCE_ALL_RETRYABLE_FLAG: "Debug flag to force all errors to be retryable". ${DECISION}`,
    limits:
      "The backoff and the attempt numbers are not judged, nor RetryManager's Stop and ownership contract: a Stop, a disabled RetryManager, re-entrant observers or a retry callback that fails are outside oracle A (formal-stop-retry and retryManager.test.ts check them). A restart before the run is used up is not judged: the session clears its marker then.",
  },
  histories: {
    arbitrary: runHistory,
    runs: 40,
    fixedSeeds: [1],
    bases: 2,
    states: [
      "a used-up api run",
      "a used-up request_too_large run",
      "a deferred retry in a run",
      "a repeated report",
      "a type switch",
      "a success mid-run",
      "a restart after a used-up run",
      "a never-retried type",
      "the debug flag",
    ],
    constructed: [
      {
        name: "eleven api failures and a restart",
        enters: ["a used-up api run", "a restart after a used-up run"],
        build: (base: RunHistory): RunHistory => withSegments(base, run(API, 11, "restart")),
      },
      {
        name: "two request_too_large failures, the first reported twice, and a restart",
        enters: [
          "a used-up request_too_large run",
          "a repeated report",
          "a restart after a used-up run",
        ],
        build: (base: RunHistory): RunHistory =>
          withSegments(base, run(REQUEST_TOO_LARGE, 2, "restart", { repeat: 0 })),
      },
      {
        name: "a deferred retry and a repeat inside an api run",
        enters: ["a used-up api run", "a deferred retry in a run", "a repeated report"],
        build: (base: RunHistory): RunHistory =>
          withSegments(base, run(API, 12, "none", { repeat: 9, deferred: 4 })),
      },
      {
        name: "a rate limit between two api runs",
        enters: ["a type switch", "a used-up api run"],
        build: (base: RunHistory): RunHistory =>
          withSegments(
            base,
            run(API, 7, "none"),
            run(runType("rate_limit"), 1, "none"),
            run(API, 11, "none")
          ),
      },
      {
        name: "a success after ten api failures",
        enters: ["a success mid-run", "a used-up api run"],
        build: (base: RunHistory): RunHistory =>
          withSegments(base, run(API, 10, "success"), run(API, 11, "none")),
      },
      {
        name: "a never-retried failure between api runs",
        enters: ["a never-retried type", "a type switch"],
        build: (base: RunHistory): RunHistory =>
          withSegments(
            base,
            run(API, 10, "none"),
            run(runType("authentication"), 1, "none"),
            run(API, 1, "none")
          ),
      },
      ...(["model_not_found", "api_key_not_found", "quota"] as const).map((type) => ({
        name: `a ${type} failure and a restart`,
        enters: ["a never-retried type", "a restart after a used-up run"],
        build: (base: RunHistory): RunHistory =>
          withSegments(base, run(runType(type), 2, "restart")),
      })),
      {
        name: "the debug flag lifts every limit",
        enters: ["the debug flag", "a never-retried type"],
        build: (base: RunHistory): RunHistory => ({
          ...withSegments(base, run(API, 12, "none"), run(runType("authentication"), 1, "restart")),
          force: true,
        }),
      },
    ],
  },
  resolve: resolveRuns,
  reached: (plan) => {
    const states = new Set<string>();
    const expected = expectRuns(plan);
    plan.steps.forEach((step, index) => {
      if (step.kind === "report" && step.deferred) states.add("a deferred retry in a run");
      if (step.kind === "report" && step.repeat) states.add("a repeated report");
      if (step.kind === "success" && index > 0) states.add("a success mid-run");
      if (step.kind === "restart" && expected[index].honored === true)
        states.add("a restart after a used-up run");
      if (
        step.kind === "report" &&
        !plan.force &&
        expected[index].answer === "auto-retry-abandoned"
      ) {
        if (step.type === "api") states.add("a used-up api run");
        else if (step.type === "request_too_large") states.add("a used-up request_too_large run");
        else states.add("a never-retried type");
      }
    });
    const types = plan.steps.flatMap((step) =>
      step.kind === "report" && !step.deferred ? [step.type] : []
    );
    if (types.some((type, index) => index > 0 && type !== types[index - 1]))
      states.add("a type switch");
    if (plan.force) states.add("the debug flag");
    if (plan.force && types.some((type) => RUN_TYPES.find((entry) => entry.type === type)?.k === 0))
      states.add("a never-retried type");
    return states;
  },
  model: expectRuns,
  driver: driveRuns,
  check: (plan, observations, expected) => {
    const law = "bounded types stay bounded";
    for (const [index, owed] of expected.entries()) {
      const checkpoint = `step ${index}`;
      const step = plan.steps[index];
      const seen = observed(observations, checkpoint) as Record<string, unknown> | undefined;
      if (seen === undefined) return violation(checkpoint, "the driver recorded nothing", law);
      if (typeof seen.threw === "string")
        return violation(checkpoint, `handleStreamFailure threw ${seen.threw}`, law);
      const what =
        step.kind === "report" ? `${step.type}${step.deferred ? " (deferred)" : ""}` : step.kind;
      if (owed.answer !== undefined && seen.answer !== owed.answer)
        return violation(
          checkpoint,
          `${what}: RetryManager answered ${String(seen.answer)}, not ${owed.answer}`,
          law
        );
      if (
        owed.starts !== undefined &&
        (seen.starts !== owed.starts || seen.started !== owed.starts)
      )
        return violation(
          checkpoint,
          `${String(seen.starts)} retries started, not ${owed.starts}`,
          law
        );
      if (owed.exhausted !== undefined && seen.exhausted !== owed.exhausted)
        return violation(
          checkpoint,
          `${what}: hasExhaustedRetryLimit is ${String(seen.exhausted)}, not ${owed.exhausted}`,
          law
        );
      if (owed.limit !== undefined && seen.limit !== owed.limit)
        return violation(
          checkpoint,
          `${what}: the consecutive limit is ${String(seen.limit)}, not ${String(owed.limit)}`,
          law
        );
      if (owed.honored === true && seen.honored !== true)
        return violation(
          checkpoint,
          `a restart after a used-up ${what} run would retry it: its marker is not honored`,
          law
        );
      const event = seen.event as { reason?: unknown; wellFormed?: unknown } | null | undefined;
      if (
        step.kind === "report" &&
        owed.answer === "auto-retry-abandoned" &&
        event?.reason !== step.type
      )
        return violation(checkpoint, `${what}: the abandon names ${String(event?.reason)}`, law);
      if (owed.answer === "auto-retry-scheduled" && event?.wellFormed !== true)
        return violation(checkpoint, `${what}: the scheduled retry event is malformed`, law);
      const flags = seen.bounded as Record<string, Outcome<boolean>>;
      for (const type of BOUNDED_TYPES) {
        const flag = flags[type];
        if (!("returned" in flag) || flag.returned !== owed.bounded[type])
          return violation(
            checkpoint,
            `after ${what}, hasExhaustedRetryLimit(${type}) is ${JSON.stringify(flag)}, not ${owed.bounded[type]}`,
            law
          );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "an eleventh api retry",
      law: "bounded types stay bounded",
      history: { constructed: "eleven api failures and a restart" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const value = observation.value as Record<string, unknown>;
          return value.answer === "auto-retry-abandoned"
            ? {
                ...observation,
                value: { ...value, answer: "auto-retry-scheduled", exhausted: false },
              }
            : observation;
        }),
    },
    {
      name: "an api run still used up after a success",
      law: "bounded types stay bounded",
      history: { constructed: "a success after ten api failures" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const value = observation.value as Record<string, unknown>;
          return Object.keys(value).length === 1 && "bounded" in value
            ? {
                ...observation,
                value: {
                  bounded: { api: { returned: true }, request_too_large: { returned: false } },
                },
              }
            : observation;
        }),
    },
    {
      name: "a restart that retries a used-up run",
      law: "bounded types stay bounded",
      history: { constructed: "eleven api failures and a restart" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const value = observation.value as Record<string, unknown>;
          return "honored" in value
            ? { ...observation, value: { ...value, honored: false } }
            : observation;
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "byte limits retry once"
// ---------------------------------------------------------------------------------------------

/** Byte-limit failures, and two that only look like one ("byte limits retry once"). */
const BYTE_LIMIT_SHAPES: readonly FailureShape[] = [
  http(
    "Anthropic 413 request_too_large",
    413,
    anthropicBody("request_too_large"),
    "Request exceeds the maximum allowed number of bytes.",
    BYTES
  ),
  http("a proxy's bare 413", 413, undefined, "Request Entity Too Large", BYTES),
  http(
    "Anthropic request_too_large type off 413",
    400,
    anthropicBody("request_too_large"),
    "Request exceeds the maximum allowed number of bytes.",
    BYTES
  ),
  http(
    "Gemini 400 request payload size",
    400,
    geminiBody(400, "INVALID_ARGUMENT"),
    "Request payload size exceeds the limit: 20971520 bytes.",
    BYTES,
    { wordsOnly: true }
  ),
  http("gateway 400 payload too large", 400, gatewayBody(400), "Payload Too Large", BYTES, {
    wordsOnly: true,
  }),
  event(
    "Anthropic request_too_large event",
    "request_too_large",
    413,
    "Request exceeds the maximum allowed number of bytes.",
    BYTES
  ),
  http(
    "OpenAI 429 request too large for tokens per min",
    429,
    openAIBody("tokens", "rate_limit_exceeded"),
    "Request too large for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Requested 50000.",
    NOT_BYTES,
    { rateLimit: true }
  ),
  http(
    "gateway 400 request too large naming tokens",
    400,
    gatewayBody(400),
    "request too large: maximum token limit exceeded",
    NOT_BYTES
  ),
];
const byteLimitShape = (name: string): number =>
  BYTE_LIMIT_SHAPES.findIndex((shape) => shape.name === name);
const BYTE_LIMIT_K = 1;
const BYTE_LIMIT_STATES = [
  "a 413",
  "a byte limit only its words name",
  "stream error event",
  "wrapped by a proxy",
  "only looks like a byte limit",
  "a typed byte limit off 413",
];

oracleProperty({
  id: "retry-classes-byte-limits-retry-once",
  owns: [
    "src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableStreamError",
    "src/common/utils/messages/retryEligibility.ts#isNonRetryableSendError",
    "src/common/utils/messages/retryEligibility.ts#getConsecutiveAutoRetryLimit",
    "src/node/services/retryManager.ts#RetryManager.exceedsConsecutiveRetryLimit",
    "src/node/services/retryManager.ts#RetryManager.hasExhaustedRetryLimit",
  ],
  law: {
    statement:
      'For every byte-limit failure, the type is request_too_large: the first failure schedules a retry and the second in a row abandons. Byte-limit failures are an HTTP 413 (Anthropic request_too_large, or a proxy\'s bare 413); a 4xx other than a 401, 402 or 429 whose body is typed request_too_large, whatever its words; a request_too_large stream event, raw (the SDK gives it 413) or wrapped by a proxy; Google\'s "Request payload size exceeds the limit"; and a body saying "request entity too large" or "payload too large" that names no tokens or context. "Request too large" text that names tokens or context, and OpenAI\'s "Request too large for <model> ... tokens per min" 429, are not byte limits.',
    authority: `streamErrors.ts REQUEST_TOO_LARGE_PATTERN: "Bytes, not tokens: context_exceeded recovery does not shrink attachments". retryEligibility.ts CONSECUTIVE_AUTO_RETRY_LIMITS: request_too_large: 1, "The retry is smaller (AgentSession drops older tool attachments); another one is not". agentSession.requestTooLarge.test.ts. Anthropic errors page: 413 request_too_large; @ai-sdk/anthropic getAnthropicStreamErrorMetadata gives the event 413. streamErrors.test.ts: "Anthropic request_too_large type off 413". ${DELEGATED_DECISION} (PL-1, PL-6).`,
    limits:
      "A byte-limit body on a 5xx is not judged: a 5xx is a server error first. A typed body off 413 is drawn on a 400 only; a 401, 402 or 429 is decided by its status first. The second failure's abandon is judged through the type's limit, which \"bounded types stay bounded\" runs.",
  },
  work: { ratio: 1 },
  histories: {
    arbitrary: failureHistory(BYTE_LIMIT_SHAPES),
    runs: 100,
    fixedSeeds: [1],
    states: BYTE_LIMIT_STATES,
    measured: measuredBesides(BYTE_LIMIT_STATES),
    constructed: [
      ...(["Anthropic 413 request_too_large", "a proxy's bare 413"] as const).map((name) => ({
        name: `a 413: ${name}`,
        enters: ["a 413"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: byteLimitShape(name),
        }),
      })),
      ...(["Gemini 400 request payload size", "gateway 400 payload too large"] as const).map(
        (name) => ({
          name: `a byte limit only its words name: ${name}`,
          enters: ["a byte limit only its words name"],
          build: (base: FailureHistory): FailureHistory => ({
            ...base,
            shape: byteLimitShape(name),
          }),
        })
      ),
      {
        name: "a request_too_large event",
        enters: ["stream error event"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: byteLimitShape("Anthropic request_too_large event"),
          wrap: 0,
        }),
      },
      {
        name: "a typed request_too_large 400 that names tokens",
        enters: ["a typed byte limit off 413"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: byteLimitShape("Anthropic request_too_large type off 413"),
          wrap: 0,
          noise: TOKENS_NOISE,
        }),
      },
      {
        name: "a proxy-wrapped request_too_large event that names tokens",
        enters: ["stream error event", "wrapped by a proxy"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: byteLimitShape("Anthropic request_too_large event"),
          wrap: WRAPS.indexOf("proxy"),
          noise: TOKENS_NOISE,
        }),
      },
      ...(
        [
          "OpenAI 429 request too large for tokens per min",
          "gateway 400 request too large naming tokens",
        ] as const
      ).map((name) => ({
        name: `not a byte limit: ${name}`,
        enters: ["only looks like a byte limit"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: byteLimitShape(name),
        }),
      })),
    ],
  },
  resolve: (history) => resolveFailure(BYTE_LIMIT_SHAPES, history),
  reached: (plan) => [
    ...failureReached(plan),
    ...(plan.shape.status === 413 && plan.shape.wire === "http" ? ["a 413"] : []),
    ...(plan.shape.wordsOnly === true ? ["a byte limit only its words name"] : []),
    ...(plan.shape.doc.kind === "not a byte limit" ? ["only looks like a byte limit"] : []),
    ...(plan.shape.name === "Anthropic request_too_large type off 413"
      ? ["a typed byte limit off 413"]
      : []),
  ],
  // The model: whether the failure is a byte limit.
  model: (plan) => plan.shape.doc,
  driver: driveFailure,
  check: (_plan, observations, doc) => {
    const law = "byte limits retry once";
    const result = retryVerdictOf(observations, law);
    if ("failed" in result) return result.failed;
    if (doc.kind === "not a byte limit")
      return result.errorType === "request_too_large"
        ? violation("payload", "a failure that is no byte limit got request_too_large", law)
        : pass;
    if (result.errorType !== "request_too_large")
      return violation("payload", `a byte limit got ${result.errorType}`, law);
    const answer = firstEvent(result.verdict);
    if (answer !== "auto-retry-scheduled")
      return violation("retry manager", `RetryManager answered ${answer}, not a retry`, law);
    const limit = observed(observations, "consecutive limit");
    return limit === BYTE_LIMIT_K
      ? pass
      : violation("consecutive limit", `request_too_large allows ${String(limit)} in a row`, law);
  },
  calibrations: [
    {
      name: "a 413 classed as api",
      law: "byte limits retry once",
      history: { constructed: "a 413: Anthropic 413 request_too_large" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? { ...observation, value: { returned: { errorType: "api", retryAfterMs: null } } }
            : observation
        ),
    },
    {
      name: "a typed byte limit off 413 classed by its words",
      law: "byte limits retry once",
      history: { constructed: "a typed request_too_large 400 that names tokens" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? {
                ...observation,
                value: { returned: { errorType: "request_rejected", retryAfterMs: null } },
              }
            : observation
        ),
    },
    {
      name: "a 413 classed as context_exceeded",
      law: "byte limits retry once",
      history: { constructed: "a 413: a proxy's bare 413" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? {
                ...observation,
                value: { returned: { errorType: "context_exceeded", retryAfterMs: null } },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "the SDK's give-up is retry_failed"
// ---------------------------------------------------------------------------------------------

/** The documented generic rejections the AI SDK retries itself: 408 and 409. */
const GIVE_UP_SHAPES = TRANSIENT_SHAPES.filter(
  (shape) => shape.wire === "http" && (shape.status === 408 || shape.status === 409)
);
const GIVE_UP_STATES = ["a 409", "an API key in the message"];

oracleProperty({
  id: "retry-classes-sdk-give-up-is-retry-failed",
  owns: ["src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure"],
  law: {
    statement:
      'For every 408 or 409 that the SDK retried and gave up on, the type is retry_failed ("Retries exhausted", no consecutive limit), not api (limit 10).',
    authority: `streamErrors.ts categorizeRetryError: "Keep returning retry_failed for generic/transient failures so the UI still communicates that the SDK already retried and gave up". RetryBarrier.tsx STREAM_ERROR_TITLES: retry_failed: "Retries exhausted". ${DELEGATED_DECISION} (PL-3).`,
    limits: 'A 408 or 409 the SDK did not retry is judged by "transient failures retry".',
  },
  work: { ratio: 1 },
  histories: {
    arbitrary: failureHistory(GIVE_UP_SHAPES),
    runs: 50,
    fixedSeeds: [1],
    states: GIVE_UP_STATES,
    measured: measuredBesides(GIVE_UP_STATES),
    constructed: [
      {
        name: "a 409 the SDK gave up on",
        enters: ["a 409"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: GIVE_UP_SHAPES.findIndex((shape) => shape.status === 409),
        }),
      },
      {
        name: "a 408 whose message names an API key",
        enters: ["an API key in the message"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          shape: GIVE_UP_SHAPES.findIndex((shape) => shape.status === 408),
          noise: API_KEY_NOISE,
        }),
      },
    ],
  },
  // Every history here is one the SDK retried.
  resolve: (history) =>
    resolveFailure(GIVE_UP_SHAPES, { ...history, wrap: WRAPS.indexOf("sdk retry") }),
  reached: (plan) => [
    ...failureReached(plan).filter((state) => state !== "retried by the SDK first"),
    ...(plan.shape.status === 409 ? ["a 409"] : []),
  ],
  model: () => "retry_failed" as const,
  driver: driveFailure,
  check: (_plan, observations, expected) => {
    const law = "the SDK's give-up is retry_failed";
    const result = retryVerdictOf(observations, law);
    if ("failed" in result) return result.failed;
    return result.errorType === expected
      ? pass
      : violation("payload", `the SDK's give-up got ${result.errorType}, not ${expected}`, law);
  },
  calibrations: [
    {
      name: "a give-up labeled api",
      law: "the SDK's give-up is retry_failed",
      history: { constructed: "a 409 the SDK gave up on" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? { ...observation, value: { returned: { errorType: "api", retryAfterMs: null } } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "a rate limit carries its Retry-After"
// ---------------------------------------------------------------------------------------------

const RATE_LIMIT_SHAPES = TRANSIENT_SHAPES.filter((shape) => shape.rateLimit === true);
const retryAfterForm = (form: (typeof RETRY_AFTER_FORMS)[number]): number =>
  RETRY_AFTER_FORMS.indexOf(form);
const RATE_LIMIT_STATES = [
  "Retry-After in seconds",
  "Retry-After in ms",
  "Retry-After as an HTTP date",
  "Retry-After in the past",
  "a zero Retry-After",
  "a negative Retry-After",
  "a malformed Retry-After",
  "retried by the SDK first",
];

oracleProperty({
  id: "retry-classes-rate-limit-carries-retry-after",
  owns: [
    "src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure",
    "src/common/utils/errors/classify429Capacity.ts#classify429Capacity",
  ],
  law: {
    statement:
      "For every rate limit whose Retry-After is zero or more (seconds, retry-after-ms, or an HTTP date), the payload's retryAfterMs is that value in ms. A negative, malformed or past value gives none.",
    authority: `streamManager.errorRecovery.test.ts: "carries the provider's Retry-After into a rate_limit error", "ignores Retry-After on errors that are not rate limits, and malformed values". ${DELEGATED_DECISION} (PL-4).`,
    limits:
      'A Retry-After on a failure that is no rate limit is judged by "transient failures retry" only.',
  },
  work: { ratio: 1 },
  histories: {
    arbitrary: failureHistory(RATE_LIMIT_SHAPES),
    runs: 100,
    fixedSeeds: [1],
    states: RATE_LIMIT_STATES,
    measured: measuredBesides(RATE_LIMIT_STATES),
    constructed: [
      ...(
        [
          ["seconds", "Retry-After in seconds"],
          ["ms", "Retry-After in ms"],
          ["http date", "Retry-After as an HTTP date"],
          ["past http date", "Retry-After in the past"],
          ["zero", "a zero Retry-After"],
          ["negative", "a negative Retry-After"],
          ["malformed", "a malformed Retry-After"],
        ] as const
      ).map(([form, state]) => ({
        name: `a rate limit with ${state}`,
        enters: [state],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          wrap: 0,
          retryAfter: retryAfterForm(form),
        }),
      })),
      {
        name: "a rate limit the SDK retried, with a Retry-After",
        enters: ["retried by the SDK first", "Retry-After in seconds"],
        build: (base: FailureHistory): FailureHistory => ({
          ...base,
          wrap: WRAPS.indexOf("sdk retry"),
          retryAfter: retryAfterForm("seconds"),
        }),
      },
    ],
  },
  resolve: (history) => resolveFailure(RATE_LIMIT_SHAPES, history),
  reached: (plan) => [
    ...failureReached(plan),
    ...(plan.retryAfterForm === "seconds" ? ["Retry-After in seconds"] : []),
    ...(plan.retryAfterForm === "ms" ? ["Retry-After in ms"] : []),
    ...(plan.retryAfterForm === "http date" ? ["Retry-After as an HTTP date"] : []),
    ...(plan.retryAfterForm === "past http date" ? ["Retry-After in the past"] : []),
    ...(plan.retryAfterForm === "zero" ? ["a zero Retry-After"] : []),
    ...(plan.retryAfterForm === "negative" ? ["a negative Retry-After"] : []),
    ...(plan.retryAfterForm === "malformed" ? ["a malformed Retry-After"] : []),
  ],
  // The model: the Retry-After the response carries, in ms, or none.
  model: (plan) => plan.retryAfterMs,
  driver: driveFailure,
  check: (_plan, observations, expected) => {
    const law = "a rate limit carries its Retry-After";
    const payload = observed(observations, "payload") as
      | Outcome<{ errorType: string; retryAfterMs: number | null }>
      | undefined;
    if (payload === undefined) return violation("payload", "the driver recorded no payload", law);
    if ("threw" in payload)
      return violation("payload", `buildStreamErrorPayload threw ${payload.threw}`, law);
    const seen = payload.returned.retryAfterMs;
    return seen === expected
      ? pass
      : violation("payload", `retryAfterMs is ${String(seen)}, not ${String(expected)}`, law);
  },
  calibrations: [
    {
      name: "a zero Retry-After dropped",
      law: "a rate limit carries its Retry-After",
      history: { constructed: "a rate limit with a zero Retry-After" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? {
                ...observation,
                value: { returned: { errorType: "rate_limit", retryAfterMs: null } },
              }
            : observation
        ),
    },
    {
      name: "a negative Retry-After kept",
      law: "a rate limit carries its Retry-After",
      history: { constructed: "a rate limit with a negative Retry-After" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? {
                ...observation,
                value: { returned: { errorType: "rate_limit", retryAfterMs: -5000 } },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "undocumented failures go by their words"
// ---------------------------------------------------------------------------------------------

/**
 * Messages a failure with no documented signal may carry, with the class the wording rules
 * (streamErrors.ts categorizeErrorMessage, sendMessageError.ts coerceStreamErrorTypeForMessage)
 * document for each: the first matching rule wins.
 */
const WORDED_MESSAGES = [
  { message: "fetch failed", words: "network" },
  {
    message: "request to https://oauth2.googleapis.com/token failed, reason: ECONNRESET",
    words: "network",
  },
  { message: "The model `claude-nope` does not exist", words: "model_not_found" },
  { message: "Request Entity Too Large", words: "request_too_large" },
  { message: "The context window is full", words: "context_exceeded" },
  { message: "Your credit balance is too low; add credits", words: "quota" },
  { message: "Invalid API key provided", words: "authentication" },
  { message: "stream closed before message_stop", words: "stream_truncated" },
  { message: "Something went wrong", words: "api" },
] as const;

/**
 * plain and transport: an Error and a TypeError as a library throws them. cause: inside an Error as
 * its cause. event: a stream event with neither a documented type nor a status. sdk give-up: the
 * SDK retried a 429, then the next attempt threw this error instead (RetryError reason
 * errorNotRetryable).
 */
const WORDED_FORMS = ["plain", "transport", "cause", "event", "sdk give-up"] as const;

interface WordedHistory {
  message: number;
  form: number;
  route: number;
}

interface WordedPlan {
  message: (typeof WORDED_MESSAGES)[number];
  form: (typeof WORDED_FORMS)[number];
  route: (typeof ROUTES)[number];
}

const wordedHistory: fc.Arbitrary<WordedHistory> = fc.record({
  message: fc.nat({ max: WORDED_MESSAGES.length - 1 }),
  form: fc.nat({ max: WORDED_FORMS.length - 1 }),
  route: fc.nat({ max: ROUTES.length - 1 }),
});

/**
 * Legality: after the SDK's give-up, a message whose words give `api` is labeled retry_failed
 * (\"the SDK's give-up is retry_failed\" for a documented one), so that pair is drawn as a plain
 * error.
 */
function resolveWorded(history: WordedHistory): WordedPlan {
  const message = WORDED_MESSAGES[history.message];
  const drawn = WORDED_FORMS[history.form];
  return {
    message,
    form: drawn === "sdk give-up" && message.words === "api" ? "plain" : drawn,
    route: ROUTES[history.route],
  };
}

function wordedError(plan: WordedPlan): unknown {
  const text = plan.message.message;
  if (plan.form === "transport") return new TypeError(text);
  if (plan.form === "cause") return new Error("The stream failed.", { cause: new Error(text) });
  if (plan.form === "event") return new StreamProviderError({ message: text, type: "mystery" });
  if (plan.form === "sdk give-up") {
    const rateLimited = new APICallError({
      message: "Rate limit exceeded",
      url: "https://api.provider.test/v1/messages",
      requestBodyValues: {},
      statusCode: 429,
      responseBody: "{}",
    });
    return new RetryError({
      message: `Failed after 2 attempts. Last error: ${text}`,
      reason: "errorNotRetryable",
      errors: [rateLimited, new Error(text)],
    });
  }
  return new Error(text);
}

oracleProperty({
  id: "retry-classes-undocumented-failures-go-by-their-words",
  owns: [
    "src/node/services/turnEngine/streamErrors.ts#classifyDocumentedFailure",
    "src/node/services/utils/sendMessageError.ts#coerceStreamErrorTypeForMessage",
  ],
  law: {
    statement:
      "For every failure with no documented signal (a plain or transport error, a stream event with neither a documented type nor a status, or the SDK's RetryError whose last error is one of those), buildStreamErrorPayload returns the class its words give (categorizeErrorMessage, then coerceStreamErrorTypeForMessage) and never throws.",
    authority: `streamErrors.ts classifyDocumentedFailure: "Null for every other failure, which only its words can classify (categorizeError)". streamErrors.test.ts: "an event with neither a known type nor a status falls back to its words". AGENTS.md: invalid state is "never allowed to brick a workspace". ${DELEGATED_DECISION} (PL-2).`,
    limits:
      "The wording rules are sampled at the messages above, not owned. After the SDK's give-up, words that give api are labeled retry_failed and are not drawn.",
  },
  work: { ratio: 1 },
  histories: {
    arbitrary: wordedHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [...WORDED_FORMS.map((form) => `a ${form} failure`)],
    constructed: WORDED_FORMS.map((form) => ({
      name: `a ${form} failure`,
      enters: [`a ${form} failure`],
      build: (base: WordedHistory): WordedHistory => ({
        ...base,
        // Network words: a class every form keeps.
        message: 0,
        form: WORDED_FORMS.indexOf(form),
      }),
    })),
  },
  resolve: resolveWorded,
  reached: (plan) => [`a ${plan.form} failure`],
  // The model: the class the wording rules document for the message.
  model: (plan) => plan.message.words,
  driver: (plan, observe) => {
    observe(
      "payload",
      attempt(() => {
        const built = buildStreamErrorPayload(streamInfoFor(plan.route), wordedError(plan));
        return { errorType: built.errorType };
      })
    );
  },
  check: (_plan, observations, expected) => {
    const law = "undocumented failures go by their words";
    const payload = observed(observations, "payload") as Outcome<{ errorType: string }> | undefined;
    if (payload === undefined) return violation("payload", "the driver recorded no payload", law);
    if ("threw" in payload)
      return violation("payload", `buildStreamErrorPayload threw ${payload.threw}`, law);
    return payload.returned.errorType === expected
      ? pass
      : violation("payload", `its words give ${expected}, not ${payload.returned.errorType}`, law);
  },
  calibrations: [
    {
      name: "a status-less event that throws",
      law: "undocumented failures go by their words",
      history: { constructed: "a event failure" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? { ...observation, value: { threw: "TypeError: undefined is not an object" } }
            : observation
        ),
    },
    {
      name: "a transport error typed authentication",
      law: "undocumented failures go by their words",
      history: { constructed: "a transport failure" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "payload"
            ? { ...observation, value: { returned: { errorType: "authentication" } } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "a retry delay needs usable inputs"
// ---------------------------------------------------------------------------------------------

/** Attempts: whole numbers from 0, and ones no counter gives (negative, fractional, no number). */
const DELAY_ATTEMPTS = [0, 1, 2, 6, 7, 40, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const;
/**
 * Retry-After values in ms: none, zero, within and past MAX_RETRY_AFTER_DELAY_MS, and ones no
 * header gives (negative, no number, infinite).
 */
const DELAY_RETRY_AFTERS = [
  undefined,
  0,
  250,
  12_000,
  900_000,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
] as const;

interface DelayHistory {
  attempt: number;
  retryAfter: number;
}

interface DelayPlan {
  attempt: number;
  retryAfterMs: number | undefined;
}

const delayHistory: fc.Arbitrary<DelayHistory> = fc.record({
  attempt: fc.nat({ max: DELAY_ATTEMPTS.length - 1 }),
  retryAfter: fc.nat({ max: DELAY_RETRY_AFTERS.length - 1 }),
});
const delayAttempt = (attempt: number): number =>
  DELAY_ATTEMPTS.findIndex((value) => Object.is(value, attempt));
const delayRetryAfter = (retryAfterMs: number | undefined): number =>
  DELAY_RETRY_AFTERS.findIndex((value) => Object.is(value, retryAfterMs));

const usableAttempt = (attempt: number): boolean => Number.isInteger(attempt) && attempt >= 0;
const usableRetryAfter = (retryAfterMs: number | undefined): boolean =>
  retryAfterMs === undefined || (Number.isFinite(retryAfterMs) && retryAfterMs >= 0);

oracleProperty({
  id: "retry-classes-retry-delay-needs-usable-inputs",
  owns: ["src/common/utils/messages/retryState.ts#calculateRetryDelay"],
  law: {
    statement:
      "For every attempt that is not a whole number of at least 0, or Retry-After that is not a finite number of at least 0, calculateRetryDelay throws instead of returning a delay. For every usable input, attempt 0 included, it returns a finite delay.",
    authority: `retryState.ts asserts: "calculateBackoffDelay: attempt must be >= 0", "calculateRetryDelay: retryAfterMs must be a finite non-negative number". Callers that pass unchecked values: mockAiRouter.ts scenarios (retryAfterMs), workspaceGoalService.ts (calculateBackoffDelay). ${DELEGATED_DECISION} (PL-7).`,
    limits:
      'The delay\'s size is judged by "transient failures retry" (no sooner than the Retry-After) and "bounded types stay bounded", not here.',
  },
  work: { ratio: 1 },
  histories: {
    arbitrary: delayHistory,
    runs: 100,
    fixedSeeds: [1],
    states: ["attempt 0", "an unusable attempt", "an unusable Retry-After", "no Retry-After"],
    measured: ["a Retry-After past the bound"],
    constructed: [
      {
        name: "attempt 0 with a Retry-After",
        enters: ["attempt 0"],
        build: (base: DelayHistory): DelayHistory => ({
          ...base,
          attempt: delayAttempt(0),
          retryAfter: delayRetryAfter(12_000),
        }),
      },
      ...([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const).map((attempt) => ({
        name: `an unusable attempt: ${String(attempt)}`,
        enters: ["an unusable attempt", "no Retry-After"],
        build: (base: DelayHistory): DelayHistory => ({
          ...base,
          attempt: delayAttempt(attempt),
          retryAfter: delayRetryAfter(undefined),
        }),
      })),
      ...([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const).map(
        (retryAfterMs) => ({
          name: `an unusable Retry-After: ${String(retryAfterMs)}`,
          enters: ["an unusable Retry-After"],
          build: (base: DelayHistory): DelayHistory => ({
            ...base,
            attempt: delayAttempt(1),
            retryAfter: delayRetryAfter(retryAfterMs),
          }),
        })
      ),
    ],
  },
  resolve: (history): DelayPlan => ({
    attempt: DELAY_ATTEMPTS[history.attempt],
    retryAfterMs: DELAY_RETRY_AFTERS[history.retryAfter],
  }),
  reached: (plan) => [
    ...(plan.attempt === 0 ? ["attempt 0"] : []),
    ...(usableAttempt(plan.attempt) ? [] : ["an unusable attempt"]),
    ...(usableRetryAfter(plan.retryAfterMs) ? [] : ["an unusable Retry-After"]),
    ...(plan.retryAfterMs === undefined ? ["no Retry-After"] : []),
    ...(plan.retryAfterMs === 900_000 ? ["a Retry-After past the bound"] : []),
  ],
  // The model: whether both inputs are usable.
  model: (plan) => usableAttempt(plan.attempt) && usableRetryAfter(plan.retryAfterMs),
  driver: (plan, observe) => {
    observe(
      "delay",
      attempt(() => calculateRetryDelay(plan.attempt, plan.retryAfterMs))
    );
  },
  check: (_plan, observations, usable) => {
    const law = "a retry delay needs usable inputs";
    const delay = observed(observations, "delay") as Outcome<number> | undefined;
    if (delay === undefined) return violation("delay", "the driver recorded no delay", law);
    if (!usable)
      return "threw" in delay
        ? pass
        : violation("delay", `an unusable input gave the delay ${String(delay.returned)}`, law);
    if ("threw" in delay) return violation("delay", `a usable input threw ${delay.threw}`, law);
    return Number.isFinite(delay.returned)
      ? pass
      : violation("delay", `a usable input gave the delay ${String(delay.returned)}`, law);
  },
  calibrations: [
    {
      name: "a NaN Retry-After that returns NaN",
      law: "a retry delay needs usable inputs",
      history: { constructed: "an unusable Retry-After: NaN" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "delay"
            ? { ...observation, value: { returned: Number.NaN } }
            : observation
        ),
    },
    {
      name: "attempt 0 refused",
      law: "a retry delay needs usable inputs",
      history: { constructed: "attempt 0 with a Retry-After" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "delay"
            ? {
                ...observation,
                value: { threw: "AssertionError: calculateBackoffDelay: attempt must be >= 0" },
              }
            : observation
        ),
    },
  ],
});
