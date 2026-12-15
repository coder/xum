/**
 * Stream error classification: the stream failures the attempt loop raises
 * itself (an empty stream, a terminal refusal and a truncated stream), the
 * stream error type and user-facing message of every other failure
 * (buildStreamErrorPayload), and the reasoning-replay rejections that
 * recoveryPolicy repairs once.
 */
import {
  APICallError,
  LoadAPIKeyError,
  RetryError,
  StreamProviderError,
  type LanguageModel,
} from "ai";
import type { SendMessageError, StreamErrorType } from "@/common/types/errors";
import { isFirstPartyAnthropicBaseUrl } from "@/common/utils/ai/anthropicFastMode";
import { normalizeToCanonical } from "@/common/utils/ai/models";
import { getErrorMessage } from "@/common/utils/errors";
import { classify429Capacity } from "@/common/utils/errors/classify429Capacity";
import {
  ContextBudgetBlockedError,
  ContextBudgetExceededError,
} from "@/node/services/contextBudgetError";
import {
  extractErrorCode,
  extractPreviousResponseIdFromError,
  extractStatusCode,
} from "@/node/services/turnEngine/providerWire";
import { isAnthropicMessagesModel } from "@/node/services/turnEngine/StepPreparation";
import type { WorkspaceStreamInfo } from "@/node/services/turnEngine/turnState";
import { getOpenAIResponsesBaseUrlHint } from "@/node/services/utils/openAIResponsesBaseUrlHint";
import {
  coerceStreamErrorTypeForMessage,
  stripNoisyErrorPrefix,
  type StreamErrorPayload,
} from "@/node/services/utils/sendMessageError";
import { nodeClock } from "@/node/utils/hostClock";

const EMPTY_STREAM_OUTPUT_ERROR_MESSAGE =
  "The model ended the stream before producing any assistant-visible output. This usually means the upstream stream was dropped rather than completed normally. Xum will retry automatically when possible, and if retries keep failing you should try again or switch models.";

const STREAM_TRUNCATED_MESSAGE_SUFFIX =
  "stream closed unexpectedly before the response completed. Xum will retry automatically when possible, and if retries keep failing you should try again or switch models.";

export class EmptyStreamOutputError extends Error {
  constructor() {
    super(EMPTY_STREAM_OUTPUT_ERROR_MESSAGE);
    this.name = "EmptyStreamOutputError";
  }
}

/**
 * What a refusal in a category with no recommended fallback tells the user. Anthropic gives such
 * a category no fallback model and says "the refusal stands", so none of these suggests another
 * model: the request is what must change. Each category has its own cause:
 * Anthropic's refusals page says a reasoning_extraction refusal "usually" comes from wording
 * that asks for the model's reasoning in its reply, and that the wording "can sit in a system
 * prompt, a skill, or a tool description". A category without an entry gets the neutral text.
 */
const NO_FALLBACK_REFUSAL_TEXT: ReadonlyMap<string, string> = new Map([
  [
    "reasoning_extraction",
    "Retrying the same request will not help. This refusal usually comes from wording that asks the model to write out its reasoning in its reply. Check the prompt, AGENTS.md and the system prompt, skills, and tool descriptions, and ask for a short explanation instead.",
  ],
]);
const NEUTRAL_NO_FALLBACK_REFUSAL_TEXT =
  "Retrying the same request will not help: the refusal stands, so change the request.";

/**
 * Terminal provider refusal: the model declined to continue the turn. Unlike
 * EmptyStreamOutputError (a transport drop), retrying the same request will
 * likely refuse again, so this maps to the non-retryable "model_refusal" stream
 * error type.
 */
export class ModelRefusalError extends Error {
  constructor(
    model: string,
    finishReason: string,
    details: { fallbackNote?: string; noFallbackCategory?: string } = {}
  ) {
    const { fallbackNote, noFallbackCategory: category } = details;
    let advice =
      "Retrying the same request is unlikely to help; try rephrasing or a different model.";
    if (category !== undefined) {
      // mutation-equivalent: every NO_FALLBACK_REFUSAL_TEXT value is non-empty, so ?? and || agree
      advice = NO_FALLBACK_REFUSAL_TEXT.get(category) ?? NEUTRAL_NO_FALLBACK_REFUSAL_TEXT;
    }
    super(
      `The model refused to continue (finishReason: ${finishReason}): ${model}. ${advice}` +
        (fallbackNote ? ` ${fallbackNote}` : "")
    );
    this.name = "ModelRefusalError";
  }
}

export class StreamTruncatedError extends Error {
  readonly providerDisplayName: string;

  constructor(providerDisplayName: string) {
    super(`${providerDisplayName} ${STREAM_TRUNCATED_MESSAGE_SUFFIX}`);
    this.name = "StreamTruncatedError";
    this.providerDisplayName = providerDisplayName;
  }
}

