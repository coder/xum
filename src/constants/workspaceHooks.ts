/** Bound cleanup hooks because archive and delete wait for them before runtime teardown. */
export const WORKSPACE_LIFECYCLE_HOOK_TIMEOUT_SECS = 60;
export const WORKSPACE_LIFECYCLE_HOOK_MAX_OUTPUT_BYTES = 16 * 1024;
export const PENDING_REINIT = "pending-reinit";
