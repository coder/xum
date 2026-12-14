import * as path from "path";

import type { TodoItem } from "@/common/types/tools";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";

const TODO_FILE_NAME = "todos.json";

/**
 * Get path to todos.json file in the workspace's session directory.
 */
export function getTodoFilePath(workspaceSessionDir: string): string {
  return path.join(workspaceSessionDir, TODO_FILE_NAME);
}

export function coerceTodoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const result: TodoItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;

    const content = (item as { content?: unknown }).content;
    const status = (item as { status?: unknown }).status;

    if (typeof content !== "string") continue;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") continue;

    // A file without waitingOn (an older build's) reads as before; a non-string one is dropped.
    const waitingOn = (item as { waitingOn?: unknown }).waitingOn;
    result.push(
      typeof waitingOn === "string" ? { content, status, waitingOn } : { content, status }
    );
  }

  return result;
}

/**
 * Read todos from the workspace session directory. `files` is the session's SessionFiles (the
 * memory volume in the in-memory loop). Callers outside the loop keep the Node default.
 */
export async function readTodosForSessionDir(
  workspaceSessionDir: string,
  files: SessionFiles
): Promise<TodoItem[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await files.promises.readFile(getTodoFilePath(workspaceSessionDir), "utf-8")
    );
  } catch {
    // No file yet, or a partial or hand-edited one that does not parse: no list.
    return [];
  }
  return coerceTodoItems(parsed);
}