function isStreamTruncatedMessage(message: string): boolean {
  const lowerMessage = message.toLowerCase();
  return (
    lowerMessage.includes("stream closed before message_stop") ||
    lowerMessage.includes("stream closed before terminal event") ||
    lowerMessage.includes("stream closed unexpectedly before the response completed")
  );
}

const REQUEST_TOO_LARGE_HINT =
  "The request is larger than the provider accepts, usually because of image or file attachments. Xum retries once without older tool attachments. If it fails again, compact the conversation (/compact) or clear it (/clear), and attach fewer or smaller files.";

/**
 * Xum sends Fast mode to every Anthropic endpoint rather than guessing which ones accept it
 * (anthropicFastMode.ts), so a rejected Fast request says how to recover: turn it off, or, for
 * an agent, relaunch the task at standard speed.
 */
export const FAST_MODE_REJECTED_HINT =
  'This request used Fast mode, which this provider or model may not support. Turn Fast mode off and retry (a task can be relaunched with speed "standard").';

/**
 * Statuses that reject the request itself. Bad credentials (401), billing (402), size (413) and
 * rate limits (429, which Fast mode has of its own) are not about whether the endpoint has Fast
 * mode.
 */
function isRequestRejectionStatus(statusCode: number | undefined): boolean {
  return (
    statusCode != null &&
    statusCode >= 400 &&
    statusCode < 500 &&
    ![401, 402, 408, 413, 429].includes(statusCode)
  );
}

/**
 * Whether the failure is a rejection of a request that sent Anthropic `speed: "fast"` and may
 * be about it. Any other endpoint's rejection may be (a proxy's error need not name the field);
 * the Claude API names Fast mode when it is the cause, so its other rejections are not.
 */
function isRejectedFastModeRequest(error: unknown): boolean {
  const failures = RetryError.isInstance(error) ? error.errors : [error];
  return failures.some(
    (failure) =>
      APICallError.isInstance(failure) &&
      isRequestRejectionStatus(failure.statusCode) &&
      (failure.requestBodyValues as { speed?: unknown } | undefined)?.speed === "fast" &&
      (!isFirstPartyAnthropicBaseUrl(failure.url) ||
        /\bspeed\b|fast[\s_-]?mode/i.test(`${failure.message} ${failure.responseBody ?? ""}`))
  );
}

/** The hint that says how to recover from a failure whose cause the user can act on. */
function appendRecoveryHint(
  errorMessage: string,
  errorType: StreamErrorType,
  error: unknown
): string {
  if (errorType === "request_too_large") return `${errorMessage}\n\n${REQUEST_TOO_LARGE_HINT}`;
  // Only an unexplained rejection can be the endpoint refusing Fast mode. One already classified
  // by its cause (a full context window, an unknown model, quota) fails the same way at
  // standard speed, so pointing at Fast mode would mislead.
  if (
    (errorType === "request_rejected" || errorType === "api") &&
    isRejectedFastModeRequest(error)
  ) {
    return `${errorMessage}\n\n${FAST_MODE_REJECTED_HINT}`;
  }
  return errorMessage;
}

// Lowercased prefix that google-auth-library puts on every failure to read or parse
// the GOOGLE_APPLICATION_CREDENTIALS file.
const GOOGLE_ADC_ENV_FILE_ERROR_PREFIX =
  "unable to read the credential file specified by the google_application_credentials environment variable";

// OpenAI rejections of Cyber mode's access_programs.cyber value
// (https://developers.openai.com/api/docs/guides/daybreak). OpenAI's own
// message names the required program or approval level, so it is kept.
const OPENAI_ACCESS_PROGRAM_ERROR_HINTS: Record<string, string> = {
  invalid_access_program: "This model needs a different OpenAI Daybreak access program.",
  // OpenAI also returns this for Daybreak models whose reduced refusals need
  // approval the project lacks, so do not claim the model has no Daybreak.
  unsupported_access_program:
    "OpenAI did not accept Cyber mode for this model. Turn off Cyber in the thinking menu to use standard safeguards.",
  access_program_not_enabled:
    "The OpenAI API key's project does not have this Daybreak program enabled. Ask your OpenAI organization admin, or turn off Cyber in the thinking menu to use standard safeguards.",
};

type AccessProgramBody = { error?: { code?: unknown; message?: unknown } } | undefined;

/** The code of an OpenAI access-program rejection in a failure's body, or null. */
function openAIAccessProgramCode(failure: { data?: unknown }): string | null {
  const code = (failure.data as AccessProgramBody)?.error?.code;
  return Object.keys(OPENAI_ACCESS_PROGRAM_ERROR_HINTS).find((known) => known === code) ?? null;
}

