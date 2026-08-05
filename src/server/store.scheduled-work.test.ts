import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { sha256 } from "@/agent-host/canonical";
import { assistantSchedulePolicySnapshotHash } from "@/agent-host/schedules/assistant-schedule-policy";
import type { AssistantScheduleComposition } from "@/agent-host/schedules/assistant-schedule-protocol";
import {
  AriJsonStore,
  StoreConflictError,
  StoreValidationError,
  type BeginScheduledWorkProjectionInput,
  type FinalizeScheduledWorkProjectionInput,
} from "./store";

const tempDirs: string[] = [];
const REQUEST = "scheduled-request-plaintext-7c3d9f";

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(path.resolve(os.tmpdir()))) {
      throw new Error(`Refusing to clean non-temp test directory: ${resolved}`);
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-scheduled-store-"));
  tempDirs.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    defaultProjectName: "Scheduled test workspace",
    registryEnvironment: {},
  });
  await store.initialize();
  const [project] = await store.listProjects();
  const thread = await store.createThread({
    projectId: project.id,
    mode: "work",
    title: "Scheduled Work",
  });
  return { directory, store, project, thread };
}

async function completeScheduledTasks(store: AriJsonStore, runId: string) {
  for (const task of await store.listRunTasks(runId)) {
    await store.updateRunTask(task.id, {
      status: "completed",
      result: `Completed ${task.role} output.`,
      completedAt: "2026-08-05T00:00:04.000Z",
    });
  }
}

function binding(
  role: "main" | "verifier" | "researcher" | "analyst",
  suffix: string,
): AssistantScheduleComposition["assignments"][number] {
  return {
    role,
    agentDefinitionId: `agent:${suffix}`,
    agentDefinitionRevision: 3,
    packageId: `package:${suffix}`,
    packageCatalogVersion: 4,
    packageDigestSha256: suffix.repeat(64).slice(0, 64),
    providerConnectionId: `provider:${suffix}`,
    providerConnectionRevision: 5,
    modelProfileId: `model:${suffix}`,
    modelProfileRevision: 6,
    reasoningEffort: role === "main" ? "high" : "medium",
    permissionPolicyId: `policy:${suffix}`,
    permissionPolicyHash: suffix.repeat(64).slice(0, 64),
  };
}

function twoTaskInput(
  projectId: string,
  threadId: string,
): BeginScheduledWorkProjectionInput {
  const request = input(projectId, threadId);
  const analyst = binding("analyst", "d");
  request.composition.assignments.splice(1, 0, analyst);
  request.composition.policySnapshotHash =
    assistantSchedulePolicySnapshotHash(request.composition);
  request.plan.tasks.push({
    id: "scheduled-analyst",
    title: "Analyze findings",
    description: "Analyze the scheduled research findings.",
    role: "analyst",
    dependsOn: [],
  });
  request.tasks.push({
    id: "scheduled-task:analyst",
    planTaskId: "scheduled-analyst",
    title: "Analyze findings",
    description: "Analyze the scheduled research findings.",
    role: "analyst",
    dependsOn: [],
    agent: "Frozen Analyst Agent",
    provider: "codex-cli",
    model: "gpt-analysis",
    binding: analyst,
  });
  return request;
}

function input(
  projectId: string,
  threadId: string,
  requestContent = REQUEST,
): BeginScheduledWorkProjectionInput {
  const researcher = binding("researcher", "a");
  const verifier = binding("verifier", "b");
  const main = binding("main", "c");
  const composition: AssistantScheduleComposition = {
    schemaVersion: 1,
    snapshotId: "snapshot:projection-test",
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    budgetLimitMicrousd: 2_500_000,
    assignments: [researcher, verifier, main],
    capturedAt: "2026-08-04T00:00:00.000Z",
  };
  composition.policySnapshotHash = assistantSchedulePolicySnapshotHash(composition);
  return {
    runId: "scheduled-run:projection-test",
    sourceJobId: "schedule-dispatch:projection-test",
    scheduleId: "schedule:projection-test",
    scheduleVersion: 7,
    projectId,
    threadId,
    request: {
      content: requestContent,
      sha256: sha256(requestContent),
      byteCount: Buffer.byteLength(requestContent, "utf8"),
    },
    composition,
    scheduledFor: "2026-08-05T00:00:00.000Z",
    composedAt: "2026-08-05T00:00:02.000Z",
    plan: {
      summary: "Run the frozen scheduled research plan.",
      tasks: [{
        id: "scheduled-researcher",
        title: "Research sources",
        description: "Collect and summarize the requested sources.",
        role: "researcher",
        dependsOn: [],
      }],
    },
    tasks: [
      {
        id: "scheduled-task:researcher",
        planTaskId: "scheduled-researcher",
        title: "Research sources",
        description: "Collect and summarize the requested sources.",
        role: "researcher",
        dependsOn: [],
        agent: "Frozen Research Agent",
        provider: "codex-cli",
        model: "gpt-research",
        binding: researcher,
      },
    ],
  };
}

