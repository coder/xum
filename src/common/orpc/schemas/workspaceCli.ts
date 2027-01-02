import { AgentIdSchema } from "@/common/schemas/ids";
import { parseThinkingInput } from "@/common/types/thinking";
import { AGENT_SPEEDS } from "@/common/utils/ai/modelEffortSlug";
import { z } from "zod";

// The sender comes from the server. In particular, neither a parent flag nor a
// bash trace is evidence of identity.
export const CliOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person") }),
  z.object({
    kind: z.literal("workspace"),
    workspaceId: z.string().min(1),
    generation: z.string().min(1),
  }),
]);
export type CliOrigin = z.infer<typeof CliOriginSchema>;

const workspaceId = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^/\\\0]+$/)
  .refine((id) => id !== "." && id !== "..");
const requestId = z.uuid().toLowerCase();
const message = z
  .string()
  .max(1_000_000)
  .refine((value) => value.trim().length > 0, "A message is required");
export const CliTargetSchema = z.strictObject({ workspaceId });
export const CliStatusSchema = z.strictObject({ requestId });
export const CliRunSchema = z.strictObject({
  requestId,
  message,
  parentId: workspaceId.optional(),
  dir: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  agentId: AgentIdSchema.optional(),
  thinking: z
    .string()
    .refine((v) => parseThinkingInput(v) != null, "Invalid thinking level")
    .optional(),
  speed: z.enum(AGENT_SPEEDS).optional(),
  runtime: z.enum(["local", "worktree"]).optional(),
  isolation: z.enum(["fork", "none"]).optional(),
  title: z.string().trim().min(1).optional(),
  detach: z.boolean().optional(),
});
export const CliRunCallSchema = CliRunSchema.extend({
  // Wake the calling workspace when this detached run ends. A preference, not an identity: the
  // server wakes only the workspace that authenticated the request. It stays out of CliRunSchema,
  // which older builds read stored requests with and which rejects unknown keys.
  notify: z.boolean().optional(),
});
export const CliSendSchema = z.strictObject({ requestId, workspaceId, message });
export type CliRunInput = z.infer<typeof CliRunSchema>;
export type CliRunCall = z.infer<typeof CliRunCallSchema>;
export type CliSendInput = z.infer<typeof CliSendSchema>;
export const CliWorkspaceSchema = z.object({
  workspaceId,
  name: z.string(),
  title: z.string().optional(),
  parentId: workspaceId.optional(),
  projectPath: z.string(),
  status: z.string(),
});
export type CliWorkspace = z.infer<typeof CliWorkspaceSchema>;

const target = { requestId, workspaceId };
export const CliReceiptSchema = z.discriminatedUnion("state", [
  z.object({ ...target, state: z.enum(["queued", "running"]) }),
  z.object({ ...target, state: z.literal("completed"), answer: z.string() }),
  z.object({
    ...target,
    state: z.enum(["failed", "stopped", "superseded", "held", "gone", "unknown"]),
    error: z.string(),
  }),
]);
export type CliReceipt = z.infer<typeof CliReceiptSchema>;
export type CliOutcome = Exclude<CliReceipt, { state: "queued" | "running" }>;
export const CliLogEntrySchema = z.object({
  text: z.string(),
  role: z.string(),
  fromWorkspaceId: workspaceId.optional(),
  sequence: z.number().int(),
});
