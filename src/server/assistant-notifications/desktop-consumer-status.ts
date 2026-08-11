import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  assistantDesktopConsumerStatusSchema,
  assistantDesktopConsumerStatusSignature,
} from "@/agent-host/schedules/assistant-notification-desktop-status";

const STATUS_MAX_AGE_MS = 15_000;
export type AssistantDesktopNotificationCapability =
  | "user-session"
  | "unavailable";

export async function resolveAssistantDesktopNotificationCapability(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  processAlive?: (pid: number) => boolean;
} = {}): Promise<AssistantDesktopNotificationCapability> {
  const environment = input.environment ?? process.env;
  if (environment.ARI_DESKTOP_NOTIFICATION_ENABLED !== "1") {
    return "unavailable";
  }
  const statusFile = environment.ARI_DESKTOP_NOTIFICATION_STATUS_FILE?.trim();
  const statusKey = environment.ARI_DESKTOP_NOTIFICATION_STATUS_KEY?.trim();
  if (!statusFile || !statusKey || Buffer.byteLength(statusKey, "utf8") < 32) {
    return "unavailable";
  }
  const allowedRoot = path.resolve(
    process.cwd(),
    ".ari-build",
    "desktop-notifications",
  );
  const resolvedStatusFile = path.resolve(statusFile);
  if (!isInside(allowedRoot, resolvedStatusFile)) return "unavailable";

  try {
    const bytes = await readFile(resolvedStatusFile);
    if (bytes.byteLength > 2_048) return "unavailable";
    const status = assistantDesktopConsumerStatusSchema.parse(
      JSON.parse(bytes.toString("utf8")),
    );
    const expected = assistantDesktopConsumerStatusSignature(status, statusKey);
    if (!safeEqual(status.signature, expected)) return "unavailable";
    const now = (input.now ?? Date.now)();
    const heartbeatAt = Date.parse(status.heartbeatAt);
    if (
      !Number.isFinite(heartbeatAt) ||
      heartbeatAt > now + 2_000 ||
      now - heartbeatAt > STATUS_MAX_AGE_MS
    ) {
      return "unavailable";
    }
    const processAlive = input.processAlive ?? defaultProcessAlive;
    return processAlive(status.pid) ? "user-session" : "unavailable";
  } catch {
    return "unavailable";
  }
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative);
}
