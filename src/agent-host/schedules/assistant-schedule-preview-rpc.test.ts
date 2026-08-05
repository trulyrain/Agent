import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcRequestSchema,
} from "../protocol";
import { AgentHostService } from "../service";
import { assistantSchedulePreviewResultSchema } from "./assistant-schedule-protocol";

const roots: string[] = [];
const databases: AgentHostDatabase[] = [];
const NOW = "2026-08-05T03:04:05.000Z";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("AC-10F assistant Schedule preview Host RPC", () => {
  it("rejects a result whose next occurrence is not strictly after evaluation", () => {
    expect(assistantSchedulePreviewResultSchema.safeParse({
      schemaVersion: 1,
      evaluatedAt: NOW,
      nextRunAt: NOW,
    }).success).toBe(false);
  });

  it("uses Host time and returns the next occurrence without mutation", async () => {
    const { databasePath, service } = fixture();
    const before = durableSnapshot(databasePath);

    const result = await service.handle(rpcRequestSchema.parse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-preview-daily",
      method: "assistant.schedule.preview",
      params: {
        trigger: {
          kind: "daily",
          localTime: "09:00",
          timeZone: "Asia/Seoul",
        },
      },
    }));

    expect(assistantSchedulePreviewResultSchema.parse(result)).toEqual({
      schemaVersion: 1,
      evaluatedAt: NOW,
      nextRunAt: "2026-08-06T00:00:00.000Z",
    });
    expect(durableSnapshot(databasePath)).toEqual(before);
  });

  it("omits nextRunAt for a past or exactly-current once trigger", async () => {
    const { databasePath, service } = fixture();
    const before = durableSnapshot(databasePath);

    const result = await service.handle(rpcRequestSchema.parse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-preview-past-once",
      method: "assistant.schedule.preview",
      params: {
        trigger: { kind: "once", at: "2026-08-05T03:04:04.999Z" },
      },
    }));

    expect(assistantSchedulePreviewResultSchema.parse(result)).toEqual({
      schemaVersion: 1,
      evaluatedAt: NOW,
    });
    expect(result).not.toHaveProperty("nextRunAt");
    const boundary = await service.handle(rpcRequestSchema.parse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-preview-current-once",
      method: "assistant.schedule.preview",
      params: {
        trigger: { kind: "once", at: NOW },
      },
    }));
    expect(assistantSchedulePreviewResultSchema.parse(boundary)).toEqual({
      schemaVersion: 1,
      evaluatedAt: NOW,
    });
    expect(durableSnapshot(databasePath)).toEqual(before);
  });

  it.each([
    {
      name: "skips a DST gap",
      evaluatedAt: "2026-03-08T05:00:00.000Z",
      localTime: "02:30",
      nextRunAt: "2026-03-09T06:30:00.000Z",
    },
    {
      name: "selects the earlier instant in a DST overlap",
      evaluatedAt: "2026-11-01T04:00:00.000Z",
      localTime: "01:30",
      nextRunAt: "2026-11-01T05:30:00.000Z",
    },
  ])("$name through the Host RPC boundary", async ({
    evaluatedAt,
    localTime,
    nextRunAt,
  }) => {
    const { databasePath, service } = fixture(evaluatedAt);
    const before = durableSnapshot(databasePath);

    const result = await service.handle(rpcRequestSchema.parse({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: `request-schedule-preview-dst-${localTime}`,
      method: "assistant.schedule.preview",
      params: {
        trigger: {
          kind: "daily",
          localTime,
          timeZone: "America/New_York",
        },
      },
    }));

    expect(assistantSchedulePreviewResultSchema.parse(result)).toEqual({
      schemaVersion: 1,
      evaluatedAt,
      nextRunAt,
    });
    expect(durableSnapshot(databasePath)).toEqual(before);
  });
});

function fixture(now = NOW) {
  const root = mkdtempSync(path.join(tmpdir(), "ari-schedule-preview-rpc-"));
  roots.push(root);
  const databasePath = path.join(root, "host.db");
  const database = new AgentHostDatabase(databasePath);
  databases.push(database);
  return {
    database,
    databasePath,
    service: new AgentHostService(database, {
      hostId: "host-schedule-preview-rpc",
      now: () => Date.parse(now),
    }),
  };
}

function durableSnapshot(databasePath: string) {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map(({ name }) => {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const rows = database.prepare(`SELECT * FROM ${quoted}`).all()
        .map((row) => normalizeRow(row as Record<string, unknown>))
        .sort((left, right) => JSON.stringify(left).localeCompare(
          JSON.stringify(right),
        ));
      return [name, rows];
    }));
  } finally {
    database.close();
  }
}

function normalizeRow(row: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key,
    Buffer.isBuffer(value) ? `buffer:${value.toString("hex")}` : value,
  ]));
}