/** An access-program rejection, after the SDK's retries too, with OpenAI's own explanation. */
function getOpenAIAccessProgramError(error: unknown): { code: string; message: string } | null {
  const apiError =
    RetryError.isInstance(error) && error.lastError != null ? error.lastError : error;
  if (!APICallError.isInstance(apiError)) return null;
  const code = openAIAccessProgramCode(apiError);
  if (code == null) return null;
  const message = (apiError.data as AccessProgramBody)?.error?.message;
  return { code, message: typeof message === "string" ? message : apiError.message };
}

// OpenAI Responses rejecting replayed reasoning. Exact item type on purpose:
// `rs_` is a reasoning item; message/tool items use other prefixes.
const OPENAI_REASONING_ITEM_NOT_FOUND_PATTERN = /Item with id 'rs_[A-Za-z0-9_-]+' not found/;
// "The encrypted content [for item rs_…] <blob> could not be verified. Reason: …"
const OPENAI_ENCRYPTED_CONTENT_UNVERIFIED_PATTERN =
  /encrypted content\b[\s\S]*?\bcould not be verified/;
// Anthropic rejecting a replayed thinking signature, e.g. Opus 5.5 binding the
// block to a system prompt or tool list that has since changed (the memory
// index lives there). Routes without the drop_block control
// (Coder gateway, custom providers) otherwise fail every retry identically.
const ANTHROPIC_THINKING_SIGNATURE_INVALID_PATTERN = /Invalid `signature` in `thinking` block/;
// Anthropic rejecting a replayed thinking block as changed. A row stored while a refusal
// fallback still kept the refused response's output replays that response's thinking and
// the fallback's as one assistant message, which fails every retry identically.
const ANTHROPIC_THINKING_MODIFIED_PATTERN =
  /blocks in the latest assistant message cannot be modified/;

/**
 * The provider's Retry-After in ms from a failed request's response headers, or null when it
 * sent none (or an unusable value). Parsed like the AI SDK's own retry loop
 * (`getRetryDelayInMs` in `ai`): `retry-after-ms` first, then `retry-after` as seconds or an
 * HTTP date. Header names are lowercase: the SDK collects them from a fetch Headers object.
 */
