import type { TodoItem } from "@/common/types/tools";

type TodoLikeStatus = TodoItem["status"];

interface TodoLikeItem {
  status: TodoLikeStatus;
}

export interface TodoStatusSummary {
  emoji: "✓" | "🔄" | "○";
  message: string;
}

/**
 * Words with which an agent says an open item waits on something ("waits on CI", "until the user
 * answers", "after #123 merges"), read from real nudged lists. scripts/todo-nudge-audit.ts keeps
 * its own copy (rule R8) because it imports nothing.
 */
const TODO_WAIT_REASON =
  /\b(wait|waits|waiting|blocked|until|once|on resume|after (the|your|it|ci|codex|merge|#)|needs? (your|the user)|your (go-ahead|choice|answer|approval)|watcher)\b/i;

/** What an item records in waitingOn, trimmed, or null when it records nothing. */
export function todoItemWaitingOn(todo: Pick<TodoItem, "waitingOn">): string | null {
  const reason = todo.waitingOn?.trim() ?? "";
  return reason === "" ? null : reason;
}

/**
 * Whether an open item says what it waits on, in waitingOn or in its text. The turn-end nudge
 * skips a list whose open items all do (decision 2026-12-14, Option C).
 */
export function todoItemGivesWaitReason(todo: TodoItem): boolean {
  return todoItemWaitingOn(todo) !== null || TODO_WAIT_REASON.test(todo.content);
}

export function renderTodoItemsAsMarkdownList(todos: TodoItem[]): string {
  return todos
    .map((todo) => {
      const statusMarker =
        todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[>]" : "[ ]";
      const waitingOn = todo.status === "completed" ? null : todoItemWaitingOn(todo);
      return `- ${statusMarker} ${todo.content}${waitingOn ? ` (waiting on ${waitingOn})` : ""}`;
    })
    .join("\n");
}

/** A plan with every step done: the TODO chip reads 5/5 until the next turn starts. */
export function isTodoListFinished(todos: readonly TodoLikeItem[]): boolean {
  return todos.length > 0 && todos.every((todo) => todo.status === "completed");
}

/**
 * Sidebar and landing-card status should reflect the most actionable todo item,
 * so we surface in-progress work first, then the next pending task, and finally
 * the most recent completion while the finished list is still visible.
 */
export function deriveTodoStatus(todos: readonly TodoItem[]): TodoStatusSummary | undefined {
  const inProgressTodo = todos.find((todo) => todo.status === "in_progress");
  if (inProgressTodo) {
    return { emoji: "🔄", message: inProgressTodo.content };
  }

  const pendingTodo = todos.find((todo) => todo.status === "pending");
  if (pendingTodo) {
    return { emoji: "○", message: pendingTodo.content };
  }

  for (let index = todos.length - 1; index >= 0; index--) {
    const todo = todos[index];
    if (todo.status === "completed") {
      return { emoji: "✓", message: todo.content };
    }
  }

  return undefined;
}

/**
 * `propose_plan` ends the active planning turn immediately, so any in-progress
 * todo steps need to flip to completed even though the model does not get a
 * follow-up turn to call `todo_write` again.
 */
export function completeInProgressTodoItems<T extends TodoLikeItem>(todos: T[]): T[] {
  let changed = false;
  const nextTodos = todos.map((todo) => {
    if (todo.status !== "in_progress") {
      return todo;
    }

    changed = true;
    return { ...todo, status: "completed" };
  });

  return changed ? nextTodos : todos;
}
