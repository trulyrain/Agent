import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentHostServer } from "../server";
import { AssistantScheduleJournal } from "../schedules/assistant-schedule-journal";
import { assistantSchedulePolicySnapshotHash } from "../schedules/assistant-schedule-policy";
import {
  coordinateDatabaseLineageAdoption,
  coordinateDatabaseLineageQuarantine,
  preflightDatabaseLineageAdoption,
  preflightDatabaseLineageQuarantine,
} from "./database-lineage-adoption";
import { runDatabaseLineageAdoptionCli } from
  "./database-lineage-adoption-cli";

const roots: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = "unit-test-lineage-quarantine-token-0000000000000000";

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("AC-10G-11 offline database lineage adoption", () => {
  it("adopts an explicitly confirmed empty candidate and preserves an audit aggregate", async () => {
    const fixture = await databases();
    const preflight = preflightDatabaseLineageAdoption(fixture);
    expect(preflight).toMatchObject({
      eligible: true,
      reason: "eligible",
      candidate: { scheduleCount: 0 },
    });
    expect(preflight.confirmationToken).toMatch(/^[a-f0-9]{64}$/u);

    const receipt = coordinateDatabaseLineageAdoption({
      ...fixture,
      confirmationToken: requiredToken(preflight.confirmationToken),
    });
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      operationId: preflight.confirmationToken,
      adoptedNamespaceId: preflight.canonical.namespaceId,
      previousNamespaceId: preflight.candidate.namespaceId,
    });
    expect(coordinateDatabaseLineageAdoption({
      ...fixture,
      confirmationToken: requiredToken(preflight.confirmationToken),
    })).toEqual(receipt);

    const canonical = new AgentHostDatabase(fixture.canonicalDatabasePath);
    const candidate = new AgentHostDatabase(fixture.candidateDatabasePath);
    try {
      expect(candidate.assistantScheduleRequestNamespaceId()).toBe(
        canonical.assistantScheduleRequestNamespaceId(),
      );
      expect(candidate.aggregateState(
        "assistant-request-store-owner-adoption",
        receipt.operationId,
      )).toMatchObject({ state: "completed", version: 1 });
    } finally {
      canonical.close();
      candidate.close();
    }

    expect(preflightDatabaseLineageAdoption(fixture)).toMatchObject({
      eligible: false,
      reason: "already_shared",
    });
  });

  it("rejects a stale or incorrect confirmation without changing the candidate", async () => {
    const fixture = await databases();
    const before = preflightDatabaseLineageAdoption(fixture);
    expect(() => coordinateDatabaseLineageAdoption({
      ...fixture,
      confirmationToken: "f".repeat(64),
    })).toThrowError(expect.objectContaining({ code: "confirmation_mismatch" }));
    const after = preflightDatabaseLineageAdoption(fixture);
    expect(after.candidate.namespaceId).toBe(before.candidate.namespaceId);
    expect(after.reason).toBe("eligible");
  });

  it("refuses candidates with a persisted Schedule", async () => {
    const fixture = await databases();
    const database = new AgentHostDatabase(fixture.candidateDatabasePath);
    try {
      new AssistantScheduleJournal(database).create(scheduleInput());
    } finally {
      database.close();
    }
    expect(preflightDatabaseLineageAdoption(fixture)).toMatchObject({
      eligible: false,
      reason: "candidate_has_schedules",
      candidate: { scheduleCount: 1 },
    });
  });

  it("refuses a candidate request namespace containing bytes beyond its owner marker", async () => {
    const fixture = await databases();
    const preflight = preflightDatabaseLineageAdoption(fixture);
    const namespaceId = requiredToken(preflight.candidate.namespaceId);
    const namespaceRoot = path.join(
      fixture.candidateRequestDirectory,
      "databases",
      namespaceId,
    );
    await mkdir(namespaceRoot, { recursive: true });
    await writeFile(
      path.join(namespaceRoot, "owner.json"),
      `${JSON.stringify({ schemaVersion: 1, ownerId: namespaceId })}\n`,
      "utf8",
    );
    await writeFile(path.join(namespaceRoot, "unexpected.bin"), "canary", "utf8");

    expect(preflightDatabaseLineageAdoption(fixture)).toMatchObject({
      eligible: false,
      reason: "candidate_request_namespace_not_empty",
    });
  });

  it("requires an initialized canonical identity and distinct absolute paths", async () => {
    const root = await temporaryRoot();
    const canonicalPath = path.join(root, "canonical.db");
    const candidatePath = path.join(root, "candidate.db");
    const canonical = new AgentHostDatabase(canonicalPath);
    canonical.close();
    const candidate = new AgentHostDatabase(candidatePath);
    candidate.assistantScheduleRequestNamespaceId();
    candidate.close();
    const input = {
      canonicalDatabasePath: canonicalPath,
      candidateDatabasePath: candidatePath,
      candidateRequestDirectory: path.join(root, "assistant-schedules"),
    };
    expect(preflightDatabaseLineageAdoption(input)).toMatchObject({
      eligible: false,
      reason: "canonical_identity_missing",
    });
    expect(() => preflightDatabaseLineageAdoption({
      ...input,
      candidateDatabasePath: canonicalPath,
    })).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
  });

  it("keeps CLI output path-free and requires the exact preflight confirmation", async () => {
    const fixture = await databases();
    const environment = {
      NODE_ENV: "test" as const,
      ARI_LINEAGE_CANONICAL_DB: fixture.canonicalDatabasePath,
      ARI_LINEAGE_CANDIDATE_DB: fixture.candidateDatabasePath,
      ARI_LINEAGE_CANDIDATE_REQUEST_DIR: fixture.candidateRequestDirectory,
    };
    const preflight = runDatabaseLineageAdoptionCli(["preflight"], environment);
    expect(preflight.exitCode).toBe(0);
    expect(preflight.stdout).not.toContain(path.dirname(fixture.canonicalDatabasePath));
    const parsed = JSON.parse(preflight.stdout) as {
      preflight: { confirmationToken: string };
    };
    const denied = runDatabaseLineageAdoptionCli(["apply"], environment);
    expect(denied).toEqual(expect.objectContaining({ exitCode: 2 }));
    expect(JSON.parse(denied.stdout)).toMatchObject({
      ok: false,
      code: "confirmation_required",
    });
    const applied = runDatabaseLineageAdoptionCli(["apply"], {
      ...environment,
      ARI_LINEAGE_ADOPTION_CONFIRMATION:
        parsed.preflight.confirmationToken,
    });
    expect(applied.exitCode).toBe(0);
    expect(applied.stdout).not.toContain(path.dirname(fixture.canonicalDatabasePath));
  });

  it("quarantines a divergent candidate with Schedule data and blocks Host startup", async () => {
    const fixture = await databases();
    const writable = new AgentHostDatabase(fixture.candidateDatabasePath);
    try {
      new AssistantScheduleJournal(writable).create(scheduleInput());
    } finally {
      writable.close();
    }
    const preflight = preflightDatabaseLineageQuarantine(fixture);
    expect(preflight).toMatchObject({
      eligible: true,
      reason: "eligible",
      candidate: { scheduleCount: 1 },
    });
    const confirmationToken = requiredToken(preflight.confirmationToken);
    const receipt = coordinateDatabaseLineageQuarantine({
      ...fixture,
      confirmationToken,
    });
    expect(receipt).toMatchObject({
      operationId: confirmationToken,
      scheduleCount: 1,
      requestFileCount: 0,
    });
    expect(coordinateDatabaseLineageQuarantine({
      ...fixture,
      confirmationToken,
    })).toEqual(receipt);

    const database = new AgentHostDatabase(fixture.candidateDatabasePath);
    const server = new AgentHostServer({
      database,
      token: TOKEN,
      hostId: "quarantined-host",
      port: 0,
      assistantScheduleRequestDirectory:
        fixture.candidateRequestDirectory,
      databaseLineageLeaseDirectory: path.join(
        path.dirname(fixture.canonicalDatabasePath),
        "lineage-leases",
      ),
    });
    try {
      await expect(server.start()).rejects.toMatchObject({
        code: "database_lineage_quarantined",
        status: 503,
      });
    } finally {
      await server.close();
      database.close();
    }
  });

  it("quarantines request bytes without reading or returning their contents", async () => {
    const fixture = await databases();
    const adoption = preflightDatabaseLineageAdoption(fixture);
    const namespaceId = requiredToken(adoption.candidate.namespaceId);
    const namespaceRoot = path.join(
      fixture.candidateRequestDirectory,
      "databases",
      namespaceId,
    );
    await mkdir(namespaceRoot, { recursive: true });
    await writeFile(
      path.join(namespaceRoot, "owner.json"),
      `${JSON.stringify({ schemaVersion: 1, ownerId: namespaceId })}\n`,
      "utf8",
    );
    const canary = "private-request-canary-must-not-be-returned";
    await writeFile(path.join(namespaceRoot, "request.bin"), canary, "utf8");
    const preflight = preflightDatabaseLineageQuarantine(fixture);
    expect(preflight).toMatchObject({
      eligible: true,
      candidate: {
        scheduleCount: 0,
        requestFileCount: 1,
        requestByteCount: Buffer.byteLength(canary),
      },
    });
    expect(JSON.stringify(preflight)).not.toContain(canary);
  });

  it("prefers adoption instead of quarantine for an empty candidate", async () => {
    const fixture = await databases();
    expect(preflightDatabaseLineageQuarantine(fixture)).toMatchObject({
      eligible: false,
      reason: "adoption_preferred",
    });
  });
});

