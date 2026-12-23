import { TASK_REPORT_MESSAGE_ID_PREFIX } from "@/node/services/utils/messageIds";
import { createHash } from "crypto";
import YAML from "yaml";

import assert from "@/common/utils/assert";
import { MAX_POST_COMPACTION_LOADED_SKILLS } from "@/common/constants/attachments";
import type { LoadedSkillSnapshot } from "@/common/types/attachment";
import type { AgentSkillFrontmatter, AgentSkillScope } from "@/common/types/agentSkill";
import { isTurnStartingUserRow, type ModelMessage, type MuxMessage } from "@/common/types/message";
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import {
  bridgedCallsOfPart,
  NO_BRIDGED_CALLS,
  type BridgedCallsByBashCall,
} from "@/common/utils/tools/bridgeCalls";
import { getToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import { AgentSkillPackageSchema, AgentSkillScopeSchema } from "@/common/orpc/schemas/agentSkill";
import {
  extractAgentSkillBodyFromSnapshotText,
  isNormalizedAgentSkillBodyTruncated,
  normalizeAgentSkillSnapshotBody,
  renderAgentSkillSnapshotText,
} from "@/common/utils/agentSkills/skillSnapshot";
import { resolveSkillReadIdentity } from "@/common/utils/agentSkills/skillLookupName";

import { prependSkillDirectoryNote, type SkillDirectory } from "./skillDirectory";

interface CreateLoadedSkillSnapshotArgs {
  name: string;
  scope: unknown;
  body: string;
  frontmatterYaml?: string;
  alreadyNormalized?: boolean;
  truncated?: boolean;
}

function normalizeFrontmatterYaml(frontmatterYaml: string | undefined): string | undefined {
  if (typeof frontmatterYaml !== "string") {
    return undefined;
  }

  const trimmed = frontmatterYaml.trimEnd();
  return trimmed.length > 0 ? trimmed : undefined;
}

function computeLoadedSkillSnapshotSha256(args: {
  name: string;
  scope: AgentSkillScope;
  body: string;
  frontmatterYaml?: string;
}): string {
  const snapshotText = renderAgentSkillSnapshotText({
    name: args.name,
    scope: args.scope,
    body: args.body,
  });

  return createHash("sha256")
    .update(
      JSON.stringify({
        snapshotText,
        ...(args.frontmatterYaml !== undefined ? { frontmatterYaml: args.frontmatterYaml } : {}),
      })
    )
    .digest("hex");
}

export function createLoadedSkillSnapshot(
  args: CreateLoadedSkillSnapshotArgs
): LoadedSkillSnapshot {
  assert(typeof args.name === "string" && args.name.trim().length > 0, "skill name is required");
  assert(typeof args.body === "string", "skill body must be a string");

  const parsedScope = AgentSkillScopeSchema.safeParse(args.scope);
  assert(parsedScope.success, "loaded skill snapshot scope must be valid");

  const normalizedFrontmatterYaml = normalizeFrontmatterYaml(args.frontmatterYaml);
  const normalizedBody = normalizeAgentSkillSnapshotBody(args.body, {
    alreadyNormalized: args.alreadyNormalized,
    truncated: args.truncated,
  });

  const snapshot: LoadedSkillSnapshot = {
    name: args.name.trim(),
    scope: parsedScope.data,
    sha256: computeLoadedSkillSnapshotSha256({
      name: args.name.trim(),
      scope: parsedScope.data,
      body: normalizedBody.body,
      frontmatterYaml: normalizedFrontmatterYaml,
    }),
    body: normalizedBody.body,
    ...(normalizedFrontmatterYaml !== undefined
      ? { frontmatterYaml: normalizedFrontmatterYaml }
      : {}),
    ...(normalizedBody.truncated ? { truncated: true } : {}),
  };

  assert(snapshot.sha256.length > 0, "loaded skill snapshot must include a sha256");
  return snapshot;
}

export function stringifyAgentSkillFrontmatter(frontmatter: AgentSkillFrontmatter): string {
  const yaml = YAML.stringify(frontmatter).trimEnd();
  assert(yaml.length > 0, "agent skill frontmatter yaml must not be empty");
  return yaml;
}

function getMessageTextContent(message: MuxMessage): string {
  return message.parts
    .filter(
      (part): part is Extract<MuxMessage["parts"][number], { type: "text" }> => part.type === "text"
    )
    .map((part) => part.text)
    .join("");
}

/**
 * The SkillDirectory an agent_skill_read result reported. Fields are read one
 * by one, not with the full result schema: persisted history is untrusted, and
 * one malformed optional field must not drop the whole skill from later
 * requests (it degrades to the bare body instead).
 */
function getToolResultSkillDirectory(toolResult: {
  skillDir?: unknown;
  pluginRoot?: unknown;
  skillDirUnavailable?: unknown;
}): SkillDirectory | undefined {
  // The tool writes one or the other, so both means corrupted history: the
  // unavailable reason wins, because the path then cannot be trusted (#6854).
  if (typeof toolResult.skillDirUnavailable === "string") {
    return { available: false, reason: toolResult.skillDirUnavailable };
  }
  if (typeof toolResult.skillDir === "string" && toolResult.skillDir.length > 0) {
    return {
      available: true,
      skillDir: toolResult.skillDir,
      ...(typeof toolResult.pluginRoot === "string" ? { pluginRoot: toolResult.pluginRoot } : {}),
    };
  }
  return undefined;
}

function extractLoadedSkillSnapshotFromToolOutput(
  output: unknown,
  input?: unknown
): LoadedSkillSnapshot | null {
  if (typeof output !== "object" || output == null || Array.isArray(output)) {
    return null;
  }

  const toolResult = output as {
    success?: unknown;
    skill?: unknown;
    skillDir?: unknown;
    pluginRoot?: unknown;
    skillDirUnavailable?: unknown;
  };
  if (toolResult.success !== true) {
    return null;
  }

  const parsedSkill = AgentSkillPackageSchema.safeParse(toolResult.skill);
  if (!parsedSkill.success) {
    return null;
  }

  const skill = parsedSkill.data;
  // #6704/#6462: rebuilding the snapshot from the body alone dropped where the
  // skill's bundled files are, so after compaction the model saw a bare
  // ${CLAUDE_SKILL_DIR} with no path or off-host note, and this bare snapshot
  // replaced an earlier slash snapshot's directory line in
  // mergeLoadedSkillSnapshots. Use the slash-snapshot builder: it also hides
  // unsafe paths, since persisted history is untrusted.
  const directory = getToolResultSkillDirectory(toolResult);
  // Results persisted before #6409 have no location fields: keep the body.
  const body = directory != null ? prependSkillDirectoryNote(skill.body, directory) : skill.body;

  return createLoadedSkillSnapshot({
    name: resolveSkillReadIdentity(input, skill.frontmatter.name),
    scope: skill.scope,
    body,
    frontmatterYaml: stringifyAgentSkillFrontmatter(skill.frontmatter),
  });
}

function extractLoadedSkillSnapshotFromSyntheticMessage(
  message: MuxMessage
): LoadedSkillSnapshot | null {
  const snapshotMeta = message.metadata?.agentSkillSnapshot;
  if (!snapshotMeta) {
    return null;
  }
  // Persisted metadata is not schema-checked on read. A damaged name or scope drops this
  // snapshot: createLoadedSkillSnapshot asserts on both, and a throw here would fail every
  // compaction or rollover that reads the window.
  const name: unknown = snapshotMeta.skillName;
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    !AgentSkillScopeSchema.safeParse(snapshotMeta.scope).success
  ) {
    return null;
  }

  const snapshotText = getMessageTextContent(message);
  if (snapshotText.length === 0) {
    return null;
  }

  const body = extractAgentSkillBodyFromSnapshotText(snapshotText, {
    name: snapshotMeta.skillName,
    scope: snapshotMeta.scope,
  });
  if (body == null) {
    return null;
  }

  return createLoadedSkillSnapshot({
    name: snapshotMeta.skillName,
    scope: snapshotMeta.scope,
    body,
    frontmatterYaml: snapshotMeta.frontmatterYaml,
    alreadyNormalized: true,
    truncated: isNormalizedAgentSkillBodyTruncated(body),
  });
}

