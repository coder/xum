/** Shared by the qualified pending store's runtime producers and metadata readers. */
export const POST_COMPACTION_STATE_FILENAME = "post-compaction.json";

/**
 * Provider-agnostic chars-per-token heuristic for compaction row estimates. Matches
 * CHARS_PER_TOKEN_ESTIMATE used for sub-agent report sizing; duplicated here because that
 * constant lives in node-only code and these estimates must stay usable from common/.
 */
export const COMPACTION_CHARS_PER_TOKEN = 4;

/**
 * Maximum number of cumulative read-file paths carried across compactions in
 * post-compaction state (newest-first). Paths only, never file contents.
 */
export const MAX_POST_COMPACTION_READ_FILES = 100;
