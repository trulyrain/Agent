import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { AssistantScheduleRequestStore } from "./assistant-schedule-request-store";

const directories: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "e".repeat(64) },
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

describe("AC-10B/AC-10G assistant schedule request store", () => {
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
      projectId: PROJECT_ID,
      request: receipt,
      scopeCommitment: PROJECT_SCOPE_COMMITMENT,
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

  it("persists a write-only stage lease across restart and consumes it only after success", async () => {
    const root = await temporaryRoot();
    const now = Date.now();
    const bytes = Buffer.from("restart-safe staged request", "utf8");
    const staged = await new AssistantScheduleRequestStore(root, 1_000, 2_000)
      .stage(bytes, now);
    const leasePath = path.join(root, "leases", `${staged.stageId}.json`);
    const leaseText = await readFile(leasePath, "utf8");
    expect(leaseText).not.toContain(bytes.toString("utf8"));
    expect(leaseText).toContain(staged.request.sha256);

    const restarted = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    await expect(restarted.withVerifiedStageLease(
      staged.stageId,
      staged.request,
      now + 999,
      () => { throw new Error("injected mutation failure"); },
    )).rejects.toThrow(/injected mutation failure/iu);
    await expect(access(leasePath)).resolves.toBeUndefined();
    await expect(restarted.withVerifiedStageLease(
      staged.stageId,
      staged.request,
      now + 999,
      () => "committed",
    )).resolves.toBe("committed");
    await expect(access(leasePath)).rejects.toThrow();
    bytes.fill(0);
  });

  it("expires at the exact clock boundary and protects shared or DB-referenced blobs", async () => {
    const root = await temporaryRoot();
    const now = Date.now();
    const store = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    const shared = Buffer.from("shared request", "utf8");
    const first = await store.stage(shared, now);
    const second = await store.stage(shared, now + 500);
    await expect(store.withVerifiedStageLease(
      first.stageId,
      first.request,
      now + 1_000,
      () => undefined,
    )).rejects.toThrow(/expired/iu);

    const firstSweep = await store.sweep(now + 1_200, () => []);
    expect(firstSweep.expiredLeasesRemoved).toBe(1);
    expect(firstSweep.orphanBlobsRemoved).toBe(0);
    await expect(readFile(path.join(root, ...first.request.blobRef.split("/"))))
      .resolves.toEqual(shared);

    const referencedSweep = await store.sweep(
      now + 4_000,
      () => [second.request.blobRef],
    );
    expect(referencedSweep.expiredLeasesRemoved).toBe(1);
    expect(referencedSweep.orphanBlobsRemoved).toBe(0);
    await expect(readFile(path.join(root, ...second.request.blobRef.split("/"))))
      .resolves.toEqual(shared);
    shared.fill(0);
  });

  it("serializes GC behind lease validation through commit and refreshes DB references", async () => {
    const root = await temporaryRoot();
    const now = Date.now();
    const store = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    const competingStore = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    const bytes = Buffer.from("mutation versus GC", "utf8");
    const staged = await store.stage(bytes, now);
    const target = path.join(root, ...staged.request.blobRef.split("/"));
    await utimes(target, new Date(now - 10_000), new Date(now - 10_000));
    const references = new Set<string>();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const mutation = store.withVerifiedStageLease(
      staged.stageId,
      staged.request,
      now + 100,
      async () => {
        enter();
        await blocked;
        references.add(staged.request.blobRef);
      },
    );
    await entered;
    let swept = false;
    const sweep = competingStore.sweep(now + 5_000, () => references)
      .then((result) => { swept = true; return result; });
    await Promise.resolve();
    expect(swept).toBe(false);
    await expect(readFile(target)).resolves.toEqual(bytes);
    release();
    await mutation;
    expect(await sweep).toEqual({
      expiredLeasesRemoved: 0,
      orphanBlobsRemoved: 0,
      temporaryFilesRemoved: 0,
    });
    await expect(readFile(target)).resolves.toEqual(bytes);
    bytes.fill(0);
  });

  it("collects the Blob-to-lease crash window after grace and fails closed on a tampered lease", async () => {
    const root = await temporaryRoot();
    const now = Date.now();
    const store = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    const orphanBytes = Buffer.from("orphan after blob publish", "utf8");
    const orphan = await store.put(orphanBytes);
    const orphanPath = path.join(root, ...orphan.blobRef.split("/"));
    await utimes(orphanPath, new Date(now - 10_000), new Date(now - 10_000));
    expect(await store.sweep(now, () => [])).toEqual({
      expiredLeasesRemoved: 0,
      orphanBlobsRemoved: 1,
      temporaryFilesRemoved: 0,
    });
    await expect(access(orphanPath)).rejects.toThrow();

    const temporaryId = "11111111-1111-4111-8111-111111111111";
    const temporaryBlobDirectory = path.join(root, "blobs", "sha256", "cc");
    await mkdir(temporaryBlobDirectory);
    const temporaryBlob = path.join(
      temporaryBlobDirectory,
      `${"c".repeat(64)}.${temporaryId}.tmp`,
    );
    const temporaryLease = path.join(
      root,
      "leases",
      `${temporaryId}.json.${temporaryId}.tmp`,
    );
    await writeFile(temporaryBlob, "pre-publish request bytes", "utf8");
    await writeFile(temporaryLease, "pre-publish lease metadata", "utf8");
    await utimes(temporaryBlob, new Date(now - 10_000), new Date(now - 10_000));
    await utimes(temporaryLease, new Date(now - 10_000), new Date(now - 10_000));
    expect(await store.sweep(now, () => [])).toEqual({
      expiredLeasesRemoved: 0,
      orphanBlobsRemoved: 0,
      temporaryFilesRemoved: 2,
    });
    await expect(access(temporaryBlob)).rejects.toThrow();
    await expect(access(temporaryLease)).rejects.toThrow();

    const stagedBytes = Buffer.from("tamper protected", "utf8");
    const staged = await store.stage(stagedBytes, now);
    const stagedPath = path.join(root, ...staged.request.blobRef.split("/"));
    await utimes(stagedPath, new Date(now - 10_000), new Date(now - 10_000));
    const leasePath = path.join(root, "leases", `${staged.stageId}.json`);
    const validLease = JSON.parse(await readFile(leasePath, "utf8")) as
      Record<string, unknown>;
    await writeFile(leasePath, JSON.stringify({
      ...validLease,
      ownerId: "e".repeat(64),
    }), "utf8");
    await expect(store.sweep(now + 5_000, () => []))
      .rejects.toThrow(/identity changed/iu);
    await expect(readFile(stagedPath)).resolves.toEqual(stagedBytes);
    await writeFile(leasePath, "{\"schemaVersion\":1}", "utf8");
    await expect(store.sweep(now + 5_000, () => []))
      .rejects.toThrow(/invalid|required|changed/iu);
    await expect(access(leasePath)).resolves.toBeUndefined();
    await expect(readFile(stagedPath)).resolves.toEqual(stagedBytes);
    orphanBytes.fill(0);
    stagedBytes.fill(0);
  });

  it("rejects a symlink or junction in the GC tree without traversing it", async () => {
    const root = await temporaryRoot();
    const store = new AssistantScheduleRequestStore(root, 1_000, 2_000);
    const seed = Buffer.from("tree seed", "utf8");
    await store.put(seed);
    const outside = path.join(root, "outside");
    await mkdir(outside);
    const canary = path.join(outside, "canary.txt");
    await writeFile(canary, "outside", "utf8");
    await symlink(
      outside,
      path.join(root, "blobs", "sha256", "ff"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(store.sweep(Date.now() + 10_000, () => []))
      .rejects.toThrow(/unsafe|link/iu);
    await expect(readFile(canary, "utf8")).resolves.toBe("outside");
    seed.fill(0);
  });

  it("isolates DB namespaces, rejects another owner, and serializes live instances", async () => {
    const root = await temporaryRoot();
    const databaseA = new AgentHostDatabase(path.join(root, "a.sqlite"));
    const databaseB = new AgentHostDatabase(path.join(root, "b.sqlite"));
    try {
      const ownerA = databaseA.assistantScheduleRequestNamespaceId();
      const ownerB = databaseB.assistantScheduleRequestNamespaceId();
      expect(ownerA).not.toBe(ownerB);
      const base = path.join(root, "assistant-schedules");
      const rootA = path.join(base, "databases", ownerA);
      const rootB = path.join(base, "databases", ownerB);
      const storeA = new AssistantScheduleRequestStore(
        rootA,
        1_000,
        2_000,
        { ownerId: ownerA, legacyRoot: base },
      );
      const storeB = new AssistantScheduleRequestStore(
        rootB,
        1_000,
        2_000,
        { ownerId: ownerB, legacyRoot: base },
      );
      const bytes = Buffer.from("database A request", "utf8");
      const staged = await storeA.stage(bytes, Date.now());
      const targetA = path.join(rootA, ...staged.request.blobRef.split("/"));
      await utimes(targetA, new Date(0), new Date(0));
      await storeB.sweep(Date.now() + 10_000, () => []);
      await expect(readFile(targetA)).resolves.toEqual(bytes);

      const intruder = new AssistantScheduleRequestStore(
        rootA,
        1_000,
        2_000,
        { ownerId: ownerB, legacyRoot: base },
      );
      await expect(intruder.put(Buffer.from("must fail", "utf8")))
        .rejects.toThrow(/another database/iu);
      bytes.fill(0);
    } finally {
      databaseA.close();
      databaseB.close();
    }
  });

  it("copies only DB-referenced legacy blobs into the owned namespace", async () => {
    const base = await temporaryRoot();
    const bytes = Buffer.from("legacy referenced request", "utf8");
    const legacy = new AssistantScheduleRequestStore(base);
    const receipt = await legacy.put(bytes);
    const ownerId = "d".repeat(64);
    const namespaceRoot = path.join(base, "databases", ownerId);
    const namespaced = new AssistantScheduleRequestStore(
      namespaceRoot,
      1_000,
      2_000,
      { ownerId, legacyRoot: base },
    );
    await namespaced.sweep(Date.now(), () => [receipt.blobRef]);
    const restored = await namespaced.get(
      receipt.blobRef,
      receipt.sha256,
      receipt.byteCount,
    );
    expect(restored.equals(bytes)).toBe(true);
    restored.fill(0);
    await expect(readFile(path.join(base, ...receipt.blobRef.split("/"))))
      .resolves.toEqual(bytes);
    const owner = JSON.parse(await readFile(
      path.join(namespaceRoot, "owner.json"),
      "utf8",
    )) as { ownerId: string };
    expect(owner.ownerId).toBe(ownerId);
    bytes.fill(0);
  });

  it("copies only referenced blobs from the exact prior path namespace", async () => {
    const base = await temporaryRoot();
    const oldOwnerId = "a".repeat(64);
    const newOwnerId = "b".repeat(64);
    const oldRoot = path.join(base, "databases", oldOwnerId);
    const newRoot = path.join(base, "databases", newOwnerId);
    const oldStore = new AssistantScheduleRequestStore(
      oldRoot,
      1_000,
      2_000,
      { ownerId: oldOwnerId, legacyRoot: base },
    );
    const referenced = Buffer.from("moved DB request", "utf8");
    const unrelated = Buffer.from("must remain only in old namespace", "utf8");
    const receipt = await oldStore.put(referenced);
    const unrelatedReceipt = await oldStore.put(unrelated);
    const next = new AssistantScheduleRequestStore(
      newRoot,
      1_000,
      2_000,
      {
        ownerId: newOwnerId,
        legacyRoot: base,
        migrationRoots: [{ root: oldRoot, ownerId: oldOwnerId }],
      },
    );

    await next.sweep(Date.now(), () => [receipt.blobRef]);
    const restored = await next.get(
      receipt.blobRef,
      receipt.sha256,
      receipt.byteCount,
    );
    expect(restored.equals(referenced)).toBe(true);
    restored.fill(0);
    await expect(access(path.join(
      newRoot,
      ...unrelatedReceipt.blobRef.split("/"),
    ))).rejects.toThrow();
    await expect(readFile(path.join(
      oldRoot,
      ...unrelatedReceipt.blobRef.split("/"),
    ))).resolves.toEqual(unrelated);
    referenced.fill(0);
    unrelated.fill(0);
  });

  it("rejects a prior namespace whose owner marker changed", async () => {
    const base = await temporaryRoot();
    const oldOwnerId = "c".repeat(64);
    const newOwnerId = "d".repeat(64);
    const oldRoot = path.join(base, "databases", oldOwnerId);
    const oldStore = new AssistantScheduleRequestStore(
      oldRoot,
      1_000,
      2_000,
      { ownerId: oldOwnerId, legacyRoot: base },
    );
    const bytes = Buffer.from("owner-bound migration", "utf8");
    const receipt = await oldStore.put(bytes);
    await writeFile(path.join(oldRoot, "owner.json"), JSON.stringify({
      schemaVersion: 1,
      ownerId: "e".repeat(64),
    }), "utf8");
    const next = new AssistantScheduleRequestStore(
      path.join(base, "databases", newOwnerId),
      1_000,
      2_000,
      {
        ownerId: newOwnerId,
        legacyRoot: base,
        migrationRoots: [{ root: oldRoot, ownerId: oldOwnerId }],
      },
    );

    await expect(next.sweep(Date.now(), () => [receipt.blobRef]))
      .rejects.toThrow(/another database/iu);
    bytes.fill(0);
  });

  it("recovers a dead cross-process operation lock without weakening owner binding", async () => {
    const root = await temporaryRoot();
    const store = new AssistantScheduleRequestStore(root);
    const seed = Buffer.from("lock seed", "utf8");
    await store.put(seed);
    const owner = JSON.parse(await readFile(
      path.join(root, "owner.json"),
      "utf8",
    )) as { ownerId: string };
    await writeFile(path.join(root, "operation.lock"), JSON.stringify({
      schemaVersion: 1,
      ownerId: owner.ownerId,
      lockId: "11111111-1111-4111-8111-111111111111",
      processId: 999_999,
    }), "utf8");
    const next = Buffer.from("after dead lock", "utf8");
    await expect(store.put(next)).resolves.toMatchObject({
      byteCount: next.byteLength,
    });
    await expect(access(path.join(root, "operation.lock"))).rejects.toThrow();
    seed.fill(0);
    next.fill(0);
  });

  it("discovers both live Schedule and queued execution request references", async () => {
    const root = await temporaryRoot();
    const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const aggregateRequest = {
      blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
      sha256: "a".repeat(64),
      byteCount: 10,
    };
    const jobRequest = {
      blobRef: `blobs/sha256/bb/${"b".repeat(64)}`,
      sha256: "b".repeat(64),
      byteCount: 20,
    };
    journal.create({
      idempotencyKey: "schedule:create:gc-reference",
      scheduleId: "schedule:gc-reference",
      displayName: "GC reference",
      projectId: PROJECT_ID,
      request: aggregateRequest,
      scopeCommitment: PROJECT_SCOPE_COMMITMENT,
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      timestamp: "2026-08-05T00:00:00.000Z",
    });
    database.enqueueJob({
      jobId: "schedule-execution:gc-reference",
      jobType: "assistant.schedule.execute",
      payload: { request: jobRequest },
    });
    expect([...database.assistantScheduleRequestBlobReferences()].sort())
      .toEqual([aggregateRequest.blobRef, jobRequest.blobRef].sort());
    const nowMs = Date.now() + 1;
    const scheduler = database.acquireLease(
      "scheduler",
      "host-gc-reference",
      30_000,
      nowMs,
    );
    const claimed = database.claimJobsByType({
      jobType: "assistant.schedule.execute",
      schedulerLeaseName: "scheduler",
      ownerId: "host-gc-reference",
      epoch: scheduler.epoch!,
      nowMs,
      jobLeaseMs: 30_000,
    });
    expect(claimed).toHaveLength(1);
    expect(database.completeJob({
      jobId: "schedule-execution:gc-reference",
      schedulerLeaseName: "scheduler",
      ownerId: "host-gc-reference",
      epoch: scheduler.epoch!,
      nowMs: nowMs + 1,
    })).toBe(true);
    expect([...database.assistantScheduleRequestBlobReferences()])
      .toEqual([aggregateRequest.blobRef]);
    database.enqueueJob({
      jobId: "schedule-execution:gc-reference-corrupt",
      jobType: "assistant.schedule.execute",
      payload: {
        request: {
          ...jobRequest,
          blobRef: `blobs/sha256/cc/${"c".repeat(64)}`,
        },
      },
    });
    expect(() => database.assistantScheduleRequestBlobReferences())
      .toThrow(/reference is invalid/iu);
    database.close();
  });
});

async function temporaryRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-request-"));
  directories.push(root);
  return root;
}
