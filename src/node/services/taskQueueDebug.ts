import { resolveXumEnvironmentValue } from "@/common/compat/legacyMux";

export function taskQueueDebug(message: string, details?: Record<string, unknown>): void {
  if (resolveXumEnvironmentValue("DEBUG_TASK_QUEUE", process.env) !== "1") return;
  // eslint-disable-next-line no-console -- opt-in trace (XUM_DEBUG_TASK_QUEUE=1) that must print whatever the log level is
  console.log(`[task-queue] ${message}`, details ?? {});
}