/**
 * Nested agent_skill_read calls inside a code_execution part (exclusive PTC):
 * skill reads happen as nested xum.agent_skill_read calls, so the outer part
 * is named "code_execution" and the results live in its output's toolCalls
 * records. Classic PTC records retain the full result (snapshot recoverable);
 * kernel-compacted records drop result contents, so nothing survives there —
 * extractLoadedSkillSnapshotFromToolOutput rejects those records naturally.
 */
function extractLoadedSkillSnapshotsFromCodeExecutionOutput(
  output: unknown
): LoadedSkillSnapshot[] {
  if (typeof output !== "object" || output === null) return [];
  const toolCalls = (output as { toolCalls?: unknown }).toolCalls;
  if (!Array.isArray(toolCalls)) return [];

  const snapshots: LoadedSkillSnapshot[] = [];
  for (const record of toolCalls as Array<Record<string, unknown>>) {
    if (typeof record !== "object" || record === null) continue;
    if (record.toolName !== "agent_skill_read" || record.error !== undefined) continue;
    // Nested history is untrusted: an explicit ok:false marks the call failed
    // even when a schema-valid result rides alongside (r18). Other nested
    // extractors treat ok:false as authoritative failure — do the same here so
    // contradictory rows cannot inject a skill snapshot into later requests.
    if (record.ok === false) continue;
    const snapshot = extractLoadedSkillSnapshotFromToolOutput(record.result, record.args);
    if (snapshot) {
      snapshots.push(snapshot);
    }
  }
  return snapshots;
}

