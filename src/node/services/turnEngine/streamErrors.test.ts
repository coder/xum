import { describe, expect, test } from "bun:test";
import { APICallError, LoadAPIKeyError, RetryError, StreamProviderError } from "ai";
import {
  categorizeError,
  categorizeErrorMessage,
  categorizeProviderFailure,
  categorizeStructuredError,
  describeProviderStreamError,
  EmptyStreamOutputError,
  FAST_MODE_REJECTED_HINT,
  getContextBudgetStreamError,
  getSelfClassifiedStreamError,
  ModelRefusalError,
  StreamTruncatedError,
} from "./streamErrors";
import {
  ContextBudgetBlockedError,
  ContextBudgetExceededError,
} from "@/node/services/contextBudgetError";
import { OPENAI_RESPONSES_BASE_URL_HINT } from "@/node/services/utils/openAIResponsesBaseUrlHint";
import type { StreamErrorType } from "@/common/types/errors";

function apiError(
  statusCode: number,
  message: string,
  data?: unknown,
  responseHeaders?: Record<string, string>
): APICallError {
  return new APICallError({
    message,
    url: "https://api.example.com/v1/responses",
    requestBodyValues: {},
    statusCode,
    responseBody: "{}",
    ...(data !== undefined ? { data } : {}),
    ...(responseHeaders !== undefined ? { responseHeaders } : {}),
  });
}

function retryError(errors: unknown[]): RetryError {
  return new RetryError({ message: "Retry failed", reason: "maxRetriesExceeded", errors });
}

describe("categorizeError", () => {
  const cases: Array<[string, unknown, StreamErrorType]> = [
    ["context budget block", new ContextBudgetBlockedError("blocked"), "context_budget_blocked"],
    ["truncated stream class", new StreamTruncatedError("Anthropic"), "stream_truncated"],
    ["missing API key", new LoadAPIKeyError({ message: "no key" }), "authentication"],
    ["API call error", apiError(401, "Unauthorized"), "authentication"],
    ["structured cause", { error: { code: "rate_limit_exceeded" } }, "rate_limit"],
    // A structured shape without a known code falls through to the message rules.
    ["unknown structured code", Object.assign(new Error("network down"), { error: {} }), "network"],
    [
      "provider stream error typed request_too_large, with the SDK's 413",
      new StreamProviderError({ message: "too big", type: "request_too_large", statusCode: 413 }),
      "request_too_large",
    ],
    [
      "Anthropic request_too_large wrapped in a generic stream error",
      new StreamProviderError({
        message: 'Error: {"type":"error","error":{"type":"request_too_large","message":"x"}}',
        type: "error",
      }),
      "request_too_large",
    ],
    // OpenAI Responses' `error` event is typed `error` too, but the SDK gave it a status: a body
    // its message quotes is not a proxy's wrapper.
    [
      "an OpenAI error event that quotes an overload body keeps its own class",
      new StreamProviderError({
        message: 'You exceeded your current quota {"error":{"type":"overloaded_error"}}',
        type: "error",
        code: "insufficient_quota",
        statusCode: 429,
        data: { type: "error", code: "insufficient_quota" },
      }),
      "quota",
    ],
    // A stream event's type stands for its documented status, before its words.
    [
      "a rate_limit_error event that counts tokens is a rate limit",
      new StreamProviderError({
        message: "This request would exceed 450,000 input tokens per minute.",
        type: "rate_limit_error",
        statusCode: 429,
      }),
      "rate_limit",
    ],
    [
      "a billing_error event the SDK gives 400 is quota",
      new StreamProviderError({
        message: "credit too low",
        type: "billing_error",
        statusCode: 400,
      }),
      "quota",
    ],
    [
      "a timeout_error event without a status is server_error",
      new StreamProviderError({ message: "Request timed out", type: "timeout_error" }),
      "server_error",
    ],
    [
      "an event with neither a known type nor a status falls back to its words",
      new StreamProviderError({ message: "context window full", type: "mystery" }),
      "context_exceeded",
    ],
    ["plain error", new Error("boom"), "api"],
    ["a plain error that names an API key", new Error("Invalid API key: token"), "authentication"],
    ["non-error value", "boom", "unknown"],
  ];
  for (const [name, error, expected] of cases) {
    test(name, () => {
      expect(categorizeError(error)).toBe(expected);
    });
  }

  test("a RetryError surfaces a non-retryable cause and hides a transient one", () => {
    expect(categorizeError(retryError([apiError(402, "Payment required")]))).toBe("quota");
    expect(categorizeError(retryError([apiError(400, "Bad request")]))).toBe("retry_failed");
    expect(categorizeError(retryError([retryError([])]))).toBe("retry_failed");
    expect(categorizeError(retryError(["opaque"]))).toBe("retry_failed");
    expect(categorizeError(retryError([]))).toBe("retry_failed");
  });
});