async function databases() {
  const root = await temporaryRoot();
  const canonicalDatabasePath = path.join(root, "canonical", "host.db");
  const candidateDatabasePath = path.join(root, "candidate", "host.db");
  const canonical = new AgentHostDatabase(canonicalDatabasePath);
  canonical.assistantScheduleRequestNamespaceId();
  canonical.close();
  const candidate = new AgentHostDatabase(candidateDatabasePath);
  candidate.assistantScheduleRequestNamespaceId();
  candidate.close();
  return {
    canonicalDatabasePath,
    candidateDatabasePath,
    candidateRequestDirectory: path.join(root, "candidate", "assistant-schedules"),
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-lineage-adoption-"));
  roots.push(root);
  return root;
}

function requiredToken(value: string | undefined): string {
  if (!value) throw new Error("Expected a preflight token.");
  return value;
}

function scheduleInput() {
  const compositionCore = {
    schemaVersion: 1 as const,
    snapshotId: "snapshot:lineage-adoption",
    routingPolicy: "balanced" as const,
    assignments: ["main", "verifier", "researcher"].map((role) => ({
      role,
      agentDefinitionId: "agent:main",
      agentDefinitionRevision: 1,
      packageId: "package:main",
      packageCatalogVersion: 1,
      packageDigestSha256: "c".repeat(64),
      providerConnectionId: "provider:test",
      providerConnectionRevision: 1,
      modelProfileId: "model:test",
      modelProfileRevision: 1,
      reasoningEffort: "medium" as const,
      permissionPolicyId: "policy:main",
      permissionPolicyHash: "d".repeat(64),
    })),
    capturedAt: "2026-08-09T00:00:00.000Z",
  };
  return {
    idempotencyKey: "schedule:create:lineage-adoption",
    scheduleId: "schedule:lineage-adoption",
    displayName: "Lineage adoption refusal",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    request: {
      blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
      sha256: "a".repeat(64),
      byteCount: 128,
    },
    scopeCommitment: {
      project: { version: 0, eligibilityHash: "e".repeat(64) },
      thread: {
        version: 0,
        eligibilityHash: "f".repeat(64),
        projectId: PROJECT_ID,
      },
    },
    composition: {
      ...compositionCore,
      policySnapshotHash: assistantSchedulePolicySnapshotHash(compositionCore),
    },
    trigger: { kind: "once" as const, at: "2026-08-10T00:00:00.000Z" },
    misfirePolicy: "run-once" as const,
    timestamp: "2026-08-09T00:00:00.000Z",
  };
}
