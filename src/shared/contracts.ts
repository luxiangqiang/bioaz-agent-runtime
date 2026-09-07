import { z } from "zod";

/** Deliberately contains no Agent configuration fields. Runtime loads those by Thread.agent_version_id. */
export const runRequestSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  client_message_id: z.string().uuid(),
}).strict();