/** Bash-only: the agent_skill_read calls a bash call made through `xum tool` (the side log). */
function extractLoadedSkillSnapshotsFromBridgedCalls(
  calls: readonly NestedToolCall[]
): LoadedSkillSnapshot[] {
  return calls.flatMap((call) => {
    if (call.toolName !== "agent_skill_read" || call.state !== "output-available") return [];
    if (call.failed === true) return [];
    const snapshot = extractLoadedSkillSnapshotFromToolOutput(call.output, call.input);
    return snapshot ? [snapshot] : [];
  });
}

function extractLoadedSkillSnapshotsFromMessage(
  message: MuxMessage,
  bridged: BridgedCallsByBashCall
): LoadedSkillSnapshot[] {
  const snapshots: LoadedSkillSnapshot[] = [];

  for (const part of message.parts) {
    if (part.type !== "dynamic-tool" || part.state !== "output-available") {
      continue;
    }

    if (part.toolName === "bash") {
      snapshots.push(
        ...extractLoadedSkillSnapshotsFromBridgedCalls(
          bridgedCallsOfPart(bridged, message.id, part)
        )
      );
      continue;
    }

    if (part.toolName === "code_execution") {
      snapshots.push(...extractLoadedSkillSnapshotsFromCodeExecutionOutput(part.output));
      continue;
    }

    if (part.toolName !== "agent_skill_read") {
      continue;
    }

    const snapshot = extractLoadedSkillSnapshotFromToolOutput(part.output, part.input);
    if (snapshot) {
      snapshots.push(snapshot);
    }
  }

  if (snapshots.length > 0) {
    return snapshots;
  }

  const syntheticSnapshot = extractLoadedSkillSnapshotFromSyntheticMessage(message);
  return syntheticSnapshot ? [syntheticSnapshot] : [];
}

export function mergeLoadedSkillSnapshots(snapshots: LoadedSkillSnapshot[]): LoadedSkillSnapshot[] {
  const byScopeAndName = new Map<string, LoadedSkillSnapshot>();

  for (const snapshot of snapshots) {
    const key = `${snapshot.scope}:${snapshot.name}`;
    if (byScopeAndName.has(key)) {
      byScopeAndName.delete(key);
    }
    byScopeAndName.set(key, snapshot);
  }

  const deduped = [...byScopeAndName.values()];
  if (deduped.length <= MAX_POST_COMPACTION_LOADED_SKILLS) {
    return deduped;
  }

  return deduped.slice(-MAX_POST_COMPACTION_LOADED_SKILLS);
}

