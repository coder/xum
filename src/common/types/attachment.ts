/**
 * Post-compaction attachment types.
 * These attachments are injected after compaction to preserve context that would otherwise be lost.
 */

import type { AgentSkillScope } from "@/common/types/agentSkill";
import type { TodoItem } from "@/common/types/tools";

export interface PlanFileReferenceAttachment {
  type: "plan_file_reference";
  planFilePath: string;
  planContent: string;
}

export interface EditedFileReference {
  path: string;
  diff: string;
  truncated: boolean;
}

export interface TodoListAttachment {
  type: "todo_list";
  todos: TodoItem[];
}

export interface EditedFilesReferenceAttachment {
  type: "edited_files_reference";
  files: EditedFileReference[];
}

export interface LoadedSkillSnapshot {
  name: string;
  scope: AgentSkillScope;
  sha256: string;
  body: string;
  frontmatterYaml?: string;
  truncated?: boolean;
}

export interface LoadedSkillsSnapshotAttachment {
  type: "loaded_skills_snapshot";
  skills: LoadedSkillSnapshot[];
}

export interface CompletedReportEntry {
  /** task_await-compatible ID: sub-agent taskId or workflow runId (wfr_...). */
  id: string;
  kind: "task" | "workflow";
  /** Sub-agent task title or workflow display name. */
  title?: string;
  /**
   * The report (and so its title) was distilled from a context carrying
   * project skill content — persisted with the report artifact, unknown for
   * legacy artifacts (read as carrying). A routed turn that excludes such
   * content withholds the title; kept under trust, it arms the consent gate.
   */
  carriesProjectSkillContent?: boolean;
  completedAtMs: number;
  /** Estimated token count of the persisted report markdown (~4 chars/token). */
  reportTokenEstimate?: number;
}

/**
 * Index of completed sub-agent/workflow reports whose full content was summarized
 * away by compaction. Reports persist on disk and can be re-fetched by ID via
 * task_await, so the index only carries handles — never report content.
 */
export interface CompletedReportsIndexAttachment {
  type: "completed_reports_index";
  reports: CompletedReportEntry[];
  /** Bash-only needs both paths because follow-up reports can live in an ancestor's session. */
  reportFiles?: { sessionDir: string; sessionsDir: string };
}

/**
 * Compact list of file paths the agent already read in summarized epochs
 * (continuous compaction). Paths only — contents can be re-read on demand — so the
 * model knows what it has already seen without re-reading everything.
 */
export interface ReadFilesReferenceAttachment {
  type: "read_files_reference";
  paths: string[];
}

/**
 * Published artifacts (Artifacts M4): handles only (path, title), so after compaction the model
 * still knows which artifacts exist and can republish or reread them. Rows written before
 * versions were removed carry `latestVersion` and `label` instead of `title`.
 */
export interface ArtifactsIndexAttachment {
  type: "artifacts_index";
  artifacts: Array<{ path: string; title?: string }>;
}

export type PostCompactionAttachment =
  | PlanFileReferenceAttachment
  | TodoListAttachment
  | LoadedSkillsSnapshotAttachment
  | EditedFilesReferenceAttachment
  | CompletedReportsIndexAttachment
  | ReadFilesReferenceAttachment
  | ArtifactsIndexAttachment;

/**
 * Exclusion state for post-compaction context items.
 * Items are identified by:
 * - "plan" for the plan file
 * - "todo" for the todo list
 * - "skills" for loaded skill snapshots
 * - "file:<path>" for tracked files (path is the full file path)
 */
export interface PostCompactionExclusions {
  excludedItems: string[];
}
