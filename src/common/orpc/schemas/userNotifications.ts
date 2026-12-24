import { z } from "zod";

export const UserNotificationKindSchema = z.enum(["needs_you", "finished", "failed"]).meta({
  description:
    "needs_you: a question, a plan to review or a command to approve. finished: a turn ended in a " +
    "workspace with Notify on all responses on. failed: a turn ended with an error.",
});

export const UserNotificationItemSchema = z.object({
  workspaceId: z.string(),
  kind: UserNotificationKindSchema,
  title: z.string(),
  body: z.string(),
  at: z.number().meta({ description: "Unix ms when it happened, on the server's clock" }),
});

export const UserNotificationPollInputSchema = z.object({
  after: z.string().nullish().meta({
    description: "The cursor of the last reply. Without one the reply is only a starting cursor.",
  }),
  kinds: z.array(UserNotificationKindSchema),
});

export const UserNotificationPollSchema = z.object({
  cursor: z.string(),
  items: z.array(UserNotificationItemSchema).meta({
    description: "At most one per workspace, newest first",
  }),
});

export type UserNotificationKind = z.infer<typeof UserNotificationKindSchema>;
export type UserNotificationItem = z.infer<typeof UserNotificationItemSchema>;
export type UserNotificationPoll = z.infer<typeof UserNotificationPollSchema>;