/**
 * Whether a history row carries repository-controlled PROJECT skill content by
 * any channel: a synthetic skill snapshot row, an `agent_skill_read` result or
 * an `agent_skill_read_file` result (direct, or nested inside a code_execution
 * part) whose skill is project-scoped. The routed-request consent scan must
 * see them all — a project skill (or one of its referenced files) the model
 * read through a tool in an earlier turn persists inside an assistant
 * tool-result row, not in `metadata.agentSkillSnapshot`.
 */
export function rowCarriesProjectSkillContent(message: MuxMessage): boolean {
  if (message.metadata?.agentSkillSnapshot?.scope === "project") {
    return true;
  }
  if (summaryCarriesProjectSkillContent(message)) {
    return true;
  }
  return message.parts.some((part) => {
    if (part.type !== "dynamic-tool" || part.state !== "output-available") return false;
    return toolOutputCarriesProjectSkillContent(part.toolName, part.output);
  });
}

/** The tools whose results can carry a project skill's body or referenced files. */
const SKILL_CONTENT_TOOLS = new Set(["agent_skill_read", "agent_skill_read_file"]);

/**
 * Whether one tool's output (direct part output, nested code_execution record
 * result, or a step message's tool-result value) carries project skill content.
 * code_execution outputs are inspected record by record.
 */
export function toolOutputCarriesProjectSkillContent(toolName: unknown, output: unknown): boolean {
  if (toolName === "agent_skill_read") return outputRetainsProjectSkill(output);
  if (toolName === "agent_skill_read_file") return outputIsProjectSkillFile(output);
  // A memory view of a file carrying project skill provenance is stamped by
  // MemoryService.view (harvested or written from such content); an intuition
  // report whose recognized memories or leads carry it is stamped the same
  // way, as is a task list whose titles were authored from such content.
  if (
    toolName === "memory" ||
    toolName === "intuition" ||
    toolName === "session_history" ||
    toolName === "task_list"
  ) {
    return outputIsStamped(output);
  }
  // Completed task / task_await results carry a child's report: stamped by the
  // task tools from the persisted report provenance (a grouped result stamps
  // each report and the result).
  if (toolName === "task" || toolName === "task_await") {
    return outputIsStamped(output) || taskReportsCarryProjectSkillContent(output);
  }
  // Bash-only: a skill read through `xum tool` has no row of its own, so the
  // bash call's result carries the provenance (bashResultCalls.ts).
  if (toolName === "bash") {
    return getToolOutputUiOnly(output)?.project_skill_content?.carried === true;
  }
  // No tool writes code_execution rows any more; history of older builds still
  // holds them, and their text still reaches the provider.
  if (toolName === "code_execution") {
    // The execution's own provenance stamp covers content the guest copied
    // into the return value or console and records kernel-mode compaction
    // dropped; the nested scan covers outputs persisted before the stamp.
    return (
      outputIsStamped(output) ||
      nestedSkillContentRecords(output).some(nestedSkillRecordCarriesProjectSkillContent)
    );
  }
  return false;
}

function taskReportsCarryProjectSkillContent(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  const reports = (output as { reports?: unknown }).reports;
  return Array.isArray(reports) && reports.some(outputIsStamped);
}

function outputIsStamped(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    (output as { carriesProjectSkillContent?: unknown }).carriesProjectSkillContent === true
  );
}

/**
 * Replaces the text of a summary row (compaction or abandoned branch) that
 * summarized — or, lacking a provenance stamp, may have summarized — project
 * skill content, in a REQUEST copy for an untrusted workspace (history is
 * untouched).
 */
export const COMPACTION_SUMMARY_WITHHELD_MESSAGE =
  "[Summary withheld: it may summarize project skill content and this " +
  "workspace's project is not trusted.]";

/**
 * Whether a summary row must be treated as project skill content: stamped
 * TRUE, or a summary row written before provenance was tracked (no stamp) —
 * its text may quote a project skill, so across the trust boundary it is
 * unknown and counts as carrying until a newer summary replaces it. Summaries
 * stamped FALSE were verified clean at summarization.
 */
function summaryCarriesProjectSkillContent(message: MuxMessage): boolean {
  const metadata = message.metadata;
  if (metadata?.carriesProjectSkillContent === true) return true;
  if (metadata?.carriesProjectSkillContent === false) return false;
  return isDurableSummaryRow(message);
}

