import { z } from "zod";

export const WorkspaceTurnFinalMessageRefSchema = z
  .object({
    messageId: z.string().min(1),
    model: z.string().optional(),
    agentId: z.string().optional(),
    finishReason: z.string().optional(),
    usageSummary: z
      .object({
        inputTokens: z.number().optional(),
        outputTokens: z.number().optional(),
        totalTokens: z.number().optional(),
      })
      .strict()
      .optional(),
    partCount: z.number().int().min(0).optional(),
    textCharCount: z.number().int().min(0).optional(),
  })
  .strict();

export type WorkspaceTurnFinalMessageRef = z.infer<typeof WorkspaceTurnFinalMessageRefSchema>;

/** The shared schema with unknown keys dropped at every level, for knownFinalMessageRefFields. */
const KnownFinalMessageRefFieldsSchema = WorkspaceTurnFinalMessageRefSchema.extend({
  usageSummary: WorkspaceTurnFinalMessageRefSchema.shape.usageSummary.unwrap().strip().optional(),
}).strip();

/**
 * The fields of a final-message reference this build knows, for a tool result: a handle record a
 * newer build wrote keeps its unknown keys on read (taskHandleStore), and they must not reach the
 * model.
 */
export function knownFinalMessageRefFields(
  ref: WorkspaceTurnFinalMessageRef | undefined
): WorkspaceTurnFinalMessageRef | undefined {
  return ref == null ? undefined : KnownFinalMessageRefFieldsSchema.parse(ref);
}