function getProviderRetryAfterMs(headers: Readonly<Record<string, string>> = {}): number | null {
  const retryAfterMs = Number.parseFloat(headers["retry-after-ms"] ?? "");
  const retryAfter = headers["retry-after"] ?? "";
  const seconds = Number.parseFloat(retryAfter);
  let ms = retryAfterMs;
  if (Number.isNaN(ms)) {
    // Wall clock: the header is an HTTP date (#7282).
    ms = Number.isNaN(seconds) ? Date.parse(retryAfter) - nodeClock.nowMs() : seconds * 1000;
  }
  // A negative value (or a date in the past) is no Retry-After: the backoff decides.
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

type StreamErrorClass = Pick<StreamErrorPayload, "error" | "contextBudgetExceeded"> & {
  errorType: StreamErrorType;
};

/**
 * The attempt loop's own failures (streamErrors.ts): each class names its
 * stream error type, and its message is already user-facing.
 */
export function getSelfClassifiedStreamError(error: unknown): StreamErrorClass | null {
  if (error instanceof EmptyStreamOutputError) {
    return { error: error.message, errorType: "empty_output" };
  }
  if (error instanceof ModelRefusalError) {
    return { error: error.message, errorType: "model_refusal" };
  }
  if (error instanceof StreamTruncatedError) {
    return { error: error.message, errorType: "stream_truncated" };
  }
  return null;
}

/** Context-budget refusals keep their own message; an exceeded budget also reports its details. */
export function getContextBudgetStreamError(error: unknown): StreamErrorClass | null {
  if (error instanceof ContextBudgetBlockedError) {
    return { error: error.message, errorType: "context_budget_blocked" };
  }
  if (error instanceof ContextBudgetExceededError) {
    return {
      error: error.message,
      errorType: "context_budget_blocked",
      contextBudgetExceeded: error.details,
    };
  }
  return null;
}

/**
 * Rewrites a provider error's message into user-facing text. Runs after categorizeError, and
 * never changes the type: the message is for the user, the type for the retry.
 */
export function describeProviderStreamError(input: {
  errorMessage: string;
  errorType: StreamErrorType;
  actualError: unknown;
  model: string;
  routeProvider: string;
}): string {
  const { actualError, model, errorType } = input;
  let { errorMessage } = input;

  // Enhance previous-response and model-not-found error messages
  if (extractPreviousResponseIdFromError(actualError)) {
    errorMessage = "OpenAI lost the previous response state while streaming. Retry to continue.";
  }
  if (errorType === "model_not_found") {
    // Extract model name from model string (e.g., "anthropic:sonnet-1m" -> "sonnet-1m")
    const [, modelName] = model.split(":");
    errorMessage = `Model '${modelName || model}' does not exist or is not available. Please check your model selection.`;
  }
  const accessProgramError = getOpenAIAccessProgramError(actualError);
  if (accessProgramError != null) {
    errorMessage = `${OPENAI_ACCESS_PROGRAM_ERROR_HINTS[accessProgramError.code]} OpenAI: ${accessProgramError.message}`;
  }

  // Normalize Anthropic overload errors (HTTP 529 / overloaded_error) into a stable,
  // user-friendly message. categorizeError already gave them server_error.
  const isAnthropic = normalizeToCanonical(model).startsWith("anthropic:");
  if (isAnthropic && isAnthropicOverloadError(actualError)) {
    errorMessage = "Anthropic is temporarily overloaded (HTTP 529). Please try again later.";
  }

  errorMessage = appendRecoveryHint(errorMessage, errorType, actualError);

  const openAIResponsesBaseUrlHint = getOpenAIResponsesBaseUrlHint({
    providerId: input.routeProvider,
    error: actualError,
  });
  // An access-program rejection proves the endpoint speaks Responses.
  if (openAIResponsesBaseUrlHint && accessProgramError == null) {
    errorMessage = `${errorMessage}\n\n${openAIResponsesBaseUrlHint}`;
  }
  return errorMessage;
}

/**
 * What the classifier reads of a failed provider request: an HTTP error response (APICallError)
 * or an error event inside a 200 stream (streamEventFailure).
 */
type ProviderFailure = Pick<APICallError, "statusCode" | "data" | "message"> &
  Partial<Pick<APICallError, "responseBody" | "responseHeaders">>;

/**
 * The status Anthropic documents for each error type (https://docs.claude.com/en/api/errors). A
 * stream error event has no HTTP status of its own: the SDK infers one for some types (none for
 * timeout_error, 400 for billing_error), and none when a proxy wraps the event in a generic one,
 * so the type stands for its status: a wrapped request_too_large whose message names an API key
 * or tokens is still a byte limit.
 */
const DOCUMENTED_ERROR_TYPE_STATUS: Readonly<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

/**
 * A mid-stream error event as a provider failure, classified by its type and status before its
 * words (Decision by Thomas Kosiewski, 2026-12-06): a rate_limit_error whose message counts
 * "input tokens per minute" is a rate limit, not a full context window. Undefined when the event
 * has neither, so only its message can tell.
 */
function streamEventFailure(error: StreamProviderError): ProviderFailure | undefined {
  const type = wrappedAnthropicErrorType(error) ?? error.type;
  const statusCode =
    type !== undefined && Object.hasOwn(DOCUMENTED_ERROR_TYPE_STATUS, type)
      ? DOCUMENTED_ERROR_TYPE_STATUS[type]
      : error.statusCode;
  if (statusCode === undefined) return undefined;
  return { statusCode, message: error.message, data: { error: { type, code: error.code } } };
}

function isModelNotFoundFailure(failure: ProviderFailure): boolean {
  const error = hasErrorType(failure.data) ? failure.data.error : null;
  return (
    // OpenAI: error.code === 'model_not_found'. The status has flipped between 400 and
    // 404 over time, so key on the code rather than the status.
    error?.code === "model_not_found" ||
    // Anthropic: 404 with error.type === 'not_found_error'
    (failure.statusCode === 404 && error?.type === "not_found_error")
  );
}

/**
 * A request body over a byte limit: the provider's (Anthropic 413 `request_too_large`, Google
 * "Request payload size exceeds the limit") or a proxy's (a bare 413, as nginx or a gateway
 * sends it). Bytes, not tokens: context_exceeded recovery does not shrink attachments. OpenAI's
 * "Request too large for <model> ... on tokens per min" is a 429 rate limit, so the bare phrase
 * only counts when no "for" follows it. Text about tokens or context is a context overflow
 * (some gateways say "request too large: maximum token limit exceeded").
 */
const REQUEST_TOO_LARGE_PATTERN =
  /request entity too large|payload too large|request_too_large|request too large(?! for)|request payload size exceeds|exceeds the maximum allowed number of bytes/i;
const TOKEN_LIMIT_PATTERN = /token|context/i;

function isRequestTooLargeMessage(message: string): boolean {
  return REQUEST_TOO_LARGE_PATTERN.test(message) && !TOKEN_LIMIT_PATTERN.test(message);
}

function isRequestTooLargeFailure(failure: ProviderFailure): boolean {
  if (failure.statusCode === 413) return true;
  if (hasErrorType(failure.data) && failure.data.error.type === "request_too_large") return true;
  return [failure.responseBody, failure.message].some(
    (text) => typeof text === "string" && isRequestTooLargeMessage(text)
  );
}

/** Context exceeded errors (Anthropic + OpenAI-compatible / Copilot). */
function isContextExceededFailure(failure: ProviderFailure): boolean {
  const msgLower = failure.message.toLowerCase();
  // Anthropic: "prompt is too long" / "input is too long"
  // Copilot / OpenAI-compatible: "prompt token count of X exceeds the limit of Y"
  return (
    msgLower.includes("prompt is too long") ||
    msgLower.includes("input is too long") ||
    (msgLower.includes("token") && msgLower.includes("exceeds") && msgLower.includes("limit"))
  );
}

/**
 * The 4xx that a retry can get past: a timeout (408), a conflict (409), and OpenAI's lost
 * previous response, whose docs say "Retry with full input context" (the retry sends it).
 */
function isRetryableRejection(failure: ProviderFailure): boolean {
  return (
    failure.statusCode === 408 ||
    failure.statusCode === 409 ||
    (hasErrorType(failure.data) && failure.data.error.code === "previous_response_not_found")
  );
}

/**
 * A body the provider typed: `error.type` (Anthropic, OpenAI) or `error.status` (Gemini). A
 * gateway's own body (a message and a code) is not typed.
 */
function hasProviderErrorType(data: unknown): boolean {
  const error: { type?: unknown; status?: unknown } | undefined = hasErrorType(data)
    ? data.error
    : undefined;
  return typeof error?.type === "string" || typeof error?.status === "string";
}

/** The class a failure's status alone decides, or null when the status leaves it open. */
function categorizeByStatus(failure: ProviderFailure): StreamErrorType | null {
  const { statusCode } = failure;
  if (statusCode === 401) return "authentication";
  // Daybreak access-program rejections are deterministic: a retry resends
  // the same program. Like a bad key, the user must change provider config
  // or turn Cyber off, so reuse the non-retryable authentication class.
  if (openAIAccessProgramCode(failure) != null) return "authentication";
  // 402 (Payment Required) signals a billing problem on the provider account.
  // Treat as non-retryable quota. Some providers also encode quota failures as
  // 429, so classify 429 by payload intent instead of status code alone.
  if (statusCode === 402) return "quota";
  if (statusCode === 429) {
    return classify429Capacity({
      message: failure.message,
      data: failure.data,
      responseBody: failure.responseBody,
    });
  }
  return (statusCode ?? 0) >= 500 ? categorizeServerFailure(failure) : null;
}

/** Anthropic: a 5xx is retried unless the response says x-should-retry: false. */
function categorizeServerFailure(failure: ProviderFailure): StreamErrorType {
  return failure.responseHeaders?.["x-should-retry"] === "false"
    ? "request_rejected"
    : "server_error";
}

/** The class of a failure the provider rejected (a 4xx, or no status at all). */
function categorizeRejection(failure: ProviderFailure): StreamErrorType {
  if (isRequestTooLargeFailure(failure)) return "request_too_large";
  // Check for model_not_found errors (OpenAI and Anthropic)
  if (isModelNotFoundFailure(failure)) return "model_not_found";
  if (isContextExceededFailure(failure)) return "context_exceeded";
  if (isRetryableRejection(failure)) return "api";
  // A typed rejection fails the same way again; a gateway's untyped 4xx keeps the bounded `api`
  // retries (Decision by Thomas Kosiewski, 2026-12-06).
  const rejected = hasProviderErrorType(failure.data) ? "request_rejected" : "api";
  return coerceStreamErrorTypeForMessage(rejected, failure.message);
}

export function categorizeProviderFailure(failure: ProviderFailure): StreamErrorType {
  return categorizeByStatus(failure) ?? categorizeRejection(failure);
}

/** A failure's stream error type and, for a rate limit, the provider's Retry-After in ms. */
export interface FailureRetryClass {
  errorType: StreamErrorType;
  retryAfterMs: number | null;
}

/**
 * The retry class of a failure that carries a documented signal: an HTTP error response, a stream
 * error event with a type or a status, or either after the AI SDK's own retries. Undefined for
 * every other failure, which only its words can classify (categorizeError).
 */
export function classifyDocumentedFailure(error: unknown): FailureRetryClass | undefined {
  if (RetryError.isInstance(error)) {
    // The SDK retried a retryable status and gave up. A generic rejection says that it did
    // (retry_failed); any other class, a never-retried one above all, stays as it is.
    const last = classifyDocumentedFailure(error.lastError);
    return last?.errorType === "api" ? { ...last, errorType: "retry_failed" } : last;
  }
  const failure = APICallError.isInstance(error)
    ? error
    : StreamProviderError.isInstance(error)
      ? streamEventFailure(error)
      : undefined;
  if (failure === undefined) return undefined;
  const errorType = categorizeProviderFailure(failure);
  // The AI SDK honors Retry-After only for its own short in-request retries; once they are
  // exhausted, Xum's auto-retry must not come back sooner than the provider asked.
  const retryAfterMs =
    errorType === "rate_limit" ? getProviderRetryAfterMs(failure.responseHeaders) : null;
  return { errorType, retryAfterMs };
}

/** The retry class of any failure: its documented signals first, else its words. */
function failureRetryClass(error: unknown): FailureRetryClass {
  return (
    classifyDocumentedFailure(error) ?? { errorType: categorizeError(error), retryAfterMs: null }
  );
}

function categorizeRetryError(error: RetryError): StreamErrorType {
  // The AI SDK wraps the underlying error(s) in RetryError when it exhausts its internal retries.
  // If the underlying error is deterministically non-retryable (e.g. model_not_found), we should
  // surface that classification so the frontend auto-retry loop stops.
  //
  // Keep returning retry_failed for generic/transient failures so the UI still communicates that
  // the SDK already retried and gave up.
  const underlyingType = error.lastError ? categorizeError(error.lastError) : "unknown";
  if (
    underlyingType !== "unknown" &&
    underlyingType !== "api" &&
    underlyingType !== "retry_failed"
  ) {
    return underlyingType;
  }
  return "retry_failed";
}

/**
 * OpenAI/Anthropic structured error format (from error.cause), or null when
 * the error has none of the known codes.
 * Structure: { error: { code: 'context_length_exceeded', type: '...', message: '...' } }
 */
export function categorizeStructuredError(error: unknown): StreamErrorType | null {
  if (!hasErrorType(error)) return null;
  const structuredError = error.error;
  // Model not found
  if (structuredError.code === "model_not_found" || structuredError.type === "not_found_error") {
    return "model_not_found";
  }
  // OpenAI context length errors have code: 'context_length_exceeded'
  if (structuredError.code === "context_length_exceeded") return "context_exceeded";
  if (structuredError.type === "request_too_large") return "request_too_large";
  // Check for other specific error codes/types
  if (structuredError.code === "rate_limit_exceeded") return "rate_limit";
  return null;
}

function isNetworkErrorMessage(message: string): boolean {
  return (
    message.includes("network") ||
    message.includes("fetch") ||
    // node-fetch's text for a failed connection, which google-auth-library's HTTP client
    // (gaxios) keeps. Its URL can be Google's OAuth token endpoint, and the "token" rule
    // below would read that as a context window error.
    (message.startsWith("request to ") && message.includes(" failed, reason: "))
  );
}

function isModelNotFoundMessage(message: string): boolean {
  return (
    message.includes("model") &&
    (message.includes("does not exist") ||
      message.includes("doesn't exist") ||
      message.includes("not found") ||
      message.includes("do not have access") ||
      message.includes("don't have access") ||
      message.includes("no access"))
  );
}

function isContextExceededMessage(message: string): boolean {
  return (
    message.includes("token") ||
    message.includes("context") ||
    message.includes("too long") ||
    message.includes("maximum")
  );
}

function isQuotaMessage(message: string): boolean {
  return (
    message.includes("quota") ||
    message.includes("limit") ||
    message.includes("insufficient balance") ||
    message.includes("add credits") ||
    message.includes("payment required")
  );
}

function isAuthenticationMessage(message: string): boolean {
  return message.includes("auth") || message.includes("key");
}

/** Fall back to string matching for other errors. Rule order matters: the first match wins. */
export function categorizeErrorMessage(error: Error): StreamErrorType {
  const message = error.message.toLowerCase();
  if (isStreamTruncatedMessage(message)) return "stream_truncated";
  // google-auth-library could not turn the GOOGLE_APPLICATION_CREDENTIALS file into
  // a credential (Google Vertex AI). It reads the file locally, so a retry fails the
  // same way, and the keyword rules below misread its text ("refresh_token").
  if (message.startsWith(GOOGLE_ADC_ENV_FILE_ERROR_PREFIX)) return "authentication";
  if (error.name === "AbortError" || message.includes("abort")) return "aborted";
  if (isNetworkErrorMessage(message)) return "network";
  if (isModelNotFoundMessage(message)) return "model_not_found";
  // Before the context rule: Anthropic's byte-limit text says "maximum".
  if (isRequestTooLargeMessage(message)) return "request_too_large";
  if (isContextExceededMessage(message)) return "context_exceeded";
  if (isQuotaMessage(message)) return "quota";
  if (isAuthenticationMessage(message)) return "authentication";
  return "api";
}

/**
 * Categorizes errors for better error handling (used for event emission)
 */
export function categorizeError(error: unknown): StreamErrorType {
  if (error instanceof ContextBudgetExceededError || error instanceof ContextBudgetBlockedError)
    return "context_budget_blocked";
  if (error instanceof StreamTruncatedError) {
    return "stream_truncated";
  }
  // Use AI SDK error type guards first
  if (LoadAPIKeyError.isInstance(error)) return "authentication";
  const documented = classifyDocumentedFailure(error);
  if (documented != null) return documented.errorType;
  if (RetryError.isInstance(error)) return categorizeRetryError(error);
  const structuredType = categorizeStructuredError(error);
  if (structuredType != null) return structuredType;
  // Only the words are left. A message that names an API key outranks the other wording rules.
  const worded = error instanceof Error ? categorizeErrorMessage(error) : "unknown";
  return coerceStreamErrorTypeForMessage(worded, getErrorMessage(error));
}

// Use the resolved SDK model, not the requested prefix: OpenAI Responses can
// arrive through direct, custom, or Coder routes. xAI Responses and OpenRouter
// chat-completions models must not enter this recovery path.
function isOpenAIResponsesModel(model: LanguageModel): boolean {
  if (typeof model === "string") return false;
  return model.provider === "openai.responses";
}

/** `{ error: { code, type } }`, the error body shape of the OpenAI and Anthropic APIs. */
function hasErrorType(data: unknown): data is { error: { code?: string; type?: string } } {
  return (
    typeof data === "object" &&
    data !== null &&
    "error" in data &&
    typeof data.error === "object" &&
    data.error !== null
  );
}

/**
 * The error type of an Anthropic error body embedded in a generic stream error's text. A proxy
 * in front of Anthropic can wrap the provider's error event in a generic one (`type: "error"`),
 * as in `unknown stream error: received error while streaming: {"type":"error","error":{...}}`.
 * Only that wrapper counts: a typed error (an invalid_request_error) can echo request text,
 * such as a tool description, that holds an overload body. So can an OpenAI Responses `error`
 * event, whose type is `error` too, but the SDK reads a status off its code; the wrapper has none.
 */
function wrappedAnthropicErrorType(error: StreamProviderError): string | undefined {
  if (error.type !== "error" || error.statusCode !== undefined) return undefined;
  const message = error.message;
  try {
    // With no "{" this parses the last character alone: a digit or a throw, never an error body.
    const body: unknown = JSON.parse(message.slice(message.indexOf("{")));
    return hasErrorType(body) ? body.error.type : undefined;
  } catch {
    return undefined;
  }
}

/** A mid-stream provider error of `type`, typed as such or wrapped by a proxy. */
function isStreamProviderErrorOfType(error: unknown, type: string): boolean {
  return (
    StreamProviderError.isInstance(error) &&
    (error.type === type || wrappedAnthropicErrorType(error) === type)
  );
}

function isOverloadedApiCallError(error: APICallError): boolean {
  return (
    error.statusCode === 529 ||
    (hasErrorType(error.data) && error.data.error.type === "overloaded_error")
  );
}

/** An Anthropic overload (HTTP 529 / overloaded_error), before the request or mid-stream. */
function isAnthropicOverloadError(error: unknown): boolean {
  if (APICallError.isInstance(error)) return isOverloadedApiCallError(error);
  if (RetryError.isInstance(error)) {
    return APICallError.isInstance(error.lastError) && isOverloadedApiCallError(error.lastError);
  }
  if (StreamProviderError.isInstance(error)) {
    return error.statusCode === 529 || isStreamProviderErrorOfType(error, "overloaded_error");
  }
  return false;
}

/**
 * True when the error's response body or message matches pattern. Gateways can drop the
 * structured code and forward only the message.
 */
function errorMentions(error: unknown, pattern: RegExp): boolean {
  const texts = [
    APICallError.isInstance(error) ? error.responseBody : undefined,
    error instanceof Error ? error.message : undefined,
  ];
  return texts.some((text) => typeof text === "string" && pattern.test(text));
}

/** The data of an SSE response whose stream failed: an `error` or `response.failed` frame. */
function isFailedStreamFrame(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    (data.type === "error" || data.type === "response.failed")
  );
}