/**
 * Every durable summary row a side channel distills from the transcript:
 * compaction summaries, a child task's report (distilled from the child's
 * whole context), and the branch summaries and /refine rows of older builds. Unstamped, its
 * provenance is unknown.
 */
function isDurableSummaryRow(message: MuxMessage): boolean {
  const metadata = message.metadata;
  // Read as a plain string: older builds wrote "branch-summary" and "refine-summary" rows, whose
  // types are gone but whose text still reaches the provider.
  const kind: string | undefined = metadata?.muxMetadata?.type;
  return (
    metadata?.compactionBoundary === true ||
    (metadata?.compacted !== undefined && metadata.compacted !== false) ||
    kind === "compaction-summary" ||
    kind === "branch-summary" ||
    kind === "refine-summary" ||
    (message.role === "user" &&
      metadata?.synthetic === true &&
      message.id.startsWith(TASK_REPORT_MESSAGE_ID_PREFIX))
  );
}

/**
 * Replaces an assistant row that replied to a project skill invocation, in a
 * REQUEST copy for an untrusted workspace (history is untouched): the reply
 * can quote the (dropped) snapshot in prose, tool arguments or tool results.
 */
export const PROJECT_SKILL_TURN_WITHHELD_MESSAGE =
  "[Assistant turn withheld: project skill content was in its context and this " +
  "workspace's project is not trusted.]";

/**
 * Replaces a server-generated user row (a background task's report, a
 * file-change notification, a prompt snapshot) produced while project skill
 * content was in context, in a REQUEST copy for an untrusted workspace: a
 * subagent's report can repeat that content as readily as a reply can.
 */
export const PROJECT_SKILL_SYNTHETIC_ROW_WITHHELD_MESSAGE =
  "[System-generated message withheld: project skill content was in its context and " +
  "this workspace's project is not trusted.]";

/**
 * Request-copy withholding for an UNTRUSTED workspace's routed request — every
 * channel repository-controlled project skill content takes into a request:
 *
 * 1. project-scope skill snapshot rows are dropped;
 * 2. every assistant row generated while project skill content was in the
 *    segment's context is withheld whole — the model's output can quote it in
 *    prose, tool arguments or tool results, and a row's dynamic-tool parts
 *    hold call and result together, so replacing the row keeps the pairing
 *    consistent;
 * 3. tool results carrying project skills, tainted code executions and
 *    provenance-stamped summaries are redacted (redactProjectSkillToolResults).
 *
 * Rows are copied, never mutated.
 */
/**
 * Whether a user row's own (client-stamped) skill metadata invokes or
 * references a project-scope skill. Used only in the withholding direction,
 * where trusting client metadata can at most over-withhold.
 */
export function rowInvokesProjectSkill(message: MuxMessage): boolean {
  const muxMetadata = message.metadata?.muxMetadata;
  if (muxMetadata == null) return false;
  if (muxMetadata.type === "agent-skill" && muxMetadata.scope === "project") return true;
  const refs = muxMetadata.agentSkillRefs;
  return Array.isArray(refs) && refs.some((ref) => ref.scope === "project");
}

