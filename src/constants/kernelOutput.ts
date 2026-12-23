/**
 * Capture-time retention budget for console records inside QuickJSRuntime,
 * applied to every eval (workflow scripts, plugin hooks): the guest pushes
 * dumped console args into a host-side array as it runs, so without a capture
 * bound a `console.log` loop over large values retains O(guest output) host
 * memory for the whole eval timeout and can exhaust the process (the QuickJS
 * heap limit does not bound host-side retention). Far above any legitimate
 * console use, while keeping per-eval host retention trivially bounded.
 */
export const CONSOLE_CAPTURE_BUDGET_BYTES = 1024 * 1024;