/** A WebSocket/SSE validation error: a stream error frame, or an SSE response that failed. */
function isStreamValidationError(error: unknown): boolean {
  if (StreamProviderError.isInstance(error)) return true;
  return (
    APICallError.isInstance(error) &&
    error.responseHeaders?.["content-type"]?.startsWith("text/event-stream") === true &&
    isFailedStreamFrame(error.data)
  );
}

/**
 * The statuses an OpenAI reasoning-replay rejection arrives with. WebSocket/SSE validation
 * errors have no HTTP failure status: the SDK assigns 500 to code-less frames, including
 * missing reasoning references.
 */
function hasOpenAIReplayRejectionStatus(error: unknown, statusCode: number | undefined): boolean {
  if (statusCode === 400 || statusCode === 404) return true;
  return statusCode === 500 && isStreamValidationError(error);
}

function isOpenAIReplayRejection(error: unknown): boolean {
  return (
    extractErrorCode(error) === "invalid_encrypted_content" ||
    errorMentions(error, OPENAI_REASONING_ITEM_NOT_FOUND_PATTERN) ||
    errorMentions(error, OPENAI_ENCRYPTED_CONTENT_UNVERIFIED_PATTERN)
  );
}

// These deterministic rejections survive encrypted-only replay: cross-org
// blobs and same-turn reasoning references from a flapping route. Keep the
// match narrow so unrelated provider errors retain their normal retry policy.
// Returns the providerOptions namespace whose replayed reasoning was rejected.
export function getReasoningReplayRejection(
  error: unknown,
  model: LanguageModel
): "openai" | "anthropic" | null {
  // The SDK can exhaust its own retries on a synthetic stream-error 500.
  // Classify only the final cause; earlier failures must not taint a later one.
  const cause: unknown = RetryError.isInstance(error) ? error.lastError : error;
  const statusCode = extractStatusCode(cause);
  if (isAnthropicMessagesModel(model)) {
    return statusCode === 400 &&
      (errorMentions(cause, ANTHROPIC_THINKING_SIGNATURE_INVALID_PATTERN) ||
        errorMentions(cause, ANTHROPIC_THINKING_MODIFIED_PATTERN))
      ? "anthropic"
      : null;
  }
  if (!hasOpenAIReplayRejectionStatus(cause, statusCode) || !isOpenAIResponsesModel(model)) {
    return null;
  }
  return isOpenAIReplayRejection(cause) ? "openai" : null;
}