describe("categorizeProviderFailure", () => {
  const cases: Array<[string, APICallError, StreamErrorType]> = [
    ["402 is quota", apiError(402, "Payment required"), "quota"],
    ["429 throttling is rate_limit", apiError(429, "Too many requests"), "rate_limit"],
    ["500 is server_error", apiError(500, "Internal error"), "server_error"],
    [
      "OpenAI model_not_found at any status",
      apiError(400, "x", { error: { code: "model_not_found" } }),
      "model_not_found",
    ],
    [
      "Anthropic not_found_error at 404",
      apiError(404, "x", { error: { type: "not_found_error" } }),
      "model_not_found",
    ],
    // A typed rejection fails the same way again; a gateway's untyped one keeps bounded retries.
    [
      "a typed 400 is rejected",
      apiError(400, "x", { error: { type: "not_found_error" } }),
      "request_rejected",
    ],
    [
      "Gemini's typed 403 is rejected",
      apiError(403, "Denied", { error: { code: 403, status: "PERMISSION_DENIED" } }),
      "request_rejected",
    ],
    [
      "a typed 400 that names an API key is authentication",
      apiError(400, "API key not valid", { error: { code: 400, status: "INVALID_ARGUMENT" } }),
      "authentication",
    ],
    [
      "a gateway's untyped 400 stays api",
      apiError(400, "Bad Request", { error: { message: "Bad Request", code: 400 } }),
      "api",
    ],
    [
      "OpenAI's lost previous response stays api",
      apiError(400, "x", {
        error: { type: "invalid_request_error", code: "previous_response_not_found" },
      }),
      "api",
    ],
    [
      "a typed 409 stays api",
      apiError(409, "Conflict", { error: { type: "conflict_error" } }),
      "api",
    ],
    [
      "a 500 that says not to retry is rejected",
      apiError(500, "Internal", { error: { type: "api_error" } }, { "x-should-retry": "false" }),
      "request_rejected",
    ],
    [
      "a 500 that says to retry is server_error",
      apiError(500, "Internal", undefined, { "x-should-retry": "true" }),
      "server_error",
    ],
    ["prompt is too long", apiError(400, "Prompt is too long"), "context_exceeded"],
    ["input is too long", apiError(400, "input is too long"), "context_exceeded"],
    [
      "token count exceeds the limit",
      apiError(400, "prompt token count of 9 exceeds the limit of 8"),
      "context_exceeded",
    ],
    ["token without a limit stays api", apiError(400, "token exceeds"), "api"],
    ["generic 400 is api", apiError(400, "Bad request"), "api"],
    ["a proxy's bare 413", apiError(413, "Request Entity Too Large"), "request_too_large"],
    [
      "Anthropic request_too_large type off 413",
      apiError(400, "x", { error: { type: "request_too_large" } }),
      "request_too_large",
    ],
    [
      "Google payload size",
      apiError(400, "Request payload size exceeds the limit: 20971520 bytes."),
      "request_too_large",
    ],
    [
      "a token overflow worded as too large stays context_exceeded",
      apiError(400, "Request too large: token count exceeds the limit of 128000"),
      "context_exceeded",
    ],
    [
      "OpenAI tokens-per-minute 429 stays rate_limit",
      apiError(429, "Request too large for gpt-4o on tokens per min (TPM): Limit 30000"),
      "rate_limit",
    ],
    [
      "too large for a model is not a byte limit",
      apiError(400, "Request too large for gpt-4o"),
      "api",
    ],
  ];
  for (const [name, error, expected] of cases) {
    test(name, () => {
      expect(categorizeProviderFailure(error)).toBe(expected);
    });
  }
});

describe("categorizeStructuredError", () => {
  const cases: Array<[string, unknown, StreamErrorType | null]> = [
    ["model_not_found code", { error: { code: "model_not_found" } }, "model_not_found"],
    ["not_found_error type", { error: { type: "not_found_error" } }, "model_not_found"],
    ["context length", { error: { code: "context_length_exceeded" } }, "context_exceeded"],
    ["rate limit", { error: { code: "rate_limit_exceeded" } }, "rate_limit"],
    ["request_too_large type", { error: { type: "request_too_large" } }, "request_too_large"],
    ["unknown code", { error: { code: "other" } }, null],
    ["null error", { error: null }, null],
    ["string error", { error: "nope" }, null],
    ["no error key", {}, null],
    ["null", null, null],
  ];
  for (const [name, error, expected] of cases) {
    test(name, () => {
      expect(categorizeStructuredError(error)).toBe(expected);
    });
  }
});

