import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentPackageCatalogJournal } from "./package-catalog-journal";
import type { AgentPackagePublishParams } from "./package-catalog-protocol";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-08C Agent Host package catalog", () => {
  it("publishes candidates idempotently and blocks promotion before evaluation", () => {
    const journal = fixture();
    const input = publishInput("1.0.0", "a".repeat(64), 0);
    const created = journal.publish(input);
    const replayed = journal.publish(input);
    expect(created.replayed).toBe(false);
    expect(replayed.replayed).toBe(true);
    expect(created.catalog.versions[0].status).toBe("candidate");
    expect(created.catalog.defaultDigestSha256).toBeUndefined();
    expect(() => journal.setDefault({
      idempotencyKey: "package:promote:blocked:0001",
      packageId: input.package.packageId,
      digestSha256: input.package.digestSha256,
      expectedCatalogVersion: 1,
      action: "promote",
      approvalId: randomUUID(),
    })).toThrow("evaluation-passed");
  });

  it("promotes a passed version, advances only new defaults and rolls back", () => {
    const journal = fixture();
    const first = publishInput("1.0.0", "a".repeat(64), 0);
    journal.publish(first);
    journal.recordEvaluation(evaluation(first, 1, "passed", "b".repeat(64)));
    const promoted = journal.setDefault({
      idempotencyKey: "package:promote:first:0001",
      packageId: first.package.packageId,
      digestSha256: first.package.digestSha256,
      expectedCatalogVersion: 2,
      action: "promote",
      approvalId: randomUUID(),
    });
    expect(promoted.catalog.defaultDigestSha256).toBe(first.package.digestSha256);

    const frozenFirstBinding = {
      agentDefinitionId: promoted.catalog.versions[0].agentDefinitionId,
      agentDefinitionRevision: promoted.catalog.versions[0].agentDefinitionRevision,
      digestSha256: promoted.catalog.versions[0].digestSha256,
      instructionsSha256: promoted.catalog.versions[0].instructionsSha256,
      instructionsBlobRef: promoted.catalog.versions[0].instructionsBlobRef,
    };
    const second = publishInput("2.0.0", "c".repeat(64), 3);
    journal.publish(second);
    journal.recordEvaluation(evaluation(second, 4, "passed", "d".repeat(64)));
    const secondDefault = journal.setDefault({
      idempotencyKey: "package:promote:second:0001",
      packageId: second.package.packageId,
      digestSha256: second.package.digestSha256,
      expectedCatalogVersion: 5,
      action: "promote",
      approvalId: randomUUID(),
    });
    expect(secondDefault.catalog.defaultDigestSha256).toBe(second.package.digestSha256);
    expect(secondDefault.catalog.versions[0]).toMatchObject(frozenFirstBinding);

    const rolledBack = journal.setDefault({
      idempotencyKey: "package:rollback:first:0001",
      packageId: first.package.packageId,
      digestSha256: first.package.digestSha256,
      expectedCatalogVersion: 6,
      action: "rollback",
      approvalId: randomUUID(),
    });
    expect(rolledBack.catalog.defaultDigestSha256).toBe(first.package.digestSha256);
    expect(rolledBack.catalog.versions.find((item) => item.digestSha256 === second.package.digestSha256)?.status).toBe("retired");
  });

  it("keeps failed evaluations terminal and fail-closed", () => {
    const journal = fixture();
    const input = publishInput("1.0.0", "e".repeat(64), 0);
    journal.publish(input);
    const failed = evaluation(input, 1, "failed", "f".repeat(64));
    expect(journal.recordEvaluation(failed).catalog.versions[0].evaluation.status).toBe("failed");
    expect(journal.recordEvaluation(failed).replayed).toBe(true);
    expect(() => journal.recordEvaluation({
      ...failed,
      idempotencyKey: "package:evaluate:changed:0001",
      evaluation: { ...failed.evaluation, status: "passed" },
    })).toThrow("already terminal");
  });
});

function fixture(): AgentPackageCatalogJournal {
  const directory = path.join(os.tmpdir(), `ari-package-catalog-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  return new AgentPackageCatalogJournal(database);
}

function publishInput(version: string, digestSha256: string, expectedCatalogVersion: number): AgentPackagePublishParams {
  return {
    idempotencyKey: `package:publish:${version.replaceAll(".", "-")}:0001`,
    expectedCatalogVersion,
    package: {
      schemaVersion: 1,
      packageId: "ari.research",
      version,
      digestSha256,
      publisherId: "publisher:local",
      sourceKind: "local-folder",
      agentDefinitionId: `agent:user:research:v${expectedCatalogVersion + 1}`,
      agentDefinitionRevision: expectedCatalogVersion + 1,
      instructionsSha256: digestSha256,
      instructionsBlobRef: `blobs/sha256/${digestSha256.slice(0, 2)}/${digestSha256}`,
      declaredRisk: "R1",
      workspaceAccess: "read",
      requestedTools: ["web-search"],
      requestedRuntimeCapabilities: ["chat", "tools", "workspace-read"],
      approvalId: randomUUID(),
      publishedAt: new Date().toISOString(),
    },
  };
}

function evaluation(
  input: AgentPackagePublishParams,
  expectedCatalogVersion: number,
  status: "passed" | "failed",
  resultDigestSha256: string,
) {
  return {
    idempotencyKey: `package:evaluate:${input.package.version.replaceAll(".", "-")}:0001`,
    packageId: input.package.packageId,
    digestSha256: input.package.digestSha256,
    expectedCatalogVersion,
    evaluation: {
      status,
      evaluationId: `evaluation:${input.package.version.replaceAll(".", "-")}`,
      resultDigestSha256,
      evaluatedAt: new Date().toISOString(),
    },
  } as const;
}