function terminalInput(
  request: BeginScheduledWorkProjectionInput,
  projectionHash: string,
): FinalizeScheduledWorkProjectionInput {
  return {
    runId: request.runId,
    sourceJobId: request.sourceJobId,
    projectionHash,
    status: "completed",
    result: "Scheduled research completed with verified sources.",
    assistantContent: "Scheduled research completed with verified sources.",
    provider: "provider:final",
    model: "model:final",
    completionAssessment: {
      outcome: "completed",
      verification: "passed",
      completedTasks: 1,
    },
  };
}

describe("AriJsonStore scheduled Work projection", () => {
  it("atomically creates the exact Host projection and replays without duplicates", async () => {
    const { store, project, thread } = await fixture();
    const request = input(project.id, thread.id);

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        store.beginScheduledWorkProjection(structuredClone(request))),
    );

    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(results.filter((result) => result.replayed)).toHaveLength(11);
    expect(new Set(results.map((result) => result.run.id))).toEqual(
      new Set([request.runId]),
    );
    expect(new Set(results.map((result) => result.userMessage.id)).size).toBe(1);
    expect(new Set(results.map((result) => result.projectionHash)).size).toBe(1);

    const snapshot = await store.snapshot();
    expect(snapshot.runs.filter((run) => run.id === request.runId)).toHaveLength(1);
    expect(snapshot.messages.filter((message) => message.runId === request.runId)).toHaveLength(1);
    expect(snapshot.runTasks.filter((task) => task.runId === request.runId)).toHaveLength(1);
    expect(snapshot.runEvents.filter((event) => event.runId === request.runId)).toHaveLength(2);

    const run = snapshot.runs.find((candidate) => candidate.id === request.runId)!;
    const message = snapshot.messages.find(
      (candidate) => candidate.id === run.requestedByMessageId,
    )!;
    expect(run.status).toBe("queued");
    expect(run.approvalRequired).toBe(false);
    expect(run.objective).toBe(REQUEST);
    expect(message.content).toBe(REQUEST);
    expect(message.runId).toBe(run.id);
    expect(JSON.stringify(run.metadata)).not.toContain(REQUEST);
    expect(JSON.stringify(snapshot.runTasks)).not.toContain(REQUEST);
    expect(JSON.stringify(snapshot.runEvents)).not.toContain(REQUEST);
    expect(JSON.stringify(snapshot).split(REQUEST)).toHaveLength(3);

    await store.updateThread(thread.id, { status: "archived" });
    await expect(store.beginScheduledWorkProjection(request)).resolves.toMatchObject({
      replayed: true,
      run: { id: request.runId },
    });
  });

  it("atomically finalizes an exact projection once and replays concurrent retries", async () => {
    const { store, project, thread } = await fixture();
    const request = input(project.id, thread.id);
    const projected = await store.beginScheduledWorkProjection(request);
    await store.updateRun(request.runId, {
      status: "synthesizing",
      startedAt: "2026-08-05T00:00:03.000Z",
    });
    await completeScheduledTasks(store, request.runId);
    const terminal = terminalInput(request, projected.projectionHash);

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        store.finalizeScheduledWorkProjection(structuredClone(terminal))),
    );

    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(results.filter((result) => result.replayed)).toHaveLength(11);
    expect(new Set(results.map((result) => result.terminalHash)).size).toBe(1);
    expect(new Set(results.map((result) => result.assistantMessage!.id)).size).toBe(1);
    expect(new Set(results.map((result) => result.event.id)).size).toBe(1);

    const snapshot = await store.snapshot();
    const run = snapshot.runs.find((candidate) => candidate.id === request.runId)!;
    const assistants = snapshot.messages.filter(
      (message) => message.runId === request.runId && message.role === "assistant",
    );
    const terminalEvents = snapshot.runEvents.filter(
      (event) => event.data?.scheduledTerminalHash !== undefined,
    );
    expect(run).toMatchObject({
      status: "completed",
      result: terminal.result,
      provider: terminal.provider,
      model: terminal.model,
    });
    expect(run.error).toBeUndefined();
    expect(run.completedAt).toBeTruthy();
    expect(run.metadata?.completionAssessment).toEqual(
      terminal.completionAssessment,
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      content: terminal.result,
      status: "completed",
      provider: terminal.provider,
      model: terminal.model,
      runId: request.runId,
    });
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      runId: request.runId,
      type: "run.completed",
      data: {
        status: "completed",
        sourceJobId: request.sourceJobId,
        scheduledProjectionHash: projected.projectionHash,
        scheduledTaskTerminalHash: results[0]!.taskTerminalHash,
        assistantMessageId: assistants[0]!.id,
      },
    });
    expect(JSON.stringify(run.metadata)).not.toContain(terminal.result!);
    expect(JSON.stringify(terminalEvents)).not.toContain(terminal.result!);
  });

  it("fails closed for changed terminal commitments and never adds a second response", async () => {
    const { store, project, thread } = await fixture();
    const request = input(project.id, thread.id);
    const projected = await store.beginScheduledWorkProjection(request);
    await completeScheduledTasks(store, request.runId);
    const terminal = terminalInput(request, projected.projectionHash);
    const settled = await store.finalizeScheduledWorkProjection(terminal);

    const variants: FinalizeScheduledWorkProjectionInput[] = [];
    variants.push({ ...terminal, sourceJobId: "schedule-dispatch:changed" });
    variants.push({ ...terminal, projectionHash: "f".repeat(64) });
    variants.push({ ...terminal, result: "A changed terminal response." });
    variants.push({
      ...terminal,
      provider: "provider:changed",
      model: "model:changed",
    });
    variants.push({
      ...terminal,
      completionAssessment: { outcome: "needs_review" },
    });
    for (const variant of variants) {
      await expect(
        store.finalizeScheduledWorkProjection(variant),
      ).rejects.toBeInstanceOf(StoreConflictError);
    }

    const replay = await store.finalizeScheduledWorkProjection(terminal);
    expect(replay).toMatchObject({
      replayed: true,
      assistantMessage: { id: settled.assistantMessage!.id },
      event: { id: settled.event.id },
    });
    const snapshot = await store.snapshot();
    expect(snapshot.messages.filter(
      (message) => message.runId === request.runId && message.role === "assistant",
    )).toHaveLength(1);
    expect(snapshot.runEvents.filter(
      (event) => event.data?.scheduledTerminalHash !== undefined,
    )).toHaveLength(1);
  });

  it("persists a failed terminal response atomically and survives restart replay", async () => {
    const { directory, store, project, thread } = await fixture();
    const request = input(project.id, thread.id);
    const projected = await store.beginScheduledWorkProjection(request);
    const failure: FinalizeScheduledWorkProjectionInput = {
      runId: request.runId,
      sourceJobId: request.sourceJobId,
      projectionHash: projected.projectionHash,
      status: "failed",
      error: "The scheduled provider returned no usable result.",
    };

    const settled = await store.finalizeScheduledWorkProjection(failure);
    expect(settled).toMatchObject({
      replayed: false,
      run: {
        status: "failed",
        error: failure.error,
        provider: "provider:c",
        model: "model:c",
      },
      event: { type: "run.failed" },
      tasks: [{ status: "skipped" }],
    });
    expect(settled.assistantMessage).toBeUndefined();
    expect(settled.tasks[0]?.error).toBe(
      "Skipped because scheduled Work failed before this task finished.",
    );

    const restarted = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Scheduled test workspace",
      registryEnvironment: {},
    });
    await restarted.initialize();
    expect(await restarted.normalizeInterruptedRuns()).toMatchObject({
      interruptedRunIds: [],
      cancelledRunIds: [],
    });
    const replay = await restarted.finalizeScheduledWorkProjection(failure);
    expect(replay).toMatchObject({
      replayed: true,
      run: { status: "failed" },
      event: { id: settled.event.id },
    });
    expect(replay.assistantMessage).toBeUndefined();
    expect(replay.taskTerminalHash).toBe(settled.taskTerminalHash);
    expect((await restarted.snapshot()).messages.filter(
      (message) => message.runId === request.runId && message.role === "assistant",
    )).toHaveLength(0);
  });

  it("atomically interrupts pending and running tasks and binds them to exact replay", async () => {
    const { directory, store, project, thread } = await fixture();
    const request = twoTaskInput(project.id, thread.id);
    const projected = await store.beginScheduledWorkProjection(request);
    await store.updateRun(request.runId, {
      status: "running",
      startedAt: "2026-08-05T00:00:03.000Z",
    });
    await store.updateRunTask(projected.tasks[0]!.id, {
      status: "running",
      startedAt: "2026-08-05T00:00:03.000Z",
    });
    const interruption: FinalizeScheduledWorkProjectionInput = {
      runId: request.runId,
      sourceJobId: request.sourceJobId,
      projectionHash: projected.projectionHash,
      status: "interrupted",
      error: "Scheduled execution ownership was interrupted.",
    };

    const settled = await store.finalizeScheduledWorkProjection(interruption);
    expect(settled.run.status).toBe("interrupted");
    expect(settled.assistantMessage).toBeUndefined();
    expect(settled.tasks).toHaveLength(2);
    expect(settled.tasks.every((task) => task.status === "interrupted")).toBe(true);
    expect(settled.tasks.every(
      (task) =>
        task.error === "Interrupted before scheduled Work could finish this task." &&
        Boolean(task.completedAt),
    )).toBe(true);
    expect(settled.event).toMatchObject({
      type: "run.interrupted",
      data: {
        scheduledTaskTerminalHash: settled.taskTerminalHash,
        scheduledTerminalHash: settled.terminalHash,
      },
    });

    const restarted = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Scheduled test workspace",
      registryEnvironment: {},
    });
    await restarted.initialize();
    const replay = await restarted.finalizeScheduledWorkProjection(interruption);
    expect(replay.replayed).toBe(true);
    expect(replay.taskTerminalHash).toBe(settled.taskTerminalHash);
    expect(replay.tasks.map((task) => task.id).sort()).toEqual(
      settled.tasks.map((task) => task.id).sort(),
    );

    await restarted.updateRunTask(replay.tasks[0]!.id, {
      error: "Tampered terminal task state.",
    });
    await expect(
      restarted.finalizeScheduledWorkProjection(interruption),
    ).rejects.toBeInstanceOf(StoreConflictError);
    const snapshot = await restarted.snapshot();
    expect(snapshot.runEvents.filter(
      (event) => event.data?.scheduledTerminalHash !== undefined,
    )).toHaveLength(1);
  });

  it("rejects invalid or partially pre-written terminal state without mutation", async () => {
    const { store, project, thread } = await fixture();
    const request = input(project.id, thread.id);
    const projected = await store.beginScheduledWorkProjection(request);
    const terminal = terminalInput(request, projected.projectionHash);
    await expect(store.finalizeScheduledWorkProjection({
      ...terminal,
      status: "completed",
      result: undefined,
    })).rejects.toBeInstanceOf(StoreValidationError);
    await expect(store.finalizeScheduledWorkProjection({
      ...terminal,
      provider: "provider:only",
      model: undefined,
    })).rejects.toBeInstanceOf(StoreValidationError);

    await expect(
      store.finalizeScheduledWorkProjection(terminal),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await completeScheduledTasks(store, request.runId);

    await store.appendMessage({
      threadId: thread.id,
      role: "assistant",
      content: "A non-atomic partial response.",
      status: "completed",
      runId: request.runId,
    });
    await expect(
      store.finalizeScheduledWorkProjection(terminal),
    ).rejects.toBeInstanceOf(StoreConflictError);
    const snapshot = await store.snapshot();
    expect(snapshot.runs.find((run) => run.id === request.runId)?.status).toBe("queued");
    expect(snapshot.runEvents.filter(
      (event) => event.data?.scheduledTerminalHash !== undefined,
    )).toHaveLength(0);
  });

  it("fails closed when any replay identity, plan, or frozen projection changes", async () => {
    const { store, project, thread } = await fixture();
    const original = input(project.id, thread.id);
    await store.beginScheduledWorkProjection(original);
    const secondProject = await store.createProject({ name: "Other project" });
    const secondThread = await store.createThread({
      projectId: secondProject.id,
      mode: "work",
    });

    const variants: BeginScheduledWorkProjectionInput[] = [];
    const changedSource = structuredClone(original);
    changedSource.sourceJobId = "schedule-dispatch:other";
    variants.push(changedSource);
    const changedSchedule = structuredClone(original);
    changedSchedule.scheduleId = "schedule:other";
    variants.push(changedSchedule);
    const changedVersion = structuredClone(original);
    changedVersion.scheduleVersion += 1;
    variants.push(changedVersion);
    const changedSnapshot = structuredClone(original);
    changedSnapshot.composition.snapshotId = "snapshot:other";
    variants.push(changedSnapshot);
    variants.push(input(project.id, thread.id, "scheduled-request-plaintext-9f3d7c"));
    const changedTarget = structuredClone(original);
    changedTarget.projectId = secondProject.id;
    changedTarget.threadId = secondThread.id;
    variants.push(changedTarget);
    const changedPlan = structuredClone(original);
    changedPlan.plan.summary = "A different frozen plan.";
    variants.push(changedPlan);
    const changedProjection = structuredClone(original);
    changedProjection.tasks[0]!.model = "different-model";
    variants.push(changedProjection);

    for (const variant of variants) {
      await expect(
        store.beginScheduledWorkProjection(variant),
      ).rejects.toBeInstanceOf(StoreConflictError);
    }
    const invalidCount = structuredClone(original);
    invalidCount.request.byteCount += 1;
    await expect(
      store.beginScheduledWorkProjection(invalidCount),
    ).rejects.toBeInstanceOf(StoreValidationError);
    const invalidPolicy = structuredClone(original);
    invalidPolicy.composition.policySnapshotHash = "f".repeat(64);
    await expect(
      store.beginScheduledWorkProjection(invalidPolicy),
    ).rejects.toBeInstanceOf(StoreValidationError);
    const changedRunId = structuredClone(original);
    changedRunId.runId = "scheduled-run:source-job-collision";
    await expect(
      store.beginScheduledWorkProjection(changedRunId),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const snapshot = await store.snapshot();
    expect(snapshot.runs.filter((run) => run.id === original.runId)).toHaveLength(1);
    expect(snapshot.messages.filter((message) => message.runId === original.runId)).toHaveLength(1);
    expect(snapshot.runTasks.filter((task) => task.runId === original.runId)).toHaveLength(1);
    expect(snapshot.runEvents.filter((event) => event.runId === original.runId)).toHaveLength(2);
  });

  it("preserves restart interruption and treats the same Host handoff as an exact replay", async () => {
    const { directory, store, project, thread } = await fixture();
    const request = input(project.id, thread.id);
    const created = await store.beginScheduledWorkProjection(request);
    const restarted = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Scheduled test workspace",
      registryEnvironment: {},
    });
    await restarted.initialize();

    const normalized = await restarted.normalizeInterruptedRuns();
    expect(normalized.interruptedRunIds).toEqual([request.runId]);
    expect(normalized.interruptedTaskIds).toHaveLength(1);

    const replay = await restarted.beginScheduledWorkProjection(request);
    expect(replay.replayed).toBe(true);
    expect(replay.run.id).toBe(created.run.id);
    expect(replay.run.status).toBe("interrupted");
    expect(replay.tasks.every((task) => task.status === "interrupted")).toBe(true);
    expect(replay.userMessage.id).toBe(created.userMessage.id);

    const snapshot = await restarted.snapshot();
    expect(snapshot.runs.filter((run) => run.id === request.runId)).toHaveLength(1);
    expect(snapshot.messages.filter((message) => message.runId === request.runId)).toHaveLength(1);
    expect(snapshot.runTasks.filter((task) => task.runId === request.runId)).toHaveLength(1);
    expect(snapshot.runEvents.filter((event) => event.runId === request.runId)).toHaveLength(3);
  });

  it("leaves no partial objects when the Work target is inactive", async () => {
    const { store, project, thread } = await fixture();
    await store.updateThread(thread.id, { status: "archived" });

    await expect(
      store.beginScheduledWorkProjection(input(project.id, thread.id)),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const snapshot = await store.snapshot();
    expect(snapshot.runs).toHaveLength(0);
    expect(snapshot.messages).toHaveLength(0);
    expect(snapshot.runTasks).toHaveLength(0);
    expect(snapshot.runEvents).toHaveLength(0);
  });
});