describe("categorizeErrorMessage", () => {
  // Rule order matters: each case's text also matches a later rule.
  const cases: Array<[string, Error, StreamErrorType]> = [
    [
      "truncation before network",
      new Error("stream closed before message_stop: network"),
      "stream_truncated",
    ],
    [
      "Google ADC file before token",
      new Error(
        "Unable to read the credential file specified by the GOOGLE_APPLICATION_CREDENTIALS environment variable: refresh_token"
      ),
      "authentication",
    ],
    [
      "AbortError name",
      Object.assign(new Error("network gone"), { name: "AbortError" }),
      "aborted",
    ],
    ["abort before network", new Error("fetch aborted"), "aborted"],
    ["fetch before token", new Error("fetch failed for token"), "network"],
    [
      "node-fetch connection failure before token",
      new Error("request to https://oauth2.googleapis.com/token failed, reason: ECONNRESET"),
      "network",
    ],
    [
      "request without failure stays on later rules",
      new Error("request to the token"),
      "context_exceeded",
    ],
    [
      "model does not exist before token",
      new Error("model x does not exist (token)"),
      "model_not_found",
    ],
    ["model doesn't exist", new Error("model doesn't exist"), "model_not_found"],
    ["model not found", new Error("model not found"), "model_not_found"],
    ["model access", new Error("you do not have access to this model"), "model_not_found"],
    ["model access short", new Error("you don't have access to the model"), "model_not_found"],
    ["model no access", new Error("model: no access"), "model_not_found"],
    ["model alone is not a match", new Error("model overloaded"), "api"],
    [
      "request too large before maximum",
      new Error("request exceeds the maximum allowed number of bytes"),
      "request_too_large",
    ],
    [
      "a too-large token overflow is a context overflow",
      new Error("request too large: maximum context length"),
      "context_exceeded",
    ],
    ["context before quota", new Error("context limit"), "context_exceeded"],
    ["too long", new Error("too long"), "context_exceeded"],
    ["maximum before limit", new Error("maximum limit"), "context_exceeded"],
    ["quota", new Error("quota reached"), "quota"],
    ["limit before key", new Error("key limit"), "quota"],
    ["insufficient balance", new Error("insufficient balance"), "quota"],
    ["add credits", new Error("please add credits"), "quota"],
    ["payment required", new Error("payment required"), "quota"],
    ["auth", new Error("unauthorized"), "authentication"],
    ["key", new Error("bad key"), "authentication"],
    ["other", new Error("boom"), "api"],
  ];
  for (const [name, error, expected] of cases) {
    test(name, () => {
      expect(categorizeErrorMessage(error)).toBe(expected);
    });
  }
});

describe("self-describing stream errors", () => {
  test("the attempt loop's own failures keep their message", () => {
    const empty = new EmptyStreamOutputError();
    expect(getSelfClassifiedStreamError(empty)).toEqual({
      error: empty.message,
      errorType: "empty_output",
    });
    expect(getSelfClassifiedStreamError(new Error("x"))).toBeNull();
  });

  test("only an exceeded context budget reports its details", () => {
    const details: ContextBudgetExceededError["details"] = {
      type: "context_budget_exceeded",
      model: "m",
      estimate: 2,
      hardCeiling: 1,
    };
    const exceeded = new ContextBudgetExceededError(details);
    expect(getContextBudgetStreamError(exceeded)).toEqual({
      error: exceeded.message,
      errorType: "context_budget_blocked",
      contextBudgetExceeded: details,
    });
    expect(getContextBudgetStreamError(new ContextBudgetBlockedError("b"))).toEqual({
      error: "b",
      errorType: "context_budget_blocked",
    });
    expect(getContextBudgetStreamError(new Error("x"))).toBeNull();
  });
});

describe("ModelRefusalError wording", () => {
  const refusal = (details?: { fallbackNote?: string; noFallbackCategory?: string }) =>
    new ModelRefusalError("anthropic:claude-fable-5-2", "refusal", details).message;

  test("a refusal that may fall back suggests a different model", () => {
    expect(refusal()).toContain("different model");
    expect(refusal({ fallbackNote: "Chain exhausted." })).toContain("Chain exhausted.");
  });

  // Anthropic gives these refusals no recommended fallback model and says the refusal stands, so
  // the text must send the user to the request, not to another model.
  test("reasoning_extraction explains its cause and never suggests another model", () => {
    const message = refusal({ noFallbackCategory: "reasoning_extraction" });
    expect(message).toContain("reasoning");
    expect(message).not.toContain("different model");
  });

  // Only reasoning_extraction has its explanation: a later no-fallback category must not show it.
  test("another no-fallback category gets neutral text, without that cause or another model", () => {
    const message = refusal({ noFallbackCategory: "a_future_category" });
    expect(message).not.toContain("reasoning");
    expect(message).not.toContain("different model");
    expect(message).toContain("change the request");
  });
});

