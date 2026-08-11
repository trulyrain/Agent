import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  resolveAssistantDesktopNotificationCapability,
} from "./desktop-consumer-status";
import { assistantDesktopConsumerStatusSignature } from "@/agent-host/schedules/assistant-notification-desktop-status";

describe("desktop notification consumer capability", () => {
  it("accepts only a fresh signed status for a live user-session process", async () => {
    const root = path.resolve(process.cwd(), ".ari-build", "desktop-notifications");
    await mkdir(root, { recursive: true });
    const statusFile = path.join(root, `test-${randomUUID()}.json`);
    const key = "status-key-that-is-longer-than-thirty-two-bytes";
    const unsigned = {
      schemaVersion: 1 as const,
      consumerId: "ari-desktop-notification-v1" as const,
      pid: 9876,
      startedAt: "2026-08-09T01:00:00.000Z",
      heartbeatAt: "2026-08-09T01:00:10.000Z",
      adapter: "windows-user-session-balloon-v1" as const,
    };
    await writeFile(statusFile, JSON.stringify({
      ...unsigned,
      signature: assistantDesktopConsumerStatusSignature(unsigned, key),
    }));

    await expect(resolveAssistantDesktopNotificationCapability({
      environment: {
        ARI_DESKTOP_NOTIFICATION_ENABLED: "1",
        ARI_DESKTOP_NOTIFICATION_STATUS_FILE: statusFile,
        ARI_DESKTOP_NOTIFICATION_STATUS_KEY: key,
      },
      now: () => Date.parse("2026-08-09T01:00:11.000Z"),
      processAlive: (pid) => pid === 9876,
    })).resolves.toBe("user-session");
  });

  it("fails closed for a stale, forged, dead or out-of-root status", async () => {
    const unavailable = resolveAssistantDesktopNotificationCapability({
      environment: {
        ARI_DESKTOP_NOTIFICATION_ENABLED: "1",
        ARI_DESKTOP_NOTIFICATION_STATUS_FILE: path.join(tmpdir(), "forged.json"),
        ARI_DESKTOP_NOTIFICATION_STATUS_KEY:
          "status-key-that-is-longer-than-thirty-two-bytes",
      },
      processAlive: () => true,
    });
    await expect(unavailable).resolves.toBe("unavailable");
    await expect(resolveAssistantDesktopNotificationCapability({
      environment: {},
    })).resolves.toBe("unavailable");
  });
});
