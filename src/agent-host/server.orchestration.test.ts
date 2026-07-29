import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { AgentHostDatabase } from "./database";
import { ORCHESTRATION_PROTOCOL_VERSION } from "./orchestration/orchestration-protocol-v1";
import { AgentHostServer } from "./server";

const roots: string[] = [];
const NOW = "2026-07-25T09:00:00.000Z";

afterEach(async () => {
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Agent Host orchestration RPC", () => {
  it("replays exact commands, isolates thread history, and preserves revision lineage", async () => {
    const fixture = await hostFixture();
    try {
      const created = await fixture.client.orchestrationCommand(
        createRun("run-one", "thread-one"),
        "orchestrate-create-run-one",
      );
      const replay = await fixture.client.orchestrationCommand(
        createRun("run-one", "thread-one"),
        "orchestrate-create-run-one",
      );
      expect(replay).toEqual(created);
      await expect(
        fixture.client.orchestrationCommand(
          createRun("run-other", "thread-one"),
          "orchestrate-create-run-one",
        ),
      ).rejects.toMatchObject({ code: "conflict" });

      await fixture.client.orchestrationCommand(
        createRun("run-two", "thread-two"),
        "orchestrate-create-run-two",
      );
      await fixture.client.orchestrationCommand(
        {
          ...createRun("run-revision", "thread-one"),
          parentRunId: "run-one",
          revisionNumber: 2,
        },
        "orchestrate-create-revision",
      );
      const history = (await fixture.client.orchestrationThreadHistory(
        "thread-one",
      )) as Array<{ run: Record<string, unknown> }>;
      expect(history).toHaveLength(2);
      expect(history.map((item) => item.run.run_id)).toEqual([
        "run-one",
        "run-revision",
      ]);
      expect(history[1]?.run).toMatchObject({
        parent_run_id: "run-one",
        revision_number: 2,
      });
      expect(JSON.stringify(history)).not.toContain("run-two");
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("interrupts an active attempt on Host restart and never auto-dispatches it", async () => {
    const fixture = await hostFixture();
    let initialDatabaseClosed = false;
    try {
      await fixture.client.orchestrationCommand(
        createRun("run-one", "thread-one"),
        "orchestrate-create-run-one",
      );
      await fixture.client.orchestrationCommand(
        {
          kind: "plan.propose",
          plan: {
            protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            runId: "run-one",
            revision: 1,
            proposedByAgentId: "main-agent",
            summary: "One task",
            tasks: [
              {
                taskId: "research",
                title: "Research",
                role: "researcher",
                dependsOn: [],
                requiredCapabilities: ["web-search"],
                privacyClass: "internal",
                completionAuthority: "specialist",
                maxAttempts: 2,
              },
            ],
          },
          timestamp: NOW,
        },
        "orchestrate-propose-plan",
      );
      await fixture.client.orchestrationCommand(
        {
          kind: "plan.approve",
          runId: "run-one",
          planRevision: 1,
          timestamp: NOW,
        },
        "orchestrate-approve-plan",
      );
      await fixture.client.orchestrationCommand(
        reserveAttempt(),
        "orchestrate-reserve-attempt",
      );
      await fixture.client.orchestrationCommand(
        {
          kind: "attempt.dispatched",
          attemptId: "attempt-one",
          dispatchId: "dispatch-one",
          schedulerEpoch: 1,
          timestamp: NOW,
        },
        "orchestrate-mark-dispatched",
      );
      await fixture.client.orchestrationCommand(
        {
          kind: "attempt.running",
          attemptId: "attempt-one",
          dispatchId: "dispatch-one",
          schedulerEpoch: 1,
          timestamp: NOW,
        },
        "orchestrate-mark-running",
      );
      await fixture.server.close();
      fixture.database.close();
      initialDatabaseClosed = true;

      const restartedDatabase = new AgentHostDatabase(
        fixture.databasePath,
      );
      const restarted = new AgentHostServer({
        database: restartedDatabase,
        token: fixture.token,
        hostId: "host-orchestration-two",
        port: 0,
      });
      await restarted.start();
      try {
        const client = new AgentHostClient({
          baseUrl: restarted.url,
          token: fixture.token,
        });
        const snapshot = (await client.orchestrationSnapshot(
          "run-one",
        )) as {
          run: { state: string };
          tasks: Array<{ state: string }>;
          attempts: Array<{ state: string }>;
        };
        expect(snapshot.run.state).toBe("interrupted");
        expect(snapshot.tasks[0]?.state).toBe("interrupted");
        expect(snapshot.attempts[0]?.state).toBe("interrupted");
      } finally {
        await restarted.close();
        restartedDatabase.close();
      }
    } finally {
      if (!initialDatabaseClosed) fixture.database.close();
    }
  });
});

async function hostFixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ari-host-orchestration-"),
  );
  roots.push(root);
  const databasePath = path.join(root, "host.sqlite");
  const database = new AgentHostDatabase(databasePath);
  const token = "t".repeat(48);
  const server = new AgentHostServer({
    database,
    token,
    hostId: "host-orchestration-one",
    port: 0,
  });
  await server.start();
  return {
    database,
    databasePath,
    token,
    server,
    client: new AgentHostClient({ baseUrl: server.url, token }),
  };
}

function createRun(runId: string, threadId: string) {
  return {
    kind: "run.create" as const,
    runId,
    projectId: "project-one",
    threadId,
    requestHash: "a".repeat(64),
    policySnapshotHash: "b".repeat(64),
    budgetLimitMicrousd: 1_000,
    timestamp: NOW,
  };
}

function reserveAttempt() {
  return {
    kind: "attempt.reserve" as const,
    attemptId: "attempt-one",
    dispatchId: "dispatch-one",
    runId: "run-one",
    planRevision: 1,
    taskId: "research",
    expectedTaskVersion: 2,
    agentDefinitionId: "research-agent",
    agentDefinitionRevision: 1,
    reasoningEffort: "high" as const,
    routeRequest: {
      requiredCapabilities: ["web-search"],
      privacyClass: "internal" as const,
      localOnly: true,
      reasoningEffort: "high" as const,
      policy: "balanced" as const,
      budgetRemainingMicrousd: 10,
    },
    routeCandidates: [
      {
        profileId: "local-profile",
        providerConnectionId: "local-provider",
        providerConnectionRevision: 1,
        modelProfileId: "local-model",
        modelProfileRevision: 1,
        model: "test-model",
        capabilities: ["web-search"],
        maximumPrivacyClass: "restricted" as const,
        local: true,
        enabled: true,
        health: "ready" as const,
        circuit: "closed" as const,
        quotaAvailable: true,
        concurrencyAvailable: true,
        estimatedCostMicrousd: 10,
        expectedLatencyMs: 10,
        reliabilityPermille: 990,
        reasoningEfforts: ["high" as const],
      },
    ],
    ownerHostId: "host-orchestration-one",
    schedulerEpoch: 1,
    leaseExpiresAtMs: Date.parse(NOW) + 60_000,
    timestamp: NOW,
  };
}
