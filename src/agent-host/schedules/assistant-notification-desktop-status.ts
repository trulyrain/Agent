import { createHmac } from "node:crypto";

import { z } from "zod";

export const assistantDesktopConsumerStatusSchema = z.object({
  schemaVersion: z.literal(1),
  consumerId: z.literal("ari-desktop-notification-v1"),
  pid: z.number().int().positive().safe(),
  startedAt: z.string().datetime(),
  heartbeatAt: z.string().datetime(),
  adapter: z.literal("windows-user-session-balloon-v1"),
  signature: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
}).strict();

export type AssistantDesktopConsumerStatus = z.infer<
  typeof assistantDesktopConsumerStatusSchema
>;

export function assistantDesktopConsumerStatusSignature(
  status: Omit<AssistantDesktopConsumerStatus, "signature">,
  key: string,
): string {
  const canonical = [
    status.schemaVersion,
    status.consumerId,
    status.pid,
    status.startedAt,
    status.heartbeatAt,
    status.adapter,
  ].join("\0");
  return `sha256:${createHmac("sha256", key).update(canonical).digest("hex")}`;
}