export function buildStreamErrorPayload(
  streamInfo: WorkspaceStreamInfo,
  error: unknown
): StreamErrorPayload & { errorType: StreamErrorType } {
  const messageId = streamInfo.messageId;
  const acpPromptId = streamInfo.initialMetadata?.acpPromptId;
  const selfClassified = getSelfClassifiedStreamError(error);
  if (selfClassified != null) {
    return { messageId, ...selfClassified, acpPromptId };
  }

  // For categorization, use the cause if available (preserves the original error structure)
  const actualError: unknown = error instanceof Error && error.cause ? error.cause : error;

  const contextBudget = getContextBudgetStreamError(actualError);
  if (contextBudget != null) {
    return { messageId, ...contextBudget, acpPromptId };
  }

  const retryClass = failureRetryClass(actualError);
  let errorType = retryClass.errorType;

  // A matching rejection that reaches failure handling is final: the one-shot
  // repair (retryStreamWithoutReasoningReplay) already ran, or was
  // unsafe/no-op. Its generic `api` class is auto-retryable, and every outer
  // retry would resend the same rejected input, so classify it terminal.
  // Only this exact shape is reclassified; a later 503/401/429 keeps its own.
  if (getReasoningReplayRejection(error, streamInfo.request.model) != null) {
    errorType = "reasoning_rejected";
  }

  const errorMessage = describeProviderStreamError({
    // Extract error message (errors thrown from 'error' parts already have the correct message)
    // Apply prefix stripping to remove noisy "undefined: " prefixes from provider errors
    errorMessage: stripNoisyErrorPrefix(getErrorMessage(error)),
    errorType,
    actualError,
    model: streamInfo.model,
    // The route provider identifies whose config served the request. The
    // canonical model would misattribute gateway routes: openrouter:openai/x
    // canonicalizes to openai:x but never uses the openai base URL.
    routeProvider: streamInfo.initialMetadata?.routeProvider ?? "",
  });

  const retryAfterMs = errorType === "rate_limit" ? retryClass.retryAfterMs : null;

  return {
    messageId,
    error: errorMessage,
    errorType,
    acpPromptId,
    ...(retryAfterMs != null ? { retryAfterMs } : {}),
  };
}

/**
 * Converts errors to strongly-typed SendMessageError
 */
export function convertToSendMessageError(error: unknown): SendMessageError {
  // Check for specific AI SDK errors using type guards
  if (LoadAPIKeyError.isInstance(error)) {
    return {
      type: "api_key_not_found",
      provider: "anthropic", // We can infer this from LoadAPIKeyError context
    };
  }

  // Fallback for unknown errors
  const message = getErrorMessage(error);
  return { type: "unknown", raw: message };
}
