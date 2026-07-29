import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  AriRuntime,
  isWorkApprovalSourceStatus,
  isWorkRevisionSourceStatus,
} from "./runtime";
import { ProviderGateway } from "./providers";
import { AriJsonStore } from "./store";

describe("Work revision source status", () => {
  it.each([
    "awaiting_approval",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ] as const)("allows %s runs to create a linked revision", (status) => {
    expect(isWorkRevisionSourceStatus(status)).toBe(true);
  });

  it.each([
    "planning",
    "queued",
    "running",
    "verifying",
    "synthesizing",
  ] as const)("rejects nonterminal %s runs", (status) => {
    expect(isWorkRevisionSourceStatus(status)).toBe(false);
  });
});

describe("Work approval source status", () => {
  it("allows only the current approval-waiting revision", () => {
    expect(isWorkApprovalSourceStatus("awaiting_approval")).toBe(true);
  });

  it.each([
    "planning",
    "queued",
    "running",
    "verifying",
    "synthesizing",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ] as const)("rejects %s runs", (status) => {
    expect(isWorkApprovalSourceStatus(status)).toBe(false);
  });

  it("does not dispatch a superseded cancelled revision", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "ari-runtime-work-approval-"),
    );
    try {
      const store = new AriJsonStore({ dataDir: directory });
      await store.initialize();
      const [project] = await store.listProjects();
      const thread = await store.createThread({
        projectId: project.id,
        mode: "work",
      });
      const run = await store.createRun({
        projectId: project.id,
        threadId: thread.id,
        objective: "Never execute the superseded revision",
        status: "cancelled",
        metadata: {
          supersededByRunId: "00000000-0000-4000-8000-000000000001",
        },
      });
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([]),
      });
      const approve = vi.spyOn(runtime.orchestrator, "approveWork");

      await expect(runtime.startApprovedRun(run.id)).rejects.toThrow(
        "superseded",
      );
      expect(approve).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
