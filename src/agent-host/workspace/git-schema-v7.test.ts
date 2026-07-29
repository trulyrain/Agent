import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  GIT_WORKSPACE_SCHEMA_V7_CHECKSUM,
  GIT_WORKSPACE_SCHEMA_V7_REQUIRED_OBJECTS,
  GIT_WORKSPACE_SCHEMA_V7_SQL,
} from "./git-schema-v7";

const temporaryDirectories: string[] = [];
const NOW = "2027-04-01T10:00:00.000Z";

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("detached Agent Host schema v7 Git workspace candidate", () => {
  it("applies atomically to an exact v6 image", async () => {
    const database = await fixture();
    try {
      applyV7(database);
      const objects = (
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE name LIKE 'git_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      for (const required of GIT_WORKSPACE_SCHEMA_V7_REQUIRED_OBJECTS) {
        expect(objects).toContain(required);
      }
      expect(
        database
          .prepare(
            "SELECT checksum FROM schema_migrations WHERE version = 7",
          )
          .get(),
      ).toEqual({ checksum: GIT_WORKSPACE_SCHEMA_V7_CHECKSUM });
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("enforces immutable repository and worktree provenance with monotonic state", async () => {
    const database = await fixture();
    try {
      applyV7(database);
      insertRepository(database);
      insertAttempt(database);
      expect(() =>
        database
          .prepare(
            "UPDATE git_worktree_attempts SET base_sha = ? WHERE attempt_id = 'attempt-one'",
          )
          .run("c".repeat(40)),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            "UPDATE git_worktree_attempts SET state = 'removed' WHERE attempt_id = 'attempt-one'",
          )
          .run(),
      ).toThrow();
      database
        .prepare(
          `UPDATE git_worktree_attempts
           SET state = 'ready', state_version = state_version + 1,
               updated_at = ?
           WHERE attempt_id = 'attempt-one'`,
        )
        .run("2027-04-01T10:00:01.000Z");
      expect(() =>
        database
          .prepare(
            "UPDATE git_repositories SET project_id = 'project-other' WHERE repository_id = 'repository-one'",
          )
          .run(),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            "DELETE FROM git_worktree_attempts WHERE attempt_id = 'attempt-one'",
          )
          .run(),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it("binds artifacts to the exact project/run/task/attempt tuple", async () => {
    const database = await fixture();
    try {
      applyV7(database);
      insertRepository(database);
      insertAttempt(database);
      database
        .prepare(
          `INSERT INTO git_artifacts(
             artifact_id, project_id, run_id, task_id, attempt_id,
             artifact_kind, relative_path, content_sha256,
             byte_count, media_type, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "artifact-one",
          "project-one",
          "run-one",
          "task-one",
          "attempt-one",
          "diff",
          "artifacts/change.diff",
          "d".repeat(64),
          128,
          "text/x-diff",
          NOW,
        );
      expect(() =>
        database
          .prepare(
            `INSERT INTO git_artifacts(
               artifact_id, project_id, run_id, task_id, attempt_id,
               artifact_kind, relative_path, content_sha256,
               byte_count, media_type, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "artifact-cross-run",
            "project-one",
            "run-other",
            "task-one",
            "attempt-one",
            "diff",
            "artifacts/cross.diff",
            "e".repeat(64),
            64,
            "text/x-diff",
            NOW,
          ),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            "UPDATE git_artifacts SET byte_count = 1 WHERE artifact_id = 'artifact-one'",
          )
          .run(),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

async function fixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-git-schema-v7-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 6,
  });
  host.close();
  const database = new RawDatabase(databasePath);
  database.pragma("foreign_keys = ON");
  return database;
}

function applyV7(database: RawDatabase.Database) {
  database.transaction(() => {
    database.exec(GIT_WORKSPACE_SCHEMA_V7_SQL);
    database
      .prepare(
        "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (7, ?, ?)",
      )
      .run(GIT_WORKSPACE_SCHEMA_V7_CHECKSUM, NOW);
  }).immediate();
}

function insertRepository(database: RawDatabase.Database) {
  database
    .prepare(
      `INSERT INTO git_repositories(
         repository_id, revision, project_id, workspace_binding_id,
         workspace_binding_revision, object_format, default_branch,
         canonical_repository_hash, canonical_repository_byte_count,
         state, register_idempotency_key_hash, register_request_hash,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "repository-one",
      1,
      "project-one",
      "workspace-one",
      1,
      "sha1",
      "main",
      "a".repeat(64),
      64,
      "ready",
      "b".repeat(64),
      "c".repeat(64),
      NOW,
      NOW,
    );
}

function insertAttempt(database: RawDatabase.Database) {
  database
    .prepare(
      `INSERT INTO git_worktree_attempts(
         attempt_id, run_id, task_id, project_id,
         repository_id, repository_revision, base_sha, head_sha,
         branch_name, relative_storage_ref, base_drift_policy,
         owner_host_id, owner_host_creation_time,
         scheduler_lease_name, scheduler_epoch, state, dirty,
         create_idempotency_key_hash, create_request_hash,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "attempt-one",
      "run-one",
      "task-one",
      "project-one",
      "repository-one",
      1,
      "1".repeat(40),
      "1".repeat(40),
      "ari/run-one/task-one/attempt-one",
      "attempts/attempt-one",
      "stop",
      "host-one",
      NOW,
      "scheduler",
      1,
      "provisioning",
      0,
      "2".repeat(64),
      "3".repeat(64),
      NOW,
      NOW,
    );
}