export function withholdProjectSkillContentFromRequest(
  messages: MuxMessage[],
  options?: {
    /**
     * Project content already sat in the model's context BEFORE these rows
     * (active-segment rows the caller does not pass — a bounded status slice,
     * the retained context before a branch point): every assistant row is
     * withheld from the first one on.
     */
    projectContentInContext?: boolean;
  }
): MuxMessage[] {
  const kept: MuxMessage[] = [];
  // Once project skill content has entered the segment — a project snapshot
  // row, a project skill invocation (its repeated snapshot may have
  // deduplicated, leaving no row), a tool result or a summary carrying it —
  // EVERY later request of the segment carried it in context too, so any
  // later assistant row (an ordinary follow-up asked to summarize or reuse
  // the instructions included) can restate it: all of them are withheld, not
  // only the invoking turn's. The segment starts at the latest context
  // boundary, whose summary row carries the provenance forward when it is
  // tainted. The carrying row itself keeps its structure for
  // redactProjectSkillToolResults (tool result, prose and sibling parts).
  let projectContentInContext = options?.projectContentInContext === true;
  for (const message of messages) {
    if (message.role === "user") {
      if (message.metadata?.agentSkillSnapshot?.scope === "project") {
        projectContentInContext = true;
        continue;
      }
      // An invocation, or a server-generated row stamped as carrying (a child
      // task's report distilled from a context that held project content).
      if (rowInvokesProjectSkill(message) || rowCarriesProjectSkillContent(message)) {
        projectContentInContext = true;
      }
      // Server-generated user rows (background task reports, file-change
      // notifications, prompt snapshots) were produced while the content was
      // in context too; only the user's own prompts and turn-starting
      // synthetic requests stay verbatim — unless the row itself is stamped as
      // carrying (a child's report, a forwarded agent message, the
      // opening prompt a parent authored for a child task — an agent-written
      // row that is not synthetic): its text IS the content, wherever it sits
      // in the turn and whatever its shape.
      if (
        message.metadata?.carriesProjectSkillContent === true ||
        (message.metadata?.synthetic === true &&
          projectContentInContext &&
          !isTurnStartingUserRow(message))
      ) {
        kept.push({
          ...message,
          parts: [{ type: "text", text: PROJECT_SKILL_SYNTHETIC_ROW_WITHHELD_MESSAGE }],
        });
        continue;
      }
      kept.push(message);
      continue;
    }
    const withholdWhole = projectContentInContext;
    if (rowCarriesProjectSkillContent(message)) projectContentInContext = true;
    kept.push(
      withholdWhole
        ? { ...message, parts: [{ type: "text", text: PROJECT_SKILL_TURN_WITHHELD_MESSAGE }] }
        : message
    );
  }
  return redactProjectSkillToolResults(kept);
}

/**
 * Provenance of a row set as a whole (a summary's input, a request's rows): a
 * row carrying project skill content, or a project skill INVOCATION whose
 * repeated snapshot deduplicated away — its reply can quote the skill while no
 * row of the set carries the body itself. Feeds the summary stamps and the
 * routed request scan, so both agree with the withholding turn tracker above.
 */
export function messagesCarryProjectSkillContent(messages: readonly MuxMessage[]): boolean {
  return messages.some(
    (message) => rowCarriesProjectSkillContent(message) || rowInvokesProjectSkill(message)
  );
}

/**
 * Replaces the prose of an assistant row whose project skill tool output was
 * withheld, in a REQUEST copy (history is untouched): the text may quote it.
 */
export const PROJECT_SKILL_TEXT_WITHHELD_MESSAGE =
  "[Assistant text withheld: it followed a project skill read and this workspace's " +
  "project is not trusted.]";

/** Replaces a withheld project skill's tool output in a REQUEST copy (history is untouched). */
export const PROJECT_SKILL_CONTENT_WITHHELD_MESSAGE =
  "Project skill content withheld: Project Trust is not granted for this workspace.";

/**
 * Confidentiality check for a persisted agent_skill_read result, deliberately
 * looser than the snapshot extractor: any retained result whose skill is
 * project-scoped counts, whether or not the call is recorded as successful (a
 * contradictory nested `ok: false` record still carries the body the extractor
 * discards) and whether or not the package validates fully. The scan is about
 * what would leave for the provider, not about what is usable.
 */
function outputRetainsProjectSkill(output: unknown): boolean {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return false;
  const skill = (output as { skill?: unknown }).skill;
  if (typeof skill !== "object" || skill === null) return false;
  return (skill as { scope?: unknown }).scope === "project";
}

/**
 * A persisted agent_skill_read_file success result: the referenced file of a
 * skill, tagged with the skill's scope (`skillScope`). Results written before
 * the tag existed carry no provenance and count as project content — fail
 * closed rather than let a repository file through unlabeled.
 */
function outputIsProjectSkillFile(output: unknown): boolean {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return false;
  const result = output as { success?: unknown; skillScope?: unknown };
  if (result.success !== true) return false;
  return result.skillScope === "project" || result.skillScope === undefined;
}

interface NestedSkillContentRecord {
  toolName?: unknown;
  result?: unknown;
  error?: unknown;
  ok?: unknown;
}

