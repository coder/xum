import type { DisplayedMessage } from "@/common/types/message";
import type { StreamErrorType } from "@/common/types/errors";
import type { RuntimeStatusEvent, StreamAbortReasonSnapshot } from "@/common/types/stream";
import { isCompletedSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";

/**
 * Debug flag to force all errors to be retryable.
 * Set in browser console: window.__MUX_FORCE_ALL_RETRYABLE = true
 *
 * Useful for testing retry/backoff logic without needing to simulate
 * specific network conditions or rate limits.
 *
 * Note: If you set this flag after an error occurs, you may need to
 * trigger a manual retry first (click "Retry" button) to clear the
 * stored non-retryable error state.
 */
const FORCE_ALL_RETRYABLE_FLAG = "__MUX_FORCE_ALL_RETRYABLE";

export const PENDING_STREAM_START_GRACE_PERIOD_MS = 15000; // 15 seconds

/**
 * Check if the debug flag to force all errors to be retryable is enabled.
 *
 * Uses globalThis instead of window so this utility stays safe for backend usage.
 */
function isForceAllRetryableEnabled(): boolean {
  const runtime = globalThis as typeof globalThis & {
    __MUX_FORCE_ALL_RETRYABLE?: boolean;
  };

  return runtime[FORCE_ALL_RETRYABLE_FLAG] === true;
}

/**
 * Error types that should NOT be auto-retried because they require user action
 * These errors won't resolve on their own - the user must fix the underlying issue
 */
const PROVIDER_CONFIG_FIXABLE_STREAM_ERRORS = [
  "authentication", // Bad API key - user must fix credentials
  "quota", // Billing/usage limits - user must upgrade or wait for reset
] as const satisfies readonly StreamErrorType[];

const PROVIDER_CONFIG_FIXABLE_SEND_ERRORS = [
  "api_key_not_found",
  "oauth_not_connected",
  "provider_disabled",
] as const;

const NON_RETRYABLE_STREAM_ERRORS = [
  ...PROVIDER_CONFIG_FIXABLE_STREAM_ERRORS,
  "model_not_found", // Invalid model - user must select different model
  "context_exceeded", // Message too long - user must reduce context
  "context_budget_blocked", // Local preflight failed; retrying unchanged cannot fit
  "aborted", // User cancelled - should not auto-retry
  "runtime_not_ready", // Container/runtime unavailable - permanent failure
  "model_refusal", // Provider declined to answer - retrying the same request will refuse again
  "agent_resolution", // Strict explicit-agent contract failure - deterministic, retrying reproduces it
  "reasoning_rejected", // In-stream repair failed or was unsafe; repeating the same input cannot recover
  "session_tape_replay", // The tape cannot be served; a retry is refused again
  "plugin_blocked", // The plugin refuses the same message again
  "nothing_to_send", // No row reaches the model; the same history refuses again
  // The provider typed the rejection or said not to retry: the same request fails the same way.
  // Untyped gateway 4xx stay `api` (Decision by Thomas Kosiewski, 2026-12-06).
  "request_rejected",
] as const satisfies readonly StreamErrorType[];

/**
 * Retryable stream errors that an identical request usually reproduces: RetryManager retries
 * each at most this many times in a row, then abandons and leaves the error to the user.
 */
const CONSECUTIVE_AUTO_RETRY_LIMITS: Partial<Record<StreamErrorType, number>> = {
  // The retry is smaller (AgentSession drops older tool attachments); another one is not.
  request_too_large: 1,
  // Unclassified provider rejections, mostly 4xx. Bounded so one cannot retry for hours.
  api: 10,
};

/** How many consecutive auto-retries an error type gets, or undefined for no limit. */
export function getConsecutiveAutoRetryLimit(type: string): number | undefined {
  if (isForceAllRetryableEnabled()) return undefined;
  return Object.hasOwn(CONSECUTIVE_AUTO_RETRY_LIMITS, type)
    ? CONSECUTIVE_AUTO_RETRY_LIMITS[type as StreamErrorType]
    : undefined;
}

const NON_RETRYABLE_STREAM_ERROR_SET = new Set<string>(NON_RETRYABLE_STREAM_ERRORS);
/** Stream errors after which no resume can help (computeHasInterruptedStream). */
const TERMINAL_STREAM_ERRORS = new Set<StreamErrorType | undefined>([
  "runtime_not_ready",
  "context_budget_blocked",
  "session_tape_replay",
  "plugin_blocked",
  "nothing_to_send",
]);
const PROVIDER_CONFIG_FIXABLE_ERROR_SET = new Set<string>([
  ...PROVIDER_CONFIG_FIXABLE_STREAM_ERRORS,
  ...PROVIDER_CONFIG_FIXABLE_SEND_ERRORS,
]);

export function isProviderConfigFixableError(type: string): boolean {
  return PROVIDER_CONFIG_FIXABLE_ERROR_SET.has(type);
}

// SendMessageError types (from resumeStream failures) that the user must act on first.
// runtime_start_failed (a runtime that is still starting) and unknown errors stay retryable.
const NON_RETRYABLE_SEND_ERROR_SET = new Set<string>([
  ...PROVIDER_CONFIG_FIXABLE_ERROR_SET,
  "provider_not_supported", // Unsupported provider - user must switch
  "model_not_available", // Model missing from fetched provider catalog - user must refresh or switch
  "invalid_model_string", // Bad model format - user must fix
  "incompatible_workspace", // Workspace from newer mux version - user must upgrade
  "runtime_not_ready", // Container doesn't exist - user must recreate workspace
  "task_checkout_unsanitized", // Permanent until the task is removed (#4674)
  "context_budget_exceeded", // Parent may roll over explicitly; never retry the oversized request
  "context_budget_blocked",
  "plan_review_feedback_edit_blocked", // Feedback rows never become editable
  "session_tape_replay", // Replay mode refuses every turn until the process restarts
  "plugin_blocked", // The plugin refuses the same message again; never auto-retried
  "nothing_to_send", // No row reaches the model until the user sends one or clears the chat
]);

/**
 * Check if a SendMessageError (from resumeStream failures) is non-retryable. The debug flag
 * makes every error retryable.
 */
export function isNonRetryableSendError(error: { type: string }): boolean {
  return !isForceAllRetryableEnabled() && NON_RETRYABLE_SEND_ERROR_SET.has(error.type);
}

/**
 * Check if a stream-error type is non-retryable. The debug flag makes every error retryable.
 */
export function isNonRetryableStreamError(error: { type: string }): boolean {
  return !isForceAllRetryableEnabled() && NON_RETRYABLE_STREAM_ERROR_SET.has(error.type);
}

/**
 * Whether startup recovery honors a saved startup abandon marker of `type`, so a restart starts no
 * retry of the request the marker names. The session saves a marker of a type with a consecutive
 * limit only once its run is used up, and a restart must not start that run again.
 */
export function isStartupAbandonReason(type: string): boolean {
  return (
    isNonRetryableSendError({ type }) ||
    isNonRetryableStreamError({ type }) ||
    getConsecutiveAutoRetryLimit(type) !== undefined
  );
}

interface InterruptionContext {
  hasInterruptedStream: boolean;
  isEligibleForAutoRetry: boolean;
}

function shouldSuppressAutoRetry(
  lastAbortReason: StreamAbortReasonSnapshot | null | undefined
): boolean {
  return lastAbortReason?.reason === "user" || lastAbortReason?.reason === "startup";
}

/**
 * True when a turn was interrupted before its first token: the transcript tail is
 * the user message (no assistant/tool row yet) and the abort was user/startup
 * (RetryBarrier suppressed). shouldShowInterruptedBarrier never marks a user
 * message, so callers use this to still offer "continue" on the interrupted tail.
 */
export function isPreTokenInterruptedUserTurn(
  tail: DisplayedMessage | undefined,
  lastAbortReason: StreamAbortReasonSnapshot | null | undefined
): boolean {
  return (
    tail?.type === "user" && !tail.contextBudgetRejected && shouldSuppressAutoRetry(lastAbortReason)
  );
}

function isDecorativeTranscriptMessage(message: DisplayedMessage): boolean {
  return (
    message.type === "history-hidden" ||
    message.type === "workspace-init" ||
    message.type === "compaction-boundary"
  );
}

export function getLastNonDecorativeMessage(
  messages: DisplayedMessage[]
): DisplayedMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (!isDecorativeTranscriptMessage(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Latest transcript row that belongs to the retry lifecycle. */
function isDisplayOnlyCompletedSubagentReport(message: DisplayedMessage): boolean {
  return (
    message.type === "user" &&
    !message.contextBudgetRejected &&
    message.isSynthetic === true &&
    message.isUiVisible === true &&
    isCompletedSubagentReportEnvelope(message.content)
  );
}

export function getLastMainRetryCandidateMessage(
  messages: DisplayedMessage[]
): DisplayedMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (
      isDecorativeTranscriptMessage(candidate) ||
      isDisplayOnlyCompletedSubagentReport(candidate)
    ) {
      continue;
    }
    if (candidate.type === "user" && candidate.contextBudgetWarning != null) {
      // A warning is never the request: prefer the older user row it annotates. Otherwise keep
      // it, so an interrupted stream before a pending hidden Continue still shows its barrier.
      const older = getLastMainRetryCandidateMessage(messages.slice(0, i));
      return older?.type === "user" ? older : candidate;
    }
    return candidate;
  }
  return undefined;
}

/**
 * Check if messages contain an interrupted stream
 *
 * Used by AIView to determine if RetryBarrier should be shown.
 * Shows retry UI for ALL interrupted streams, including non-retryable errors
 * (so users can manually retry after fixing the issue).
 *
 * Returns true if:
 * 1. Last message is a stream-error (any type - user may have fixed the issue)
 * 2. Last message is a partial assistant/tool/reasoning message
 * 3. Last message is a user message (indicating we sent it but never got a response)
 *    - This handles app restarts during slow model responses (models can take 30-60s to first token)
 *    - User messages are only at the end when response hasn't started/completed
 *    - EXCEPT: Not if recently sent (within PENDING_STREAM_START_GRACE_PERIOD_MS) - prevents flash during normal send flow
 */
function computeHasInterruptedStream(
  messages: DisplayedMessage[],
  pendingStreamStartTime: number | null = null,
  runtimeStatus: RuntimeStatusEvent | null = null
): boolean {
  if (messages.length === 0) return false;

  // Don't show retry barrier if user message was sent very recently (within the grace period)
  // This prevents flash during normal send flow while stream-start event arrives
  // After the grace period, assume something is wrong and show the barrier
  if (pendingStreamStartTime !== null) {
    const elapsed = Date.now() - pendingStreamStartTime;
    if (elapsed < PENDING_STREAM_START_GRACE_PERIOD_MS) return false;
  }

  const lastMessage = getLastMainRetryCandidateMessage(messages);
  if (!lastMessage) return false;
  if (lastMessage.type === "user" && lastMessage.contextBudgetRejected) return false;

  // Don't show retry barrier if workspace init is still running AND no error has occurred yet.
  // The backend waits for init to complete before starting the stream.
  // However, if a stream-error already exists, we should show retry (init timeout or other failure).
  const initMessage = messages.find((m) => m.type === "workspace-init");
  if (
    initMessage?.type === "workspace-init" &&
    initMessage.status === "running" &&
    lastMessage.type !== "stream-error"
  ) {
    return false;
  }

  // Don't show retry barrier if runtime bring-up is still in progress (for example a stopped
  // Coder workspace that is still starting). Generic post-runtime startup breadcrumbs must not
  // suppress retry UI, or a later stall in tool loading/request prep would hide the interruption.
  if (
    runtimeStatus?.source !== "startup" &&
    runtimeStatus !== null &&
    lastMessage.type !== "stream-error"
  ) {
    return false;
  }

  // ask_user_question is a special case: an unfinished tool call represents an
  // intentional "waiting for user input" state, not a stream interruption.
  //
  // Treating it as interrupted causes RetryBarrier + auto-resume to fire on app
  // restart, which re-runs the LLM call and re-asks the questions.
  if (
    lastMessage.type === "tool" &&
    lastMessage.toolName === "ask_user_question" &&
    lastMessage.status === "executing"
  ) {
    return false;
  }

  // These terminal failures require a new request or workspace, not replaying the same turn.
  // plugin_blocked: a blocked queued send saved no row (its draft returns to the composer), so a
  // resume would replay the previous accepted turn instead of the blocked message.
  if (lastMessage.type === "stream-error" && TERMINAL_STREAM_ERRORS.has(lastMessage.errorType)) {
    return false;
  }

  return (
    lastMessage.type === "stream-error" ||
    lastMessage.type === "user" || // No response received yet (app restart during slow model)
    (lastMessage.type === "assistant" && lastMessage.isPartial === true) ||
    (lastMessage.type === "tool" && lastMessage.isPartial === true) ||
    (lastMessage.type === "reasoning" && lastMessage.isPartial === true)
  );
}

/**
 * Shared interruption + retry eligibility helper.
 */
export function getInterruptionContext(
  messages: DisplayedMessage[],
  pendingStreamStartTime: number | null = null,
  runtimeStatus: RuntimeStatusEvent | null = null,
  lastAbortReason: StreamAbortReasonSnapshot | null = null
): InterruptionContext {
  const hasInterrupted = computeHasInterruptedStream(
    messages,
    pendingStreamStartTime,
    runtimeStatus
  );

  if (!hasInterrupted) {
    return { hasInterruptedStream: false, isEligibleForAutoRetry: false };
  }

  // User-initiated aborts (Ctrl+C/Escape) are intentional, not errors.
  // Don't show the warning RetryBarrier - just the subtle InterruptedBarrier line.
  if (shouldSuppressAutoRetry(lastAbortReason)) {
    return { hasInterruptedStream: false, isEligibleForAutoRetry: false };
  }

  const lastMessage = getLastMainRetryCandidateMessage(messages);
  if (!lastMessage) {
    return { hasInterruptedStream: false, isEligibleForAutoRetry: false };
  }

  if (lastMessage.type === "stream-error") {
    // Debug flag: force all errors to be retryable
    if (isForceAllRetryableEnabled()) {
      return { hasInterruptedStream: true, isEligibleForAutoRetry: true };
    }
    return {
      hasInterruptedStream: true,
      isEligibleForAutoRetry: !isNonRetryableStreamError({ type: lastMessage.errorType }),
    };
  }

  // Other interrupted states (partial messages, user messages) are auto-retryable
  return { hasInterruptedStream: true, isEligibleForAutoRetry: true };
}
