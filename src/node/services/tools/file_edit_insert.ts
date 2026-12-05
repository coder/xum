import { fileToolSandboxContext } from "@/node/services/agentSandbox/fileToolSandbox";
import { tool } from "ai";
import type { FileEditInsertToolArgs, FileEditInsertToolResult } from "@/common/types/tools";
import {
  EDIT_FAILED_NOTE_PREFIX,
  FILE_EDIT_DIFF_OMITTED_MESSAGE,
  NOTE_READ_FILE_RETRY,
} from "@/common/types/tools";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { generateDiff, resolvePathWithinCwd, validatePlanModeAccess } from "./fileCommon";
import { executeFileEditOperation } from "./file_edit_operation";
import { anyBreakPattern, whitespaceMismatchHint } from "./file_edit_replace_shared";
import { convertNewlines, detectFileEol } from "./eol";
import { fileExists } from "@/node/utils/runtime/fileExists";
import { writeFileString } from "@/node/utils/runtime/helpers";
import { RuntimeError } from "@/node/runtime/Runtime";
import type { Runtime } from "@/node/runtime/Runtime";
import { getErrorMessage } from "@/common/utils/errors";

const READ_AND_RETRY_NOTE = `${EDIT_FAILED_NOTE_PREFIX} ${NOTE_READ_FILE_RETRY}`;

interface InsertOperationSuccess {
  success: true;
  newContent: string;
  metadata: Record<string, never>;
}

interface InsertOperationFailure {
  success: false;
  error: string;
  note?: string;
}

type InsertContentOptions = Pick<FileEditInsertToolArgs, "insert_before" | "insert_after">;

function guardFailure(error: string, hint?: string): InsertOperationFailure {
  return {
    success: false,
    error,
    note: hint === undefined ? READ_AND_RETRY_NOTE : `${EDIT_FAILED_NOTE_PREFIX} ${hint}`,
  };
}

export const createFileEditInsertTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    description: TOOL_DEFINITIONS.file_edit_insert.description,
    inputSchema: TOOL_DEFINITIONS.file_edit_insert.schema,
    execute: async (
      { path, content, insert_before, insert_after }: FileEditInsertToolArgs,
      { abortSignal }
    ): Promise<FileEditInsertToolResult> => {
      try {
        const {
          correctedPath,
          warning: pathWarning,
          resolvedPath,
        } = await resolvePathWithinCwd(
          path,
          config.cwd,
          config.runtime,
          "write",
          fileToolSandboxContext(config)
        );
        path = correctedPath;

        // Validate plan mode access restrictions
        const planModeError = await validatePlanModeAccess(path, config);
        if (planModeError) {
          return planModeError;
        }

        const exists = await fileExists(config.runtime, resolvedPath, abortSignal);

        if (!exists) {
          return await insertIntoMissingFile(
            config,
            { path, resolvedPath, pathWarning },
            content,
            { insert_before, insert_after },
            abortSignal
          );
        }

        return executeFileEditOperation({
          config,
          filePath: path,
          abortSignal,
          operation: (originalContent) =>
            insertContent(originalContent, content, {
              insert_before,
              insert_after,
            }),
        });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "EACCES") {
          return {
            success: false,
            error: `Permission denied: ${path}`,
          };
        }

        const message = getErrorMessage(error);
        return {
          success: false,
          error: `Failed to insert content: ${message}`,
        };
      }
    },
  });
};

/** The tool's result for an insert into a missing file, the created file recorded. */
async function insertIntoMissingFile(
  config: ToolConfiguration,
  file: { path: string; resolvedPath: string; pathWarning?: string },
  content: string,
  anchors: InsertContentOptions,
  abortSignal?: AbortSignal
): Promise<FileEditInsertToolResult> {
  let created: InsertOperationSuccess | InsertOperationFailure;
  try {
    created = await createMissingFile(config.runtime, file, content, anchors, abortSignal);
  } catch (err) {
    if (err instanceof RuntimeError) {
      return {
        success: false,
        error: err.message,
      };
    }
    throw err;
  }
  if (!created.success) {
    return created;
  }

  // Record file state for post-compaction attachment tracking
  if (config.recordFileState) {
    try {
      const newStat = await config.runtime.stat(file.resolvedPath, abortSignal);
      await config.recordFileState(file.resolvedPath, {
        content: created.newContent,
        timestamp: newStat.modifiedTime.getTime(),
      });
    } catch {
      // File stat failed, skip recording
    }
  }

  const diff = generateDiff(file.resolvedPath, "", created.newContent);
  return {
    success: true,
    diff: FILE_EDIT_DIFF_OMITTED_MESSAGE,
    ui_only: {
      file_edit: {
        diff,
      },
    },
    ...(file.pathWarning && { warning: file.pathWarning }),
  };
}

/**
 * An insert into a missing file, which reads as empty: without an anchor it creates the file
 * holding exactly the content, and an anchor finds nothing, so the insert is refused and the
 * path stays missing instead of being created as if the anchor were not there.
 */
async function createMissingFile(
  runtime: Runtime,
  file: { path: string; resolvedPath: string },
  content: string,
  anchors: InsertContentOptions,
  abortSignal?: AbortSignal
): Promise<InsertOperationSuccess | InsertOperationFailure> {
  const created = insertContent("", content, anchors);
  if (!created.success) {
    return {
      success: false,
      error: `File not found: ${file.path}. An anchor needs an existing file; omit insert_before and insert_after to create it with the content.`,
    };
  }
  await writeFileString(runtime, file.resolvedPath, created.newContent, abortSignal);
  return created;
}

/**
 * The file with `contentToInsert` right before or after the one place its anchor is. Like
 * old_string, the anchor's line breaks match any break of the file (#1580), and a copy that
 * overlaps the first (`aa` twice in `aaa`) is a second place, so the anchor is not unique.
 */
function insertContent(
  originalContent: string,
  contentToInsert: string,
  { insert_before, insert_after }: InsertContentOptions
): InsertOperationSuccess | InsertOperationFailure {
  // The schema refuses both anchors at once, so at most one is set.
  const after = insert_after != null;
  const anchor = after ? insert_after : insert_before;
  if (anchor == null) {
    // Empty files have no anchors to match against, so a guardless insert fills them (as it
    // creates a missing file).
    if (originalContent.length === 0) {
      return { success: true, newContent: contentToInsert, metadata: {} };
    }
    return guardFailure(
      "Provide either insert_before or insert_after guard when editing existing files."
    );
  }
  const label = after ? "insert_after" : "insert_before";

  const pattern = anyBreakPattern(anchor);
  const first = pattern.exec(originalContent);
  if (first === null) {
    return guardFailure(
      `Guard mismatch: unable to find ${label} substring in the current file.`,
      whitespaceMismatchHint(originalContent, anchor)
    );
  }
  pattern.lastIndex = first.index + 1;
  if (pattern.exec(originalContent) !== null) {
    return guardFailure(
      `Guard mismatch: ${label} substring matched multiple times. Include more surrounding context (e.g., full signature, adjacent lines) to make it unique.`
    );
  }

  const at = after ? first.index + first[0].length : first.index;
  const insertion = convertNewlines(contentToInsert, detectFileEol(originalContent));
  return {
    success: true,
    newContent: originalContent.slice(0, at) + insertion + originalContent.slice(at),
    metadata: {},
  };
}
