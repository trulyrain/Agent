import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  AriStoreData,
  RuntimeChatExecutionBinding,
} from "@/core/types";
import {
  AriJsonStore,
  StoreCorruptError as StoreExportedCorruptError,
} from "./store";
import {
  StoreCorruptError,
  validateAriStoreData,
} from "./store-validator";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("Ari Store pure validator parity", () => {
  it("exports the same corruption error class and accepts a live Store snapshot", async () => {
    const store = await temporaryStore();
    const snapshot = await store.snapshot();

    expect(StoreExportedCorruptError).toBe(StoreCorruptError);
    expect(() => validateAriStoreData(structuredClone(snapshot))).not.toThrow();
  });

  it.each([
    {
      label: "settings validation",
      mutate: (data: AriStoreData) => {
        (data.settings as { theme: string }).theme = "invalid-theme";
      },
      message: "Ari theme setting is invalid.",
    },
    {
      label: "registry reference validation",
      mutate: (data: AriStoreData) => {
        data.providerConnections.push(
          {} as AriStoreData["providerConnections"][number],
        );
      },
      message: undefined,
    },
  ])("keeps $label identical for direct and disk-backed validation", async ({
    mutate,
    message,
  }) => {
    const store = await temporaryStore();
    const candidate = structuredClone(await store.snapshot());
    mutate(candidate);

    const direct = captureSyncError(() => validateAriStoreData(candidate));
    await writeFile(store.filePath, JSON.stringify(candidate), "utf8");
    const disk = await captureAsyncError(
      new AriJsonStore({
        filePath: store.filePath,
        registryEnvironment: {},
      }).snapshot(),
    );

    expect(direct).toBeInstanceOf(StoreCorruptError);
    expect(disk).toBeInstanceOf(StoreCorruptError);
    if (message) {
      expect(direct.message).toBe(message);
    } else {
      expect(direct.message).toMatch(/^Ari registry data is invalid:/);
    }
    expect(disk.message).toBe(direct.message);
  });

  it("keeps Runtime Chat terminal usage proof identical for direct and Store loads", async () => {
    const store = await temporaryStore();
    const [project] = await store.listProjects();
    const thread = await store.createThread({
      projectId: project.id,
      mode: "chat",
    });
    await store.beginRuntimeChat({
      threadId: thread.id,
      responseId: "validator-response-1",
      userContent: "validator parity",
      binding: runtimeChatBinding(),
    });
    const candidate = structuredClone(await store.snapshot());
    const response = candidate.messages.find(
      (message) => message.runtimeChat?.messageKind === "response",
    );
    if (!response?.runtimeChat) {
      throw new Error("Expected a Runtime Chat response.");
    }
    response.status = "completed";
    response.content = "validated response";
    response.runtimeChat.terminal = {
      schemaVersion: 1,
      outboxEventId: "validator-terminal-event-1",
      terminalSessionVersion: 2,
      state: "completed",
      usage: { source: "unavailable" },
      usageRecorded: true,
    };

    const direct = captureSyncError(() => validateAriStoreData(candidate));
    await writeFile(store.filePath, JSON.stringify(candidate), "utf8");
    const disk = await captureAsyncError(
      new AriJsonStore({
        filePath: store.filePath,
        registryEnvironment: {},
      }).snapshot(),
    );

    expect(direct).toBeInstanceOf(StoreCorruptError);
    expect(disk).toBeInstanceOf(StoreCorruptError);
    expect(direct.message).toBe(
      "Runtime Chat terminal usage binding is inconsistent.",
    );
    expect(disk.message).toBe(direct.message);
  });
});

async function temporaryStore(): Promise<AriJsonStore> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-store-validator-"),
  );
  temporaryDirectories.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    defaultProjectName: "Validator workspace",
    registryEnvironment: {},
  });
  await store.initialize();
  return store;
}

function runtimeChatBinding(): Extract<
  RuntimeChatExecutionBinding,
  { schemaVersion: 1 }
> {
  return {
    schemaVersion: 1,
    runtimeSessionId: "validator-runtime-session-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "validator-runtime-profile",
    runtimeProfileRevision: 1,
    modelProfileId: "validator-model-profile",
    modelProfileRevision: 1,
    workspaceBindingId: "validator-workspace-binding",
    permissionPolicyId: "validator-read-only-policy",
    permissionPolicyHash: "a".repeat(64),
    providerId: "validator-provider",
    requestedModel: "validator-model",
    resolvedModel: "validator-model",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash: "b".repeat(64),
    promptByteCount: 16,
  };
}

function captureSyncError(operation: () => void): Error {
  try {
    operation();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected validation to fail.");
}

async function captureAsyncError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected Store validation to fail.");
}
