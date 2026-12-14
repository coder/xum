/** Bound cleanup hooks because archive and delete wait for them before runtime teardown. */
export const WORKSPACE_LIFECYCLE_HOOK_TIMEOUT_SECS = 60;
export const WORKSPACE_LIFECYCLE_HOOK_MAX_OUTPUT_BYTES = 16 * 1024; /**
 * Shell marker echoed right before a project lifecycle hook executes; callers scan the buffered
 * output to prove a hook file was found and ran (a missing hook prints nothing and exits 0).
 */
export const XUM_LIFECYCLE_HOOK_RAN_MARKER = "XUM_LIFECYCLE_HOOK_RAN";
