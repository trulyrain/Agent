import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { AssistantScheduleRequestStore } from "./assistant-schedule-request-store";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe("AC-10B assistant schedule request store", () => {
  it("stores immutable UTF-8 bytes by content hash and verifies them after restart", async () => {
    const root = await temporaryRoot();
    const bytes = Buffer.from("매일 공식 릴리스 노트를 조사하고 출처를 검증하세요.", "utf8");
    const first = new AssistantScheduleRequestStore(root);
    const receipt = await first.put(bytes);
    expect(receipt.blobRef).toBe(`blobs/sha256/${receipt.sha256.slice(0, 2)}/${receipt.sha256}`);
    expect(await first.put(bytes)).toEqual(receipt);

    const restarted = new AssistantScheduleRequestStore(root);
    const restored = await restarted.get(receipt.blobRef, receipt.sha256, receipt.byteCount);
    expect(restored.equals(bytes)).toBe(true);
    restored.fill(0);
    bytes.fill(0);
  });

  it("keeps request bytes out of the durable schedule aggregate and outbox", async () => {
    const root = await temporaryRoot();
    const databasePath = path.join(root, "host.sqlite");
    const secretPrompt = `SCHEDULE_REQUEST_CANARY_${"x".repeat(48)}`;
    const promptBytes = Buffer.from(secretPrompt, "utf8");
    const store = new AssistantScheduleRequestStore(path.join(root, "requests"));
    const receipt = await store.put(promptBytes);
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    journal.create({
      idempotencyKey: "schedule:create:blob-bound",
      scheduleId: "schedule:blob-bound",
      displayName: "Blob-bound schedule",
      projectId: "11111111-1111-4111-8111-111111111111",
      request: receipt,
      trigger: { kind: "once", at: "2026-08-05T00:00:00.000Z" },
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    database.close();

    const databaseParts = await Promise.all(
      (await readdir(root)).filter((entry) => entry.startsWith("host.sqlite")).map((entry) => readFile(path.join(root, entry))),
    );
    const databaseBytes = Buffer.concat(databaseParts);
    databaseParts.forEach((part) => part.fill(0));
    expect(databaseBytes.includes(Buffer.from(secretPrompt, "utf8"))).toBe(false);
    const restartedDatabase = new AgentHostDatabase(databasePath);
    expect(JSON.stringify(new AssistantScheduleJournal(restartedDatabase).get("schedule:blob-bound"))).not.toContain(secretPrompt);
    restartedDatabase.close();
    databaseBytes.fill(0);
    promptBytes.fill(0);
  });

  it("rejects invalid UTF-8, oversized input, traversal and tampered bytes", async () => {
    const root = await temporaryRoot();
    const store = new AssistantScheduleRequestStore(root);
    await expect(store.put(Buffer.from([0xc3, 0x28]))).rejects.toThrow();
    await expect(store.put(Buffer.alloc(1024 * 1024 + 1, 0x61))).rejects.toThrow(/1048576/iu);
    await expect(store.get("../outside", "a".repeat(64), 1)).rejects.toThrow(/reference/iu);

    const source = Buffer.from("immutable request", "utf8");
    const receipt = await store.put(source);
    await writeFile(path.join(root, ...receipt.blobRef.split("/")), "tampered", "utf8");
    await expect(store.get(receipt.blobRef, receipt.sha256, receipt.byteCount)).rejects.toThrow(/changed|integrity/iu);
    source.fill(0);
  });
});

async function temporaryRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-request-"));
  directories.push(root);
  return root;
}