/** Every nested skill-content record of a code_execution output, regardless of its status. */
function nestedSkillContentRecords(output: unknown): NestedSkillContentRecord[] {
  if (typeof output !== "object" || output === null) return [];
  const toolCalls = (output as { toolCalls?: unknown }).toolCalls;
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.filter(
    (record): record is NestedSkillContentRecord =>
      typeof record === "object" &&
      record !== null &&
      typeof (record as { toolName?: unknown }).toolName === "string" &&
      SKILL_CONTENT_TOOLS.has((record as { toolName: string }).toolName)
  );
}

/**
 * Whether a nested skill-read record carries (or may carry) project skill
 * content. A record whose RESULT is gone was compacted by a build that did not
 * stamp the execution (kernel mode summarized non-exempt records to
 * `{toolName, ok, bytes}`): the call succeeded, its content can have been
 * copied into the outer result or console, and nothing says which scope it
 * had — unknown, so it counts. A failed call retained nothing.
 */
function nestedSkillRecordCarriesProjectSkillContent(record: NestedSkillContentRecord): boolean {
  if (record.result === undefined) {
    return record.error === undefined && record.ok !== false;
  }
  return toolOutputCarriesProjectSkillContent(record.toolName, record.result);
}

/**
 * A tainted code_execution output is withheld WHOLE: the guest can copy a
 * nested project skill result into the return value or console output, so
 * redacting the nested record alone would leave the copies. The replacement
 * keeps the result's shape (a failed execution) so the call/result pairing
 * survives, and the stamp so a later scan still classifies it.
 */
function redactCodeExecutionOutput(output: unknown): { output: unknown; changed: boolean } {
  if (!toolOutputCarriesProjectSkillContent("code_execution", output)) {
    return { output, changed: false };
  }
  return { output: withheldCodeExecutionOutput(output), changed: true };
}

/** The withheld replacement shape itself (idempotent over an already withheld output). */
function withheldCodeExecutionOutput(output: unknown): Record<string, unknown> {
  const duration =
    typeof output === "object" && output !== null
      ? (output as { duration_ms?: unknown }).duration_ms
      : undefined;
  return {
    success: false,
    error: PROJECT_SKILL_CONTENT_WITHHELD_MESSAGE,
    toolCalls: [],
    consoleOutput: [],
    duration_ms: typeof duration === "number" ? duration : 0,
    carriesProjectSkillContent: true,
  };
}

/**
 * Request-copy redaction for an UNTRUSTED workspace's routed request: every
 * project-scope `agent_skill_read` result (direct or nested in code_execution)
 * is replaced with a withheld marker in the tool's failure shape, so the
 * tool-call/result pairing the provider requires stays intact while the
 * repository-controlled body never leaves for the class provider. Mirrors the
 * synthetic-snapshot omission; rows are copied, never mutated.
 */
