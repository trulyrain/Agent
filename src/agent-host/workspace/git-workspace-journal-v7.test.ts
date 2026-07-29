import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { coordinateHostDatabaseV7Upgrade } from "../schema-upgrade/host-database-v7-upgrade";
import { sha256 } from "../canonical";
import { GitWorkspaceJournalV7 } from "./git-workspace-journal-v7";
import { GIT_WORKSPACE_PROTOCOL_VERSION } from "./git-protocol";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const roots: string[] = [];
const NOW = "2026-07-25T01:00:00.000Z";
const SHA = "a".repeat(40);

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

describe("GitWorkspaceJournalV7", () => {
  it("replays repository, attempt and artifact mutations exactly", async () => {
    const { database, journal } = await fixture();
    try {
      const repositoryInput = {
        params: {
          protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
          repositoryId: "repo-one",
          repositoryRevision: 1,
          projectId: "project-one",
          workspaceBindingId: "binding-one",
          workspaceBindingRevision: 1,
          idempotencyKey: "register-repo-one",
        },
        revision: 1,
        objectFormat: "sha1" as const,
        defaultBranch: "main",
        canonicalRepositoryHash: sha256("repository"),
        canonicalRepositoryByteCount: 10,
        timestamp: NOW,
      };
      expect(journal.registerRepository(repositoryInput).replayed).toBe(false);
      for (let index = 0; index < 10; index += 1) {
        expect(journal.registerRepository(repositoryInput).replayed).toBe(true);
      }

      const createInput = {
        params: {
          protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
          attemptId: "attempt-one",
          runId: "run-one",
          taskId: "task-one",
          projectId: "project-one",
          repositoryId: "repo-one",
          repositoryRevision: 1,
          baseSha: SHA,
          baseDriftPolicy: "stop" as const,
          idempotencyKey: "create-attempt-one",
        },
        branchName: "ari/run-one/task-one/attempt-one",
        ownerHostId: "host-one",
        ownerHostCreationTime: NOW,
        schedulerLeaseName: "scheduler-main",
        schedulerEpoch: 1,
        timestamp: NOW,
      };
      expect(journal.createAttempt(createInput).replayed).toBe(false);
      for (let index = 0; index < 10; index += 1) {
        expect(journal.createAttempt(createInput).replayed).toBe(true);
      }

      const artifact = {
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        artifactId: "artifact-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        attemptId: "attempt-one",
        kind: "test-report" as const,
        relativePath: "reports/test.json",
        contentSha256: sha256("test report"),
        byteCount: 11,
        mediaType: "application/json",
        createdAt: NOW,
      };
      expect(
        journal.recordArtifact({
          artifact,
          idempotencyKey: "record-artifact-one",
        }).replayed,
      ).toBe(false);
      expect(
        journal.recordArtifact({
          artifact,
          idempotencyKey: "record-artifact-one",
        }).replayed,
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("rejects idempotency drift and cross-attempt artifact provenance", async () => {
    const { database, journal } = await fixture();
    try {
      const input = repository();
      journal.registerRepository(input);
      expect(() =>
        journal.registerRepository({
          ...input,
          defaultBranch: "develop",
        }),
      ).toThrow(/idempotency/i);

      journal.createAttempt(attempt());
      expect(() =>
        journal.recordArtifact({
          idempotencyKey: "artifact-wrong-provenance",
          artifact: {
            protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
            artifactId: "artifact-wrong",
            projectId: "project-other",
            runId: "run-one",
            taskId: "task-one",
            attemptId: "attempt-one",
            kind: "diff",
            relativePath: "diff.patch",
            contentSha256: sha256("diff"),
            byteCount: 4,
            mediaType: "text/x-diff",
            createdAt: NOW,
          },
        }),
      ).toThrow(/provenance/i);
    } finally {
      database.close();
    }
  });

  it("enforces monotonic attempt state and exact replay after restart", async () => {
    const fixtureValue = await fixture();
    const { databasePath, database, journal } = fixtureValue;
    journal.registerRepository(repository());
    journal.createAttempt(attempt());
    const ready = journal.transitionAttempt({
      attemptId: "attempt-one",
      expectedStateVersion: 1,
      nextState: "ready",
      headSha: SHA,
      dirty: false,
      idempotencyKey: "attempt-ready-one",
      timestamp: NOW,
    });
    expect(ready.value.state).toBe("ready");
    database.close();

    const reopened = new RawDatabase(databasePath);
    const restarted = new GitWorkspaceJournalV7(reopened);
    try {
      expect(
        restarted.transitionAttempt({
          attemptId: "attempt-one",
          expectedStateVersion: 1,
          nextState: "ready",
          headSha: SHA,
          dirty: false,
          idempotencyKey: "attempt-ready-one",
          timestamp: NOW,
        }).replayed,
      ).toBe(true);
      expect(() =>
        restarted.transitionAttempt({
          attemptId: "attempt-one",
          expectedStateVersion: 2,
          nextState: "provisioning",
          headSha: SHA,
          dirty: false,
          idempotencyKey: "attempt-regression-one",
          timestamp: NOW,
        }),
      ).toThrow();
    } finally {
      reopened.close();
    }
  });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-git-journal-"));
  roots.push(root);
  const databasePath = path.join(root, "host.sqlite");
  const v6 = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 6,
  });
  v6.close();
  await coordinateHostDatabaseV7Upgrade({ databasePath });
  const database = new RawDatabase(databasePath);
  database.pragma("foreign_keys = ON");
  return {
    databasePath,
    database,
    journal: new GitWorkspaceJournalV7(database),
  };
}

function repository() {
  return {
    params: {
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      repositoryId: "repo-one",
      repositoryRevision: 1,
      projectId: "project-one",
      workspaceBindingId: "binding-one",
      workspaceBindingRevision: 1,
      idempotencyKey: "register-repo-one",
    },
    revision: 1,
    objectFormat: "sha1" as const,
    defaultBranch: "main",
    canonicalRepositoryHash: sha256("repository"),
    canonicalRepositoryByteCount: 10,
    timestamp: NOW,
  };
}

function attempt() {
  return {
    params: {
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: "attempt-one",
      runId: "run-one",
      taskId: "task-one",
      projectId: "project-one",
      repositoryId: "repo-one",
      repositoryRevision: 1,
      baseSha: SHA,
      baseDriftPolicy: "stop" as const,
      idempotencyKey: "create-attempt-one",
    },
    branchName: "ari/run-one/task-one/attempt-one",
    ownerHostId: "host-one",
    ownerHostCreationTime: NOW,
    schedulerLeaseName: "scheduler-main",
    schedulerEpoch: 1,
    timestamp: NOW,
  };
}
