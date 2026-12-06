export type Capacity429Kind = "quota" | "rate_limit";

const BILLING_429_MARKERS = [
  "insufficient_quota",
  "insufficient quota",
  // Intentionally excludes bare "quota" — throttling 429s often reference per-minute/request quotas.
  "billing",
  "payment required",
  "insufficient balance",
  "add credits",
  "credit balance",
  "hard limit",
  // Spend caps and usage limits keep failing until the user raises them: Anthropic's
  // error.details.error_code and OpenAI's billing error codes (credit_balance_exhausted,
  // {organization,project,api_key}_spend_limit_exceeded, organization_usage_limit_exceeded).
  "enforced_spend_limit_reached",
  "credit_balance_exhausted",
  "spend_limit_exceeded",
  "usage_limit_exceeded",
] as const;

/** The data as JSON, or nothing when there is none (JSON.stringify(undefined)) or it cannot be. */
function stringifyData(data: unknown): string | undefined {
  // dry-duplicate-ok: the match (WorkflowRunToolCall's stringifyWorkflowArgs) only shares the
  // shape "JSON.stringify that cannot throw"; it compares workflow args, this feeds a corpus.
  try {
    return JSON.stringify(data);
  } catch {
    return undefined;
  }
}

/**
 * Distinguish billing/quota-exhausted 429s from transient throttling 429s.
 * Uses billing-specific markers to avoid treating generic per-minute quota wording as account quota exhaustion.
 */
export function classify429Capacity(input: {
  message?: string | null;
  data?: unknown;
  responseBody?: string | null;
}): Capacity429Kind {
  // join() reads a missing part (null or undefined) as empty.
  const corpus = [input.message, input.responseBody, stringifyData(input.data)]
    .join("\n")
    .toLowerCase();

  return BILLING_429_MARKERS.some((needle) => corpus.includes(needle)) ? "quota" : "rate_limit";
}