describe("describeProviderStreamError", () => {
  const overload = apiError(529, "Overloaded");
  const base = { errorMessage: "raw", routeProvider: "" };

  test("names the missing model, without its provider prefix when it has one", () => {
    for (const [model, name] of [
      ["anthropic:sonnet-1m", "sonnet-1m"],
      ["bare-model", "bare-model"],
    ]) {
      const described = describeProviderStreamError({
        ...base,
        errorType: "model_not_found",
        actualError: new Error("x"),
        model,
      });
      expect(described).toStartWith(`Model '${name}' does not exist`);
    }
  });

  test("adds the base URL hint unless the rejection names an access program", () => {
    const describe400 = (data?: unknown) =>
      describeProviderStreamError({
        errorMessage: "raw",
        errorType: "api",
        actualError: apiError(400, "Bad request", data),
        model: "openai:gpt-x",
        routeProvider: "openai",
      });
    expect(describe400()).toBe(`raw\n\n${OPENAI_RESPONSES_BASE_URL_HINT}`);
    const accessProgram = describe400({
      error: { code: "invalid_access_program", message: "Nope." },
    });
    expect(accessProgram).toEndWith(" OpenAI: Nope.");
    expect(accessProgram).not.toContain(OPENAI_RESPONSES_BASE_URL_HINT);
  });

  // Xum sends Fast mode to any Anthropic endpoint and lets it answer (anthropicFastMode.ts), so
  // a rejection of a Fast request must point at the switch that fixes it.
  test("points a rejected Fast request at turning Fast mode off", () => {
    const rejected = (statusCode: number, speed?: string) =>
      new APICallError({
        message: "rejected",
        url: "https://llm-proxy.example.com/anthropic/v1/messages",
        requestBodyValues: { model: "claude-opus-5-5", ...(speed ? { speed } : {}) },
        statusCode,
        responseBody: "{}",
      });
    const described = (actualError: unknown, errorType: StreamErrorType = "request_rejected") =>
      describeProviderStreamError({
        ...base,
        errorType,
        actualError,
        model: "anthropic:claude-opus-5-5",
      });
    expect(described(rejected(400, "fast"))).toBe(`raw\n\n${FAST_MODE_REJECTED_HINT}`);
    expect(described(rejected(422, "fast"))).toContain(FAST_MODE_REJECTED_HINT);
    // The AI SDK's own retries wrap the rejection.
    expect(described(retryError([rejected(400, "fast")]))).toContain(FAST_MODE_REJECTED_HINT);
    // A standard request, a rate limit (Fast mode has its own limits) and a bad key are
    // not about the endpoint's Fast support.
    expect(described(rejected(400))).toBe("raw");
    expect(described(rejected(429, "fast"))).toBe("raw");
    expect(described(rejected(401, "fast"))).toBe("raw");
    // A generic untyped rejection (a proxy's 4xx) may be the endpoint refusing Fast mode.
    expect(described(rejected(400, "fast"), "api")).toContain(FAST_MODE_REJECTED_HINT);
    // A rejection already classified by its real cause is not about Fast mode: turning it off
    // would not help.
    for (const errorType of ["context_exceeded", "model_not_found", "quota"] as const) {
      expect(described(rejected(400, "fast"), errorType)).not.toContain(FAST_MODE_REJECTED_HINT);
    }
    // The Claude API names Fast mode when it is the cause, so its other rejections (an empty
    // text block, a bad tool schema) do not point at Fast mode.
    const firstParty = (message: string) =>
      new APICallError({
        message,
        url: "https://api.anthropic.com/v1/messages",
        requestBodyValues: { model: "claude-opus-4-7", speed: "fast" },
        statusCode: 400,
        responseBody: "{}",
      });
    expect(described(firstParty("text content blocks must be non-empty"))).toBe("raw");
    expect(described(firstParty("Fast mode is not supported for this model"))).toContain(
      FAST_MODE_REJECTED_HINT
    );
  });

  test("rewrites an overload only on Anthropic models", () => {
    const anthropic = describeProviderStreamError({
      ...base,
      errorType: "api",
      actualError: overload,
      model: "anthropic:claude-x",
    });
    expect(anthropic).toBe(
      "Anthropic is temporarily overloaded (HTTP 529). Please try again later."
    );
    const openai = describeProviderStreamError({
      ...base,
      errorType: "api",
      actualError: overload,
      model: "openai:gpt-x",
    });
    expect(openai).toBe("raw");
  });
});
