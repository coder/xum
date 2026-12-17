// Kill deadline for a bash call whose `timeout_secs` is absent. 60 is both the mode and the median
// of the values models pass when they pass one. Background processes ignore it (they live until
// stopped), so only a foreground command can be cut short, and its error says to raise the value.
export const BASH_DEFAULT_TIMEOUT_SECS = 60;

// When a bash-only call that names no async_after_ms moves to the background. Equal to the flat
// default deadline, so no call that flat mode finishes in the foreground moves; each move costs the
// model at least one more step (the move result, then a wait or the exit wake).
export const BASH_ONLY_DEFAULT_ASYNC_AFTER_MS = 60_000;

// The cap of a bash-only sub-agent's report hold. Its own background processes (`&`,
// async_after_ms) hold its report: it waits for one by ending its turn, and the exit wake resumes
// it. A cap after the latest of them started, or after the sub-agent last answered, Xum checks
// them and nudges it about those that showed no progress since
// (BASH_ONLY_REPORT_HOLD_BUSY_CPU_SHARE), to stop the ones it forgot or keep waiting
// (TaskService.holdForOwnProcesses). Of 45 such jobs in
// bash-only sub-agents on one host, 37 ended within 10 minutes and the rest ran 25 minutes or
// more, so a server it leaves running costs its parent this wait and one turn.
export const BASH_ONLY_REPORT_HOLD_MS = 10 * 60 * 1000;
// The longest a sub-agent's answer to a nudge defers the next check: it names the minutes its
// jobs still need (TaskService's STILL_GOING_REPLY), and Xum checks them then.
export const BASH_ONLY_REPORT_HOLD_MAX_WAIT_MS = 60 * 60 * 1000;
// The shortest time a check watches the jobs before it may nudge: a hold that starts past its cap
// (a job the sub-agent started long before its turn ended) checks after this, not at once.
export const BASH_ONLY_REPORT_HOLD_SAMPLE_MS = 60 * 1000;
// The nudges of one report hold. A cap after the last, a job that still runs no longer holds the
// report: it goes to the parent with a note of the jobs, so a quiet job that never exits costs
// the parent at most this many turns of the child and one more cap (TaskService.releaseHeldReport).
// A cap that finds every job at work sends no nudge, so only quiet jobs spend these.
export const BASH_ONLY_REPORT_HOLD_NUDGES = 6;
// A child task's report holds in all: once its holds have lasted this long together, the next cap
// releases the report as after the last nudge. Each turn of the child's own that ends while a job
// runs starts a new hold at nudge 0, so without it a child could keep its parent waiting for good.
// Time while its own sub-agents are active does not count: their holds have their own caps.
export const BASH_ONLY_REPORT_HOLD_TASK_MAX_MS = 2 * 60 * 60 * 1000;
// The share of the time between two checks that a held job's CPU time must grow by to count as
// progress, unless a file it writes grew. Measured over 60 s on Linux (2026-12-14): a build or
// test run used 106% to 502%; a shell loop polling with `sleep 0.1` used 3.5% (`sleep 0.2` 1.8%),
// an idle vite server 0.25%, `sleep` 0%. A job between the two is asked, as a job with no signal
// is: an answer defers the next check by up to an hour, while a forgotten poll loop counted as
// work would hold the report two hours. The nudge and the wait advice name it, so a child does
// not stop a job that works below it (a download piped to a hash used 4.8%).
export const BASH_ONLY_REPORT_HOLD_BUSY_CPU_SHARE = 0.1;

// tmpfile policy limits (AI agent - conservative for LLM context)
export const BASH_HARD_MAX_LINES = 300;
export const BASH_MAX_TOTAL_BYTES = 16 * 1024; // 16KB total output to show agent
export const BASH_MAX_FILE_BYTES = 100 * 1024; // 100KB max to save to temp file
// A bash-only call's saved log: reading its output stops past this size or line count. The line
// count bounds the per-line work and memory of an output of many short lines.
export const BASH_ONLY_LOG_MAX_BYTES = 50 * 1024 * 1024;
export const BASH_ONLY_LOG_MAX_LINES = 1_000_000;

// truncate policy limits (IPC - generous for UI features like code review)
// No line limit or per-line byte limit for IPC - only total byte limit applies
export const BASH_TRUNCATE_MAX_TOTAL_BYTES = 1024 * 1024; // 1MB total output
export const BASH_TRUNCATE_MAX_FILE_BYTES = 1024 * 1024; // 1MB file limit (same as total for IPC)

// tmpfile policy limits (AI agent only)
export const BASH_MAX_LINE_BYTES = 1024; // 1KB per line for AI agent

