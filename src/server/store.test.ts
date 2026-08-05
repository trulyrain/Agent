import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  ModelResponse,
  ProviderReadiness,
  RuntimeChatExecutionBinding,
  UsageEntry,
  WorkRunStatus,
} from "@/core/types";
import type { WorkspaceBinding } from "@/core/registry";
import { AriRuntime, summarizeUsage } from "./runtime";
import { ProviderGateway } from "./providers/gateway";
import type {
  CompleteRequest,
  ModelProvider,
  ProviderDescriptor,
  ReadinessOptions,
} from "./providers/types";
import {
  AriJsonStore,
  DEFAULT_ARI_SETTINGS,
  StoreConflictError,
  StoreCorruptError,
  StoreValidationError,
  workspaceBindingIdForOperation,
} from "./store";
import { prepareImport } from "./data-transfer";
import {
  createPendingWorkClarification,
  pendingWorkClarification,
  withPendingWorkClarification,
} from "./work-clarification";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(path.resolve(os.tmpdir()))) {
      throw new Error(`Refusing to clean non-temp test directory: ${resolved}`);
    }
    await rm(resolved, { recursive: true, force: true });
  }
});

async function createStore() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-store-"));
  tempDirs.push(directory);
  const store = new AriJsonStore({ dataDir: directory, defaultProjectName: "Test workspace" });
  await store.initialize();
  return store;
}