export function redactProjectSkillToolResults(messages: MuxMessage[]): MuxMessage[] {
  return messages.map((message) => {
    // A summary carrying project skill provenance (stamped, or a legacy
    // summary whose provenance is unknown — see
    // MuxMessageMetadata.carriesProjectSkillContent) is plain assistant text
    // with no structure to redact around: its text is withheld whole, the row
    // (and the context boundary it marks) kept.
    // Stamped USER rows (a child's report, a forwarded agent
    // message) are withheld by withholdProjectSkillContentFromRequest with
    // their own message; this pass covers assistant rows only.
    // An ordinary assistant turn stamped at dispatch (its request advertised
    // project skill descriptions — see turnRequestBuilder) is withheld the
    // same way, in the turn's own words.
    if (message.role === "assistant" && summaryCarriesProjectSkillContent(message)) {
      return {
        ...message,
        parts: [
          {
            type: "text",
            text: isDurableSummaryRow(message)
              ? COMPACTION_SUMMARY_WITHHELD_MESSAGE
              : PROJECT_SKILL_TURN_WITHHELD_MESSAGE,
          },
        ],
      };
    }
    let changed = false;
    const parts = message.parts.map((part) => {
      if (part.type !== "dynamic-tool" || part.state !== "output-available") return part;
      if (
        (SKILL_CONTENT_TOOLS.has(part.toolName) ||
          part.toolName === "memory" ||
          part.toolName === "intuition" ||
          part.toolName === "session_history" ||
          part.toolName === "task_list" ||
          part.toolName === "task" ||
          part.toolName === "task_await" ||
          part.toolName === "bash") &&
        toolOutputCarriesProjectSkillContent(part.toolName, part.output)
      ) {
        changed = true;
        return {
          ...part,
          output: withheldToolOutput(part.toolName, PROJECT_SKILL_CONTENT_WITHHELD_MESSAGE),
        };
      }
      if (part.toolName === "code_execution") {
        const redacted = redactCodeExecutionOutput(part.output);
        if (redacted.changed) {
          changed = true;
          return { ...part, output: redacted.output };
        }
      }
      return part;
    });
    if (!changed) return message;
    // The stream persists a tool result, the prose that follows it and every
    // later tool call of the same step in ONE assistant row, and any of them
    // can carry the model's copy of the withheld output — prose, or the
    // arguments/result of a sibling tool call. A tainted row therefore loses
    // its text and reasoning, and every other tool part's input and output;
    // the parts keep their ids so the call/result pairing survives.
    return {
      ...message,
      parts: parts
        .filter((part) => part.type !== "reasoning")
        .map((part) => {
          if (part.type === "text") {
            return { ...part, text: PROJECT_SKILL_TEXT_WITHHELD_MESSAGE };
          }
          if (part.type !== "dynamic-tool" || SKILL_CONTENT_TOOLS.has(part.toolName)) {
            return part;
          }
          // A sibling code_execution can hold the copy in its code (input),
          // return value or console without a nested skill read of its own,
          // so it is withheld whole like every other sibling — in the
          // execution's own failed shape (the first pass replaced only the
          // executions that read a skill themselves; this is idempotent over
          // that replacement).
          if (part.toolName === "code_execution") {
            return {
              ...part,
              input: {},
              ...(part.state === "output-available"
                ? { output: withheldCodeExecutionOutput(part.output) }
                : {}),
            };
          }
          return {
            ...part,
            input: {},
            ...(part.state === "output-available"
              ? { output: withheldToolOutput(part.toolName, PROJECT_SKILL_TEXT_WITHHELD_MESSAGE) }
              : {}),
          };
        }),
    };
  });
}

/**
 * A withheld tool output in the tool's own failure shape, so the provider's
 * view of the call stays well-formed (and the replacement is idempotent).
 */
function withheldToolOutput(toolName: string, message: string): Record<string, unknown> {
  return toolName === "intuition"
    ? { kind: "error", isError: true, message }
    : { success: false, error: message };
}

/**
 * Project skill content inside a step's provider-facing messages: tool results
 * appended by EARLIER STEPS OF THE SAME STREAM (a routed global skill reading a
 * project skill through agent_skill_read, directly or nested in a
 * code_execution call). The request scan ran before those steps existed, so
 * the per-step consent gate re-scans with this before every provider call.
 */
export function stepMessagesCarryProjectSkillContent(messages: readonly ModelMessage[]): boolean {
  return messages.some((message) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return false;
    return message.content.some((part) => {
      if (part.type !== "tool-result") return false;
      const output: unknown = part.output;
      // AI SDK tool outputs are typed envelopes ({ type: "json", value }); older
      // rows carry the bare value.
      const value =
        typeof output === "object" && output !== null && "value" in output
          ? (output as { value: unknown }).value
          : output;
      return toolOutputCarriesProjectSkillContent(part.toolName, value);
    });
  });
}

/**
 * The skills `messages` loaded, newest last. `bridged` adds the agent_skill_read calls that
 * bash-only bash calls made through `xum tool` (HistoryService.readBridgedCalls).
 */
export function extractLoadedSkillSnapshotsFromMessages(
  messages: MuxMessage[],
  bridged: BridgedCallsByBashCall = NO_BRIDGED_CALLS
): LoadedSkillSnapshot[] {
  assert(Array.isArray(messages), "extractLoadedSkillSnapshotsFromMessages requires messages");

  const snapshots: LoadedSkillSnapshot[] = [];
  for (const message of messages) {
    snapshots.push(...extractLoadedSkillSnapshotsFromMessage(message, bridged));
  }

  return mergeLoadedSkillSnapshots(snapshots);
}