// Maximum number of TODO items in a list. Playbook routers (e.g. pstack) copy a playbook's 8-9
// steps into the list before any task items, so 7 overflowed before the agent added its own work.
// 15 fits a 9-step playbook plus a few task items while keeping the summarization pressure the
// original cap (PR #261) added to stop 50+ item lists from costing ~2,500 tokens per update.
export const MAX_TODOS = 15;

// The most children one `task` call starts (its best-of `n`).
export const TASK_BEST_OF_MAX = 20;

// Sub-agent removal (task_remove, the user's removal) lists at most this many of the processes
// the sub-agent left running in its result, which goes to the model: a fork bomb's leftovers
// must not flood the context. The result counts the rest.
export const TASK_REMOVE_MAX_LISTED_PROCESSES = 50;

// Init hook output limits (prevents OOM/freeze with large rsync output)
// Keep only the most recent lines (tail), drop older lines
export const INIT_HOOK_MAX_LINES = 500;

// Web fetch tool limits
export const WEB_FETCH_TIMEOUT_SECS = 15; // curl timeout
export const WEB_FETCH_MAX_OUTPUT_BYTES = 64 * 1024; // 64KB markdown output
export const WEB_FETCH_MAX_HTML_BYTES = 5 * 1024 * 1024; // 5MB HTML input (curl --max-filesize)
// Pinned addresses tried per request when the earlier ones are unreachable (#5977). A
// hostname can return many addresses: each attempt is one curl process in the runtime.
export const WEB_FETCH_MAX_ADDRESS_ATTEMPTS = 3;

// Page size for long text a tool returns whole from storage (task_await reports, catalog
// skill bodies). Since #6268 the rebuild no longer cuts tool strings at 12,000 chars, so this is
// the cap: the tool returns one page and the offset of the next one (offset_chars paging).
export const TOOL_TEXT_PAGE_MAX_CHARS = 50_000;

// MCP tool results are server-controlled and previously unbounded: a 62MB
// Grafana trace result persisted into chat.jsonl froze the renderer and made
// every later provider request exceed API payload limits (#3138). Bound the
// text surfaces like web_fetch output before results enter history. Charged
// in serialized JSON bytes (escape expansion + per-part wrapper overhead) so
// part count and escape-heavy content cannot multiply the persisted size.
export const MCP_TOOL_RESULT_MAX_TEXT_BYTES = 64 * 1024;

// Backstop for MCP result surfaces the per-text caps cannot reach (result- and
// part-level _meta, unknown fields, resource URIs): results whose total
// serialized size still exceeds this after text capping are flattened to
// bounded text parts. Sized so capped legitimate results (64KB text + 64KB
// structuredContent + notices) never trip it.
export const MCP_TOOL_RESULT_MAX_TOTAL_BYTES = 256 * 1024;

// MCP prompt expansions are server-controlled; bound them like web_fetch output.
export const MCP_PROMPT_MAX_TEXT_BYTES = 64 * 1024;
export const MCP_PROMPT_TRUNCATION_MARKER = "\n\n[Prompt text truncated]";
// Prompt names feed key normalization (Unicode + regex over the raw name), so
// oversized names are rejected before any key building can process them.
export const MCP_PROMPT_MAX_NAME_CHARS = 200;
// Server names prefix every prompt key, so an oversized name disables the
// server's prompt catalog before key building can process it per prompt.
export const MCP_PROMPT_MAX_SERVER_NAME_CHARS = 200;
// Argument names must fit bounded discovery and error text; a prompt with an
// oversized name is dropped so the advertised list always matches the server's.
export const MCP_PROMPT_MAX_ARGUMENT_NAME_CHARS = 200;
// Prompt and argument descriptions are server-controlled metadata; clamp them
// at refresh to bound descriptor memory and IPC payloads.
export const MCP_PROMPT_MAX_DESCRIPTION_CHARS = 500;
// Drop over-cap argument arrays instead of truncating them because composer
// slash invocation binds tokens positionally. This also bounds descriptor and
// hint construction.
export const MCP_PROMPT_MAX_ARGUMENTS = 64;

// Per-skill description cap in the agent_skill_read index: skill frontmatter allows long
// descriptions, and every workspace pays the index before its first message.
export const AGENT_SKILL_INDEX_DESCRIPTION_MAX_CHARS = 280;

// Max sibling mappings in the note Xum puts on a plugin skill whose sibling skills
// other skills shadow (pluginSiblingNote.ts). Bounds the note for large plugins.
export const PLUGIN_SIBLING_NOTE_MAX_SKILLS = 30;