describe("AriJsonStore", () => {
  it("seeds a default project and persists project/thread/message state", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    expect(project.name).toBe("Test workspace");

    const thread = await store.createThread({ projectId: project.id, mode: "chat" });
    const message = await store.appendMessage({
      threadId: thread.id,
      role: "user",
      content: "hello",
    });

    expect(message.status).toBe("completed");
    expect(await store.listMessages(thread.id)).toHaveLength(1);
    expect((await store.getThread(thread.id))?.lastMessageAt).toBeDefined();
    const snapshot = await store.snapshot();
    expect(snapshot.version).toBe(4);
    expect(snapshot.providerConnections.length).toBeGreaterThan(0);
    expect(snapshot.runtimeProfiles.length).toBeGreaterThan(0);
    expect(snapshot.agentDefinitions.length).toBeGreaterThan(0);
  });

  it("round-trips frozen Work task Agent and model provenance across restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    const run = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Preserve the assigned specialist",
      status: "awaiting_approval",
    });
    const created = await store.createRunTask({
      runId: run.id,
      title: "Research",
      description: "Collect official sources",
      role: "researcher",
      agent: "Research Agent",
      agentDefinitionId: "agent:user:research-fixture",
      agentDefinitionRevision: 4,
      provider: "provider:user:fixture",
      model: "fixture-research-model",
      reasoningEffort: "high",
      status: "pending",
    });

    const restarted = new AriJsonStore({ dataDir: path.dirname(store.filePath) });
    await restarted.initialize();

    expect((await restarted.listRunTasks(run.id)).find((task) => task.id === created.id))
      .toMatchObject({
        agent: "Research Agent",
        agentDefinitionId: "agent:user:research-fixture",
        agentDefinitionRevision: 4,
        provider: "provider:user:fixture",
        model: "fixture-research-model",
        reasoningEffort: "high",
      });
  });

  it("serializes concurrent writes without losing messages", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "chat" });

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.appendMessage({
          threadId: thread.id,
          role: "user",
          content: `message-${index}`,
        }),
      ),
    );

    const messages = await store.listMessages(thread.id);
    expect(messages).toHaveLength(20);
    expect(new Set(messages.map((message) => message.content)).size).toBe(20);
  });

  it("keeps snapshots readable while writes replace the file", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "chat" });

    const writes = Array.from({ length: 30 }, (_, index) =>
      store.appendMessage({ threadId: thread.id, role: "user", content: `write-${index}` }),
    );
    const reads = Array.from({ length: 60 }, () => store.snapshot());
    await expect(Promise.all([...writes, ...reads])).resolves.toHaveLength(90);
    expect(await store.listMessages(thread.id)).toHaveLength(30);
  });

  it("does not overwrite a corrupt data file", async () => {
    const store = await createStore();
    const corrupt = "{ definitely-not-json";
    await writeFile(store.filePath, corrupt, "utf8");

    await expect(store.snapshot()).rejects.toBeInstanceOf(StoreCorruptError);
    expect(await readFile(store.filePath, "utf8")).toBe(corrupt);
  });

  it("migrates a v1 file through v4 with a backup and preserves it across restart", async () => {
    const { directory, filePath, source } = await createLegacyV1Store();
    const store = new AriJsonStore({ dataDir: directory });

    await store.initialize();

    const migrated = await store.snapshot();
    expect(migrated.version).toBe(4);
    expect(migrated.forgeConnections).toEqual([]);
    expect(migrated.projects[0]).toMatchObject({ status: "active" });
    expect(migrated.threads[0]).toMatchObject({ temporary: false, status: "active" });
    expect(migrated.settings).toMatchObject({
      theme: "system",
      routing: { profile: "auto", localOnly: false },
      dataControls: { temporaryChatRetentionHours: 24 },
    });
    expect(store.lastMigrationBackupPath).toBeDefined();
    expect(await readFile(store.lastMigrationBackupPath!, "utf8")).toBe(source);

    const restarted = new AriJsonStore({ dataDir: directory });
    await restarted.initialize();
    expect((await restarted.snapshot()).version).toBe(4);
    expect(restarted.lastMigrationBackupPath).toBeUndefined();
    expect(await readFile(filePath, "utf8")).not.toBe(source);
  });

  it("migrates v2 registry state without persisting raw environment secrets", async () => {
    const { directory, filePath, source } = await createLegacyV2Store();
    const registryEnvironment = {
      LOCAL_LLM_ENABLED: "true",
      LOCAL_LLM_BASE_URL: "https://llm.example.test/api",
      LOCAL_LLM_API_KEY: "test-migration-secret-value",
      LOCAL_LLM_MODEL: "local-model-a",
      CODEX_WORKER_ENABLED: "true",
      CODEX_WORKER_MODELS: "gpt-5.6-terra,gpt-5.6-luna",
    };
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment });

    await store.initialize();

    const migrated = await store.snapshot();
    expect(migrated.version).toBe(4);
    expect(migrated.runs[0].executionSnapshot).toMatchObject({
      schemaVersion: 1,
      resolutionStatus: "legacy-unresolved",
      resolvedProviderId: "demo",
      resolvedModel: "demo-model",
    });
    expect(migrated.providerConnections.find((item) => item.id === "provider:env:local")).toMatchObject({
      managedBy: "environment",
      secretConfigured: true,
      secretRef: { kind: "environment", reference: "LOCAL_LLM_API_KEY" },
    });
    expect(migrated.modelProfiles.some((item) => item.modelId === "gpt-5.6-terra")).toBe(true);
    expect(store.lastMigrationBackupPath).toBeDefined();
    expect(await readFile(store.lastMigrationBackupPath!, "utf8")).toBe(source);
    expect(await readFile(filePath, "utf8")).not.toContain("test-migration-secret-value");

    const afterMigration = await readFile(filePath, "utf8");
    const restarted = new AriJsonStore({ dataDir: directory, registryEnvironment });
    await restarted.initialize();
    expect(await readFile(filePath, "utf8")).toBe(afterMigration);
    expect(restarted.lastMigrationBackupPath).toBeUndefined();
  });

  it("fails closed for unknown schema versions without changing the original file", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-store-unknown-"));
    tempDirs.push(directory);
    const filePath = path.join(directory, "ari.json");
    const source = JSON.stringify({ version: 999, projects: [] });
    await writeFile(filePath, source, "utf8");

    await expect(new AriJsonStore({ dataDir: directory }).initialize()).rejects.toBeInstanceOf(
      StoreCorruptError,
    );
    expect(await readFile(filePath, "utf8")).toBe(source);
  });

  it("keeps the original v1 file when the migrated atomic write fails", async () => {
    const { directory, filePath, source } = await createLegacyV1Store();
    const store = new AriJsonStore({ dataDir: directory });
    const writable = store as unknown as { writeAtomic: (data: unknown) => Promise<void> };
    writable.writeAtomic = async () => {
      throw new Error("simulated migration write failure");
    };

    await expect(store.initialize()).rejects.toThrow("simulated migration write failure");
    expect(await readFile(filePath, "utf8")).toBe(source);
    expect((await readdir(directory)).some((name) => name.includes("v1-backup"))).toBe(true);
  });

  it("moves a completed Work thread and all of its runs atomically", async () => {
    const store = await createStore();
    const [sourceProject] = await store.listProjects();
    const targetProject = await store.createProject({ name: "Target" });
    const thread = await store.createThread({ projectId: sourceProject.id, mode: "work" });
    const run = await store.createRun({
      projectId: sourceProject.id,
      threadId: thread.id,
      objective: "Move after completion",
      status: "completed",
    });

    const moved = await store.updateThread(thread.id, { projectId: targetProject.id });

    expect(moved.projectId).toBe(targetProject.id);
    expect((await store.getRun(run.id))?.projectId).toBe(targetProject.id);
  });

  it("rejects moving or deleting a thread with active Work", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const targetProject = await store.createProject({ name: "Target" });
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Still running",
      status: "awaiting_approval",
    });

    await expect(store.updateThread(thread.id, { projectId: targetProject.id })).rejects.toBeInstanceOf(
      StoreConflictError,
    );
    await expect(store.deleteThread(thread.id)).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("cascades a thread delete while retaining anonymized usage totals", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    const run = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Delete safely",
      status: "completed",
    });
    const task = await store.createRunTask({
      runId: run.id,
      title: "Done",
      description: "completed task",
      role: "verifier",
      status: "completed",
    });
    await store.appendMessage({ threadId: thread.id, role: "user", content: "delete me" });
    await store.appendRunEvent({ runId: run.id, type: "run.completed" });
    await store.appendUsage({
      provider: "demo",
      model: "demo-model",
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      estimatedCostUsd: 0.01,
      source: "provider_reported",
      costSource: "provider_reported",
      threadId: thread.id,
      runId: run.id,
      taskId: task.id,
    });

    await store.deleteThread(thread.id);

    const snapshot = await store.snapshot();
    expect(snapshot.messages).toHaveLength(0);
    expect(snapshot.runs).toHaveLength(0);
    expect(snapshot.runTasks).toHaveLength(0);
    expect(snapshot.runEvents).toHaveLength(0);
    expect(snapshot.usageEntries).toMatchObject([{ totalTokens: 14, estimatedCostUsd: 0.01 }]);
    expect(snapshot.usageEntries[0]).not.toHaveProperty("threadId");
    expect(snapshot.usageEntries[0]).not.toHaveProperty("runId");
    expect(snapshot.usageEntries[0]).not.toHaveProperty("taskId");
  });

  it("protects the last active project and retains expired temporary chats when the Host fence is unavailable", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    await expect(store.deleteProject(project.id)).rejects.toBeInstanceOf(StoreConflictError);

    const temporary = await store.createThread({
      projectId: project.id,
      mode: "chat",
      temporary: true,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const runtime = new AriRuntime({ store, gateway: new ProviderGateway([]) });
    await runtime.initialize();

    expect(await store.getThread(temporary.id)).toMatchObject({
      id: temporary.id,
      temporary: true,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
  });

  it("persists safe settings through a store restart", async () => {
    const store = await createStore();
    const settings = await store.updateSettings({
      theme: "dark",
      language: "en-US",
      timezone: "Asia/Seoul",
      accessibility: { highContrast: true, fontScale: "large" },
      routing: { profile: "local-first", localOnly: true },
      usage: { monthlyCostWarningUsd: 7.5 },
      dataControls: { temporaryChatRetentionHours: 12 },
      modelSelection: { providerId: "codex", model: "gpt-5.6-terra", reasoningEffort: "high" },
    });
    const restarted = new AriJsonStore({ dataDir: path.dirname(store.filePath) });
    await restarted.initialize();

    expect(await restarted.getSettings()).toEqual(settings);
  });

  it("previews validated exports and imports them with new IDs atomically", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "chat", title: "Export me" });
    await store.appendMessage({ threadId: thread.id, role: "user", content: "portable message" });
    const bundle = await store.exportThread(thread.id);
    const { preview, bundle: validated } = prepareImport(bundle);
    const before = await store.snapshot();

    expect(preview).toMatchObject({ scope: "thread", remapsIds: true, counts: { threads: 1, messages: 1 } });
    const imported = await store.importBundle(validated);
    const after = await store.snapshot();

    expect(imported.project.id).not.toBe(project.id);
    expect(after.projects).toHaveLength(before.projects.length + 1);
    expect(after.threads.some((candidate) => candidate.id === thread.id)).toBe(true);
    expect(after.threads.some((candidate) => candidate.projectId === imported.project.id)).toBe(true);
    expect(after.messages.some((candidate) => candidate.content === "portable message")).toBe(true);
  });

  it("previews and imports a Project export with no threads", async () => {
    const store = await createStore();
    const project = await store.createProject({ name: "Empty export", sensitivity: "public" });
    const bundle = await store.exportProject(project.id);

    const { preview, bundle: validated } = prepareImport(bundle);
    expect(preview.counts.threads).toBe(0);

    const imported = await store.importBundle(validated);
    expect(imported.counts).toEqual({ threads: 0, messages: 0, runs: 0 });
  });

  it("rejects an invalid import before it can write data", async () => {
    const store = await createStore();
    const before = await readFile(store.filePath, "utf8");

    expect(() => prepareImport({ format: "ari-export/v1" })).toThrow();

    expect(await readFile(store.filePath, "utf8")).toBe(before);
  });

  it("atomically normalizes active work after restart and lets cancellation win", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    const activeStatuses = [
      "planning",
      "queued",
      "running",
      "verifying",
      "synthesizing",
    ] as const satisfies readonly WorkRunStatus[];
    const activeTaskStatuses = ["pending", "queued", "running"] as const;
    const activeRuns = [];

    for (const [index, status] of activeStatuses.entries()) {
      const run = await store.createRun({
        projectId: project.id,
        threadId: thread.id,
        objective: `Recover ${status}`,
        status,
      });
      const task = await store.createRunTask({
        runId: run.id,
        title: `${status} task`,
        description: "active before restart",
        role: "coder",
        status: activeTaskStatuses[index % activeTaskStatuses.length],
      });
      activeRuns.push({ run, task });
    }

    const alreadyCompletedTask = await store.createRunTask({
      runId: activeRuns[0].run.id,
      title: "completed task",
      description: "completed before restart",
      role: "verifier",
      status: "completed",
    });
    const cancellationRun = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Finish cancellation",
      status: "running",
    });
    await store.updateRun(cancellationRun.id, {
      cancelRequestedAt: new Date().toISOString(),
    });
    const cancellationTasks = await Promise.all(
      activeTaskStatuses.map((status) =>
        store.createRunTask({
          runId: cancellationRun.id,
          title: `cancel ${status}`,
          description: "cancellation requested before restart",
          role: "coder",
          status,
        }),
      ),
    );
    const waitingRun = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Still waiting for approval",
      status: "awaiting_approval",
    });
    const waitingTask = await store.createRunTask({
      runId: waitingRun.id,
      title: "not started",
      description: "approval is still pending",
      role: "planner",
      status: "pending",
    });

    const normalized = await store.normalizeInterruptedRuns();

    expect(normalized.interruptedRunIds).toEqual(
      expect.arrayContaining(activeRuns.map(({ run }) => run.id)),
    );
    expect(normalized.interruptedRunIds).toHaveLength(activeRuns.length);
    expect(normalized.cancelledRunIds).toEqual([cancellationRun.id]);
    for (const { run, task } of activeRuns) {
      expect((await store.getRun(run.id))?.status).toBe("interrupted");
      expect((await store.listRunTasks(run.id)).find((item) => item.id === task.id)?.status).toBe(
        "interrupted",
      );
      expect((await store.listRunEvents(run.id)).map((event) => event.type)).toEqual([
        "run.interrupted",
      ]);
    }
    expect((await store.getRun(cancellationRun.id))?.status).toBe("cancelled");
    expect((await store.listRunTasks(cancellationRun.id)).map((task) => task.status)).toEqual(
      cancellationTasks.map(() => "cancelled"),
    );
    expect((await store.listRunEvents(cancellationRun.id)).map((event) => event.type)).toEqual([
      "run.cancelled",
    ]);
    expect(
      (await store.listRunTasks(activeRuns[0].run.id)).find(
        (task) => task.id === alreadyCompletedTask.id,
      )?.status,
    ).toBe("completed");
    expect((await store.getRun(waitingRun.id))?.status).toBe("awaiting_approval");
    expect((await store.listRunTasks(waitingRun.id)).find((task) => task.id === waitingTask.id)?.status).toBe(
      "pending",
    );

    const eventCount = (await store.snapshot()).runEvents.length;
    await expect(store.normalizeInterruptedRuns()).resolves.toEqual({
      interruptedRunIds: [],
      cancelledRunIds: [],
      interruptedTaskIds: [],
      cancelledTaskIds: [],
    });
    expect((await store.snapshot()).runEvents).toHaveLength(eventCount);
  });

  it("preserves open clarification gates and reopens an in-flight answer after restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    const openRun = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Clarify the release channel",
      status: "planning",
    });
    const open = createPendingWorkClarification({
      run: openRun,
      question: "Stable or nightly?",
    });
    await store.updateRun(openRun.id, {
      metadata: withPendingWorkClarification(openRun.metadata, open),
    });
    await store.reserveWorkClarificationAnswer({
      runId: openRun.id,
      gateId: open.gateId,
      requestHash: open.requestHash,
      expectedVersion: open.version,
      answerHash: "a".repeat(64),
    });

    await expect(store.normalizeInterruptedRuns()).resolves.toEqual({
      interruptedRunIds: [],
      cancelledRunIds: [],
      interruptedTaskIds: [],
      cancelledTaskIds: [],
    });
    const recovered = await store.getRun(openRun.id);
    expect(recovered?.status).toBe("planning");
    expect(pendingWorkClarification(recovered?.metadata)).toMatchObject({
      gateId: open.gateId,
      state: "open",
      version: 3,
    });
    expect(JSON.stringify(recovered)).not.toContain("a".repeat(64));
  });

  it("marks orphaned pending Chat responses as interrupted after restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "chat" });
    const pending = await store.appendMessage({
      threadId: thread.id,
      role: "assistant",
      content: "",
      status: "pending",
      metadata: { startedAt: new Date().toISOString() },
    });

    await expect(store.normalizeInterruptedMessages()).resolves.toEqual([pending.id]);
    expect(await store.getMessage(pending.id)).toMatchObject({
      status: "failed",
      content: "서버 재시작으로 응답 생성이 중단되었습니다.",
      metadata: {
        interrupted: true,
        restartPreviousStatus: "pending",
      },
    });
    await expect(store.normalizeInterruptedMessages()).resolves.toEqual([]);
  });

  it("atomically begins one Runtime Chat pair and replays it across restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const binding = runtimeChatBinding();
    const input = {
      threadId: thread.id,
      responseId: "response-runtime-begin-1",
      userContent: "Runtime Chat을 시작해줘.",
      binding,
    };

    const starts = await Promise.all(
      Array.from({ length: 10 }, () => store.beginRuntimeChat(input)),
    );
    expect(starts.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(starts.map((result) => result.userMessage.id)).size).toBe(1);
    expect(
      new Set(starts.map((result) => result.assistantMessage.id)).size,
    ).toBe(1);
    expect(await store.listMessages(thread.id)).toHaveLength(2);
    expect(starts[0].assistantMessage).toMatchObject({
      role: "assistant",
      status: "pending",
      runtimeChat: {
        schemaVersion: 1,
        responseId: input.responseId,
        messageKind: "response",
        execution: {
          runtimeSessionId: binding.runtimeSessionId,
          generation: binding.generation,
        },
      },
    });
    await expect(store.normalizeInterruptedMessages()).resolves.toEqual([]);
    expect((await store.getMessage(starts[0].assistantMessage.id))?.status).toBe(
      "pending",
    );

    const restarted = new AriJsonStore({
      dataDir: path.dirname(store.filePath),
    });
    await restarted.initialize();
    const replay = await restarted.beginRuntimeChat(input);
    expect(replay).toMatchObject({
      replayed: true,
      userMessage: { id: starts[0].userMessage.id },
      assistantMessage: { id: starts[0].assistantMessage.id, status: "pending" },
    });
    expect((await restarted.snapshot()).version).toBe(4);
  });

  it("atomically claims one legacy Chat response and blocks Runtime mixing", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });

    const starts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) =>
        store.beginChat({
          threadId: thread.id,
          userContent: `legacy request ${index}`,
          responseId: `legacy-response-${index}`,
          assistantMetadata: { startedAt: new Date().toISOString() },
        }),
      ),
    );
    expect(
      starts.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(await store.listMessages(thread.id)).toHaveLength(2);
    await expect(
      store.beginRuntimeChat({
        threadId: thread.id,
        responseId: "runtime-after-legacy-claim",
        userContent: "must not mix",
        binding: runtimeChatBinding({
          runtimeSessionId: "runtime-after-legacy-claim",
        }),
      }),
    ).rejects.toThrow("already has an active response");
    expect(await store.listMessages(thread.id)).toHaveLength(2);
  });

  it("settles a legacy Chat response once with status and response identity CAS", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const started = await store.beginChat({
      threadId: thread.id,
      userContent: "settle once",
      responseId: "legacy-response-cas-1",
    });

    await expect(
      store.settleChatResponse({
        messageId: started.assistantMessage.id,
        responseId: "legacy-response-other",
        status: "failed",
        content: "must not win",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await store.getMessage(started.assistantMessage.id)).toMatchObject({
      status: "pending",
      content: "",
    });

    const completed = await store.settleChatResponse({
      messageId: started.assistantMessage.id,
      responseId: "legacy-response-cas-1",
      status: "completed",
      content: "completed first",
      provider: "codex",
      model: "gpt-safe",
    });
    expect(completed).toMatchObject({
      status: "completed",
      content: "completed first",
    });
    await expect(
      store.settleChatResponse({
        messageId: started.assistantMessage.id,
        responseId: "legacy-response-cas-1",
        status: "failed",
        content: "late cancellation",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await store.getMessage(started.assistantMessage.id)).toMatchObject({
      status: "completed",
      content: "completed first",
    });
  });

  it("rejects Runtime Chat response, payload, binding, and session-generation collisions", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const binding = runtimeChatBinding();
    const input = {
      threadId: thread.id,
      responseId: "response-runtime-collision-1",
      userContent: "original payload",
      binding,
    };
    const started = await store.beginRuntimeChat(input);

    await expect(
      store.beginRuntimeChat({ ...input, userContent: "changed payload" }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.beginRuntimeChat({
        ...input,
        binding: { ...binding, modelProfileRevision: 99 },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.beginRuntimeChat({
        ...input,
        responseId: "response-runtime-collision-2",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.beginRuntimeChat({
        ...input,
        responseId: "response-runtime-collision-3",
        binding: {
          ...binding,
          runtimeSessionId: "runtime-chat-session-2",
          generation: 2,
        },
      }),
    ).rejects.toThrow("already has an active response");
    await expect(
      store.beginRuntimeChat({
        ...input,
        binding: {
          ...binding,
          schemaVersion: 2,
        } as unknown as RuntimeChatExecutionBinding,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.updateMessage(started.assistantMessage.id, {
        content: "generic update must not win",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.updateMessage(started.userMessage.id, {
        role: "assistant",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.appendMessage({
        threadId: thread.id,
        role: "assistant",
        content: "forged",
        runtimeChat: started.assistantMessage.runtimeChat,
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    await expect(
      store.appendUsage({
        provider: "codex",
        model: "gpt-5.6-terra",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        runtimeChat: {},
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    expect(await store.listMessages(thread.id)).toHaveLength(2);
  });

  it("reconciles a completed Runtime Chat and CLI usage exactly once across replay and restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const binding = runtimeChatBinding({
      runtimeSessionId: "runtime-terminal-1",
    });
    const started = await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "response-runtime-terminal-1",
      userContent: "완료 결과를 기록해줘.",
      binding,
    });
    const terminal = {
      schemaVersion: 1 as const,
      binding,
      outboxEventId: "outbox-runtime-terminal-1",
      terminalSessionVersion: 7,
      terminal: {
        schemaVersion: 1 as const,
        state: "completed" as const,
        sanitizedFinalText: "검증된 최종 응답입니다.",
        usage: {
          source: "cli_reported" as const,
          inputTokens: 120,
          outputTokens: 30,
          totalTokens: 150,
          cachedInputTokens: 20,
        },
      },
    };

    const reconciled = await Promise.all(
      Array.from({ length: 10 }, () =>
        store.reconcileRuntimeChatTerminal(terminal),
      ),
    );
    expect(reconciled.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(reconciled.map((result) => result.assistantMessage.id))).toEqual(
      new Set([started.assistantMessage.id]),
    );
    const snapshot = await store.snapshot();
    expect(snapshot.messages).toHaveLength(2);
    expect(snapshot.usageEntries).toHaveLength(1);
    expect(snapshot.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "completed",
      content: "검증된 최종 응답입니다.",
      runtimeChat: {
        terminal: {
          schemaVersion: 1,
          outboxEventId: terminal.outboxEventId,
          terminalSessionVersion: 7,
          state: "completed",
          usageRecorded: true,
        },
      },
    });
    expect(snapshot.usageEntries[0]).toMatchObject({
      provider: binding.providerId,
      model: binding.resolvedModel,
      source: "cli_reported",
      costSource: "unavailable",
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
      runtimeChat: {
        responseId: "response-runtime-terminal-1",
        runtimeSessionId: binding.runtimeSessionId,
        generation: binding.generation,
        assistantMessageId: started.assistantMessage.id,
      },
    });

    const restarted = new AriJsonStore({
      dataDir: path.dirname(store.filePath),
    });
    await restarted.initialize();
    await expect(
      restarted.reconcileRuntimeChatTerminal(terminal),
    ).resolves.toMatchObject({
      replayed: true,
      assistantMessage: { id: started.assistantMessage.id },
      usage: { id: snapshot.usageEntries[0].id },
    });
    expect((await restarted.snapshot()).usageEntries).toHaveLength(1);

    await expect(
      restarted.reconcileRuntimeChatTerminal({
        ...terminal,
        outboxEventId: "outbox-runtime-terminal-other",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      restarted.reconcileRuntimeChatTerminal({
        ...terminal,
        terminalSessionVersion: 8,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      restarted.reconcileRuntimeChatTerminal({
        ...terminal,
        binding: { ...binding, modelProfileRevision: 99 },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      restarted.reconcileRuntimeChatTerminal({
        ...terminal,
        binding: {
          ...binding,
          runtimeSessionId: "runtime-terminal-other",
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const secondThread = await restarted.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const secondBinding = runtimeChatBinding({
      runtimeSessionId: "runtime-terminal-2",
    });
    await restarted.beginRuntimeChat({
      threadId: secondThread.id,
      responseId: "response-runtime-terminal-2",
      userContent: "event reuse",
      binding: secondBinding,
    });
    await expect(
      restarted.reconcileRuntimeChatTerminal({
        ...terminal,
        binding: secondBinding,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("records unavailable attempts without inventing measured Usage", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    for (const [index, usage] of [
      { source: "unavailable" as const },
      { source: "cli_reported" as const, totalTokens: 42 },
    ].entries()) {
      const thread = await store.createThread({
        projectId: project.id,
        mode: "chat",
      });
      const binding = runtimeChatBinding({
        runtimeSessionId: `runtime-usage-${index}`,
      });
      await store.beginRuntimeChat({
        threadId: thread.id,
        responseId: `response-runtime-usage-${index}`,
        userContent: `usage ${index}`,
        binding,
      });
      await expect(
        store.reconcileRuntimeChatTerminal({
          schemaVersion: 1,
          binding,
          outboxEventId: `outbox-runtime-usage-${index}`,
          terminalSessionVersion: 2,
          terminal: {
            schemaVersion: 1,
            state: "completed",
            sanitizedFinalText: `usage result ${index}`,
            usage,
          },
        }),
      ).resolves.toMatchObject({
        replayed: false,
        assistantMessage: {
          runtimeChat: { terminal: { usageRecorded: true } },
        },
        usage: {
          source: "unavailable",
        },
      });
    }
    const entries = (await store.snapshot()).usageEntries;
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.source === "unavailable")).toBe(true);
    expect(
      entries.every(
        (entry) =>
          entry.inputTokens === undefined &&
          entry.outputTokens === undefined &&
          entry.totalTokens === undefined &&
          entry.estimatedCostUsd === undefined,
      ),
    ).toBe(true);
    expect(summarizeUsage(entries)).toMatchObject({
      requests: 2,
      measuredRequests: 0,
      unavailableRequests: 2,
      totalTokens: 0,
    });
  });

  it.each([
    ["failed", "응답을 생성하지 못했습니다."],
    ["cancelled", "응답 생성을 중지했습니다."],
    ["interrupted", "서버 재시작으로 응답 생성이 중단되었습니다."],
  ] as const)("stores a safe %s Runtime Chat terminal", async (state, safeText) => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    const binding = runtimeChatBinding({
      runtimeSessionId: `runtime-safe-${state}`,
    });
    await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: `response-runtime-safe-${state}`,
      userContent: `safe ${state}`,
      binding,
    });
    const result = await store.reconcileRuntimeChatTerminal({
      schemaVersion: 1,
      binding,
      outboxEventId: `outbox-runtime-safe-${state}`,
      terminalSessionVersion: 3,
      terminal:
        state === "failed"
          ? {
              schemaVersion: 1,
              state,
              failureCode: "f".repeat(160),
              usage: { source: "unavailable" },
            }
          : {
              schemaVersion: 1,
              state,
              usage: { source: "unavailable" },
            },
    });
    expect(result.assistantMessage).toMatchObject({
      status: "failed",
      content: safeText,
      error: safeText,
      runtimeChat: { terminal: { state } },
    });
    expect(JSON.stringify(result)).not.toContain("raw provider failure");
  });

  it("protects active Runtime Chat bindings and anonymizes terminal Usage on thread deletion", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const target = await store.createProject({ name: "Runtime target" });
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
      temporary: true,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const binding = runtimeChatBinding({
      runtimeSessionId: "runtime-delete-1",
    });
    const started = await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "response-runtime-delete-1",
      userContent: "삭제 보호",
      binding,
    });

    await expect(
      store.updateThread(thread.id, { status: "archived" }),
    ).resolves.toMatchObject({ status: "archived" });
    expect(
      (await store.getMessage(started.assistantMessage.id))?.runtimeChat,
    ).toEqual(started.assistantMessage.runtimeChat);
    await store.updateThread(thread.id, { status: "active" });
    await expect(
      store.updateThread(thread.id, { projectId: target.id }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(store.deleteThread(thread.id)).rejects.toBeInstanceOf(
      StoreConflictError,
    );
    await expect(
      store.deleteMessage(started.assistantMessage.id),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.purgeExpiredTemporaryThreads("2026-07-18T00:00:00.000Z"),
    ).resolves.toEqual([]);

    await store.reconcileRuntimeChatTerminal({
      schemaVersion: 1,
      binding,
      outboxEventId: "outbox-runtime-delete-1",
      terminalSessionVersion: 4,
      terminal: {
        schemaVersion: 1,
        state: "completed",
        sanitizedFinalText: "삭제 전 완료",
        usage: {
          source: "cli_reported",
          inputTokens: 4,
          outputTokens: 2,
          totalTokens: 6,
        },
      },
    });
    await store.deleteThread(thread.id);
    const snapshot = await store.snapshot();
    expect(snapshot.messages.some((message) => message.threadId === thread.id)).toBe(
      false,
    );
    expect(snapshot.usageEntries).toHaveLength(1);
    expect(snapshot.usageEntries[0]).not.toHaveProperty("threadId");
    expect(snapshot.usageEntries[0]).not.toHaveProperty("runtimeChat");
  });

  it("does not recreate stale Host bindings when a completed Runtime Chat is exported and imported", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
      title: "Portable runtime history",
    });
    const binding = runtimeChatBinding({
      runtimeSessionId: "runtime-export-1",
    });
    await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "response-runtime-export-1",
      userContent: "내보내기",
      binding,
    });
    await store.reconcileRuntimeChatTerminal({
      schemaVersion: 1,
      binding,
      outboxEventId: "outbox-runtime-export-1",
      terminalSessionVersion: 5,
      terminal: {
        schemaVersion: 1,
        state: "completed",
        sanitizedFinalText: "내보낼 결과",
        usage: { source: "unavailable" },
      },
    });

    const bundle = await store.exportThread(thread.id);
    const imported = await store.importBundle(prepareImport(bundle).bundle);
    const snapshot = await store.snapshot();
    const importedThreadIds = new Set(
      snapshot.threads
        .filter((candidate) => candidate.projectId === imported.project.id)
        .map((candidate) => candidate.id),
    );
    const importedMessages = snapshot.messages.filter((message) =>
      importedThreadIds.has(message.threadId),
    );
    expect(importedMessages).toHaveLength(2);
    expect(importedMessages.every((message) => message.runtimeChat === undefined)).toBe(
      true,
    );
  });

  it("fails closed on an unknown Runtime Chat binding schema after restart", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "response-runtime-corrupt-1",
      userContent: "corrupt test",
      binding: runtimeChatBinding({
        runtimeSessionId: "runtime-corrupt-1",
      }),
    });
    const raw = JSON.parse(await readFile(store.filePath, "utf8")) as {
      messages: Array<{ role: string; runtimeChat?: { schemaVersion: number } }>;
    };
    raw.messages.find((message) => message.role === "assistant")!.runtimeChat!.schemaVersion =
      2;
    await writeFile(store.filePath, JSON.stringify(raw), "utf8");
    const source = await readFile(store.filePath, "utf8");

    const restarted = new AriJsonStore({
      dataDir: path.dirname(store.filePath),
    });
    await expect(restarted.initialize()).rejects.toBeInstanceOf(
      StoreCorruptError,
    );
    expect(await readFile(store.filePath, "utf8")).toBe(source);
  });

  it("fails closed on unsupported persisted Usage fields after restart", async () => {
    const store = await createStore();
    await store.appendUsage({
      provider: "codex",
      model: "gpt-safe",
      source: "unavailable",
      costSource: "unavailable",
    });
    const raw = JSON.parse(await readFile(store.filePath, "utf8")) as {
      usageEntries: Array<Record<string, unknown>>;
    };
    raw.usageEntries[0].prompt = "must-not-load";
    await writeFile(store.filePath, JSON.stringify(raw), "utf8");
    const source = await readFile(store.filePath, "utf8");

    const restarted = new AriJsonStore({
      dataDir: path.dirname(store.filePath),
    });
    await expect(restarted.initialize()).rejects.toBeInstanceOf(
      StoreCorruptError,
    );
    expect(await readFile(store.filePath, "utf8")).toBe(source);
  });
});

describe("AriRuntime reliability", () => {
  it("performs restart recovery once across concurrent initialize calls", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project.id, mode: "work" });
    const run = await store.createRun({
      projectId: project.id,
      threadId: thread.id,
      objective: "Recover once",
      status: "running",
    });
    const runtime = new AriRuntime({ store, gateway: new ProviderGateway([]) });

    await Promise.all([runtime.initialize(), runtime.initialize(), runtime.initialize()]);
    await runtime.initialize();

    expect((await store.getRun(run.id))?.status).toBe("interrupted");
    expect(await store.listRunEvents(run.id)).toHaveLength(1);
  });

  it("keeps bootstrap status checks probe-free and persists explicit diagnostics safely", async () => {
    const store = await createStore();
    const provider = new DiagnosticProvider();
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([provider]),
    });

    const beforeDiagnostics = await runtime.providerStatuses();
    expect(provider.probeCalls).toBe(0);
    expect(beforeDiagnostics[0]).toMatchObject({
      id: "diagnostic",
      configured: true,
      available: true,
      status: "degraded",
    });
    expect(beforeDiagnostics[0].checkedAt).toBeUndefined();

    const diagnosed = await runtime.diagnoseProviders();
    expect(provider.probeCalls).toBe(1);
    expect(diagnosed[0]).toMatchObject({
      id: "diagnostic",
      available: false,
      status: "unavailable",
    });
    expect(diagnosed[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(diagnosed[0].checkedAt).toBeDefined();
    expect(diagnosed[0].detail).not.toContain(DiagnosticProvider.secret);
    expect(diagnosed[0].detail).toContain("[redacted]");

    const afterDiagnostics = await runtime.providerStatuses();
    expect(provider.probeCalls).toBe(1);
    expect(afterDiagnostics[0]).toMatchObject({
      status: "unavailable",
      checkedAt: diagnosed[0].checkedAt,
      latencyMs: diagnosed[0].latencyMs,
    });
    expect((await store.snapshot()).providerStatuses[0].detail).not.toContain(
      DiagnosticProvider.secret,
    );
  });

  it("summarizes total tokens and usage by provider", () => {
    const entries: UsageEntry[] = [
      usageEntry("openai", 100, 30, 0.02),
      usageEntry("local", 50, 10, 0),
      usageEntry("openai", 20, 5, 0.01),
    ];

    const summary = summarizeUsage(entries);

    expect(summary).toMatchObject({
      requests: 3,
      measuredRequests: 3,
      unavailableRequests: 0,
      costMeasuredRequests: 2,
      costUnavailableRequests: 1,
      inputTokens: 170,
      outputTokens: 45,
      totalTokens: 215,
    });
    expect(summary.estimatedCostUsd).toBeCloseTo(0.03);
    expect(summary.costSources).toEqual([
      "configured_estimate",
      "unavailable",
    ]);
    expect(summary.estimates).toEqual([
      {
        kind: "cost",
        method: "test_configured_rate",
        confidence: "medium",
        requests: 2,
      },
      {
        kind: "tokens",
        method: "test_character_heuristic",
        confidence: "low",
        requests: 3,
      },
    ]);
    expect(summary.byProvider).toEqual([
      {
        provider: "local",
        requests: 1,
        measuredRequests: 1,
        unavailableRequests: 0,
        costMeasuredRequests: 0,
        costUnavailableRequests: 1,
        totalTokens: 60,
        estimatedCostUsd: 0,
      },
      {
        provider: "openai",
        requests: 2,
        measuredRequests: 2,
        unavailableRequests: 0,
        costMeasuredRequests: 2,
        costUnavailableRequests: 0,
        totalTokens: 155,
        estimatedCostUsd: 0.03,
      },
    ]);
  });

  it("does not present usage without provenance as a measured zero", () => {
    const legacy = usageEntry("legacy", 10, 4, 0);
    delete legacy.source;
    expect(summarizeUsage([legacy])).toMatchObject({
      requests: 1,
      measuredRequests: 0,
      unavailableRequests: 1,
      costMeasuredRequests: 0,
      costUnavailableRequests: 1,
      totalTokens: 0,
      sources: ["unavailable"],
    });
  });

  it("fails malformed Usage provenance closed in summaries", () => {
    const malformed = usageEntry("malformed", 10, 4, 0);
    malformed.source = "cli_reported";
    delete malformed.totalTokens;
    malformed.agentRole = { unsafe: true } as never;

    expect(summarizeUsage([malformed])).toMatchObject({
      requests: 1,
      measuredRequests: 0,
      unavailableRequests: 1,
      sources: ["unavailable"],
      byAgent: [
        {
          agentRole: "unknown",
          requests: 1,
          measuredRequests: 0,
        },
      ],
    });
  });

  it("rejects invalid new Usage provenance while preserving actual reported zero", async () => {
    const store = await createStore();
    await expect(
      store.appendUsage({
        provider: "codex",
        model: "reported-zero",
        source: "unavailable",
        costSource: "unavailable",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    await expect(
      store.appendUsage({
        provider: "codex",
        model: "partial",
        source: "cli_reported",
        costSource: "unavailable",
        inputTokens: 1,
        outputTokens: 1,
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    await expect(
      store.appendUsage({
        provider: "codex",
        model: "unqualified-estimate",
        source: "estimated",
        costSource: "configured_estimate",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        estimatedCostUsd: 0,
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    await expect(
      store.appendUsage({
        provider: "codex",
        model: "forged-envelope",
        source: "cli_reported",
        costSource: "unavailable",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        id: "caller-controlled-id",
        createdAt: "2000-01-01T00:00:00.000Z",
        prompt: "must-not-persist",
      } as never),
    ).rejects.toBeInstanceOf(StoreValidationError);
    expect(await store.listUsage()).toHaveLength(0);

    const reportedZero = await store.appendUsage({
      provider: "codex",
      model: "reported-zero",
      source: "cli_reported",
      costSource: "unavailable",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(reportedZero).toMatchObject({
      source: "cli_reported",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(summarizeUsage([reportedZero])).toMatchObject({
      measuredRequests: 1,
      unavailableRequests: 0,
      totalTokens: 0,
      sources: ["cli_reported"],
    });
  });
});

describe("AriJsonStore lifecycle CAS", () => {
  it("applies Project updatedAt CAS atomically while preserving legacy calls", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const disposable = await store.createProject({ name: "Disposable" });

    const contenders = await Promise.allSettled([
      store.updateProject(project.id, { name: "First winner" }, {
        expectedUpdatedAt: project.updatedAt,
      }),
      store.updateProject(project.id, { name: "Second winner" }, {
        expectedUpdatedAt: project.updatedAt,
      }),
    ]);
    expect(contenders.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(contenders.filter((result) => result.status === "rejected")).toHaveLength(1);

    const current = await store.getProject(project.id);
    expect(current?.updatedAt).not.toBe(project.updatedAt);
    await expect(
      store.deleteProject(project.id, { expectedUpdatedAt: project.updatedAt }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await store.getProject(project.id)).toBeDefined();

    await expect(
      store.deleteProject(disposable.id, { expectedUpdatedAt: disposable.updatedAt }),
    ).resolves.toBeUndefined();
    await expect(store.updateProject(project.id, { description: "legacy" }))
      .resolves.toMatchObject({ description: "legacy" });
  });

  it("checks Thread and target Project CAS in the same move mutation", async () => {
    const store = await createStore();
    const [source] = await store.listProjects();
    const target = await store.createProject({ name: "Target" });
    const thread = await store.createThread({ projectId: source.id, mode: "chat" });
    const changedTarget = await store.updateProject(
      target.id,
      { description: "changed concurrently" },
      { expectedUpdatedAt: target.updatedAt },
    );

    await expect(
      store.updateThread(
        thread.id,
        { projectId: target.id },
        {
          expectedUpdatedAt: thread.updatedAt,
          targetProjectExpectedUpdatedAt: target.updatedAt,
        },
      ),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect((await store.getThread(thread.id))?.projectId).toBe(source.id);

    await expect(
      store.updateThread(
        thread.id,
        { projectId: target.id },
        { expectedUpdatedAt: thread.updatedAt },
      ),
    ).rejects.toBeInstanceOf(StoreValidationError);

    const moved = await store.updateThread(
      thread.id,
      { projectId: target.id },
      {
        expectedUpdatedAt: thread.updatedAt,
        targetProjectExpectedUpdatedAt: changedTarget.updatedAt,
      },
    );
    expect(moved.projectId).toBe(target.id);
    expect(moved.updatedAt).not.toBe(thread.updatedAt);
    await expect(
      store.deleteThread(thread.id, { expectedUpdatedAt: thread.updatedAt }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(await store.getThread(thread.id)).toBeDefined();
  });

  it("closes and purges temporary Threads with a single-mutation CAS", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const closeCandidate = await store.createThread({
      projectId: project.id,
      mode: "chat",
      temporary: true,
    });
    const changed = await store.updateThread(
      closeCandidate.id,
      { title: "Changed" },
      { expectedUpdatedAt: closeCandidate.updatedAt },
    );
    await expect(
      store.closeTemporaryThread(closeCandidate.id, {
        expectedUpdatedAt: closeCandidate.updatedAt,
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.closeTemporaryThread(closeCandidate.id, {
        expectedUpdatedAt: changed.updatedAt,
      }),
    ).resolves.toBeUndefined();

    const first = await store.createThread({
      projectId: project.id,
      mode: "chat",
      temporary: true,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const second = await store.createThread({
      projectId: project.id,
      mode: "chat",
      temporary: true,
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const firstChanged = await store.updateThread(
      first.id,
      { title: "New title" },
      { expectedUpdatedAt: first.updatedAt },
    );

    await expect(
      store.purgeExpiredTemporaryThread(first.id, {
        expectedUpdatedAt: first.updatedAt,
        now: "2026-08-05T00:00:00.000Z",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await expect(
      store.purgeExpiredTemporaryThread(second.id, {
        expectedUpdatedAt: second.updatedAt,
        now: "2026-08-05T00:00:00.000Z",
      }),
    ).resolves.toBe(true);
    expect(await store.getThread(first.id)).toBeDefined();
    expect(await store.getThread(second.id)).toBeUndefined();
    await expect(
      store.purgeExpiredTemporaryThread(first.id, {
        expectedUpdatedAt: firstChanged.updatedAt,
        now: "2026-08-05T00:00:00.000Z",
      }),
    ).resolves.toBe(true);
  });

  it("binds a workspace with Project CAS and exact operation replay", async () => {
    const store = await createStore();
    const [project] = await store.listProjects();
    const operationId = "workspace-bind-operation-1";
    const firstInput = workspaceBinding(project.id, "caller-random-id", "C:\\workspace\\one");
    const first = await store.bindProjectWorkspace({
      binding: firstInput,
      replace: false,
      cas: {
        expectedProjectUpdatedAt: project.updatedAt,
        operationId,
      },
    });
    expect(first.id).toBe(workspaceBindingIdForOperation(operationId));
    expect(first.id).not.toBe(firstInput.id);
    const afterFirst = await store.getProject(project.id);
    expect(afterFirst?.updatedAt).not.toBe(project.updatedAt);
    const eventCount = (await store.snapshot()).registryEvents.length;
    const restarted = new AriJsonStore({ dataDir: path.dirname(store.filePath) });
    await restarted.initialize();

    await expect(
      restarted.bindProjectWorkspace({
        binding: {
          ...firstInput,
          createdAt: "2026-08-05T01:00:00.000Z",
          updatedAt: "2026-08-05T01:00:00.000Z",
        },
        replace: false,
        cas: {
          expectedProjectUpdatedAt: project.updatedAt,
          operationId,
        },
      }),
    ).resolves.toEqual(first);
    expect((await restarted.snapshot()).registryEvents).toHaveLength(eventCount);
    expect((await restarted.getProject(project.id))?.updatedAt).toBe(afterFirst?.updatedAt);

    await expect(
      store.bindProjectWorkspace({
        binding: { ...firstInput, rootPath: "C:\\workspace\\other" },
        replace: true,
        cas: {
          expectedProjectUpdatedAt: afterFirst!.updatedAt,
          operationId,
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);

    const replacementInput = workspaceBinding(
      project.id,
      "caller-random-id-2",
      "C:\\workspace\\two",
    );
    await expect(
      store.bindProjectWorkspace({
        binding: replacementInput,
        replace: true,
        cas: {
          expectedProjectUpdatedAt: project.updatedAt,
          operationId: "workspace-bind-operation-2",
        },
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect((await store.registrySnapshot()).workspaceBindings).toHaveLength(1);

    const replacement = await store.bindProjectWorkspace({
      binding: replacementInput,
      replace: true,
      cas: {
        expectedProjectUpdatedAt: afterFirst!.updatedAt,
        operationId: "workspace-bind-operation-2",
      },
    });
    const registry = await store.registrySnapshot();
    expect(replacement.id).toBe(
      workspaceBindingIdForOperation("workspace-bind-operation-2"),
    );
    expect(registry.workspaceBindings).toHaveLength(2);
    expect(registry.workspaceBindings.find((item) => item.id === first.id))
      .toMatchObject({ enabled: false, revision: 2 });
  });
});

class DiagnosticProvider implements ModelProvider {
  static readonly secret = "sk-test-diagnostic-secret-123456";
  readonly descriptor: ProviderDescriptor = {
    id: "diagnostic",
    label: "Diagnostic provider",
    model: "diagnostic-model",
    remote: true,
    costClass: 1,
    maxSensitivity: "confidential",
    capabilities: new Set(["text"]),
    roles: new Set(["main"]),
    qualityByRole: { main: 1 },
  };
  probeCalls = 0;

  async readiness(options: ReadinessOptions = {}): Promise<ProviderReadiness> {
    if (!options.probe) {
      return { id: this.descriptor.id, configured: true, ready: true };
    }
    this.probeCalls += 1;
    return {
      id: this.descriptor.id,
      configured: true,
      ready: false,
      reason: `Probe rejected Bearer ${DiagnosticProvider.secret}`,
    };
  }

  async complete(_request: CompleteRequest): Promise<ModelResponse> {
    throw new Error("Diagnostic provider completion is not used by this test.");
  }
}

function usageEntry(
  provider: string,
  inputTokens: number,
  outputTokens: number,
  estimatedCostUsd: number,
): UsageEntry {
  return {
    id: crypto.randomUUID(),
    provider,
    model: `${provider}-model`,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(estimatedCostUsd > 0 ? { estimatedCostUsd } : {}),
    source: "estimated",
    usageEstimate: {
      method: "test_character_heuristic",
      confidence: "low",
    },
    costSource: estimatedCostUsd > 0 ? "configured_estimate" : "unavailable",
    ...(estimatedCostUsd > 0
      ? {
          costEstimate: {
            method: "test_configured_rate",
            confidence: "medium" as const,
          },
        }
      : {}),
    createdAt: new Date().toISOString(),
  };
}

function runtimeChatBinding(
  overrides: Partial<
    Extract<RuntimeChatExecutionBinding, { schemaVersion: 1 }>
  > = {},
): Extract<RuntimeChatExecutionBinding, { schemaVersion: 1 }> {
  return {
    schemaVersion: 1,
    runtimeSessionId: "runtime-chat-session-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-codex",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-terra",
    modelProfileRevision: 3,
    workspaceBindingId: "workspace-binding-runtime",
    permissionPolicyId: "permission-policy-read-only",
    permissionPolicyHash: "a".repeat(64),
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    promptHash: "b".repeat(64),
    promptByteCount: 128,
    ...overrides,
  };
}

function workspaceBinding(
  projectId: string,
  id: string,
  rootPath: string,
): WorkspaceBinding {
  const now = "2026-08-05T00:00:00.000Z";
  return {
    schemaVersion: 1,
    id,
    revision: 1,
    displayName: "Test workspace",
    enabled: true,
    managedBy: "user",
    projectId,
    kind: "linked-folder",
    rootPath,
    access: "read",
    status: "ready",
    createdAt: now,
    updatedAt: now,
  };
}

async function createLegacyV1Store() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-store-v1-"));
  tempDirs.push(directory);
  const filePath = path.join(directory, "ari.json");
  const now = "2026-07-14T00:00:00.000Z";
  const source = JSON.stringify({
    version: 1,
    projects: [
      {
        id: "project-v1",
        name: "Legacy",
        description: "",
        instructions: "",
        sensitivity: "internal",
        createdAt: now,
        updatedAt: now,
      },
    ],
    threads: [
      {
        id: "thread-v1",
        projectId: "project-v1",
        title: "Legacy chat",
        mode: "chat",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [],
    runs: [],
    runTasks: [],
    runEvents: [],
    usageEntries: [],
    providerStatuses: [],
  });
  await writeFile(filePath, source, "utf8");
  return { directory, filePath, source };
}

async function createLegacyV2Store() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-store-v2-"));
  tempDirs.push(directory);
  const filePath = path.join(directory, "ari.json");
  const now = "2026-07-14T00:00:00.000Z";
  const source = JSON.stringify({
    version: 2,
    projects: [
      {
        id: "project-v2",
        name: "Legacy v2",
        description: "",
        instructions: "",
        sensitivity: "internal",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
    ],
    threads: [
      {
        id: "thread-v2",
        projectId: "project-v2",
        title: "Legacy work",
        mode: "work",
        status: "active",
        temporary: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [],
    runs: [
      {
        id: "run-v2",
        projectId: "project-v2",
        threadId: "thread-v2",
        mode: "work",
        sensitivity: "internal",
        objective: "Legacy objective",
        status: "completed",
        provider: "demo",
        model: "demo-model",
        approvalRequired: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    runTasks: [],
    runEvents: [],
    usageEntries: [],
    providerStatuses: [],
    settings: structuredClone(DEFAULT_ARI_SETTINGS),
  });
  await writeFile(filePath, source, "utf8");
  return { directory, filePath, source };
}
