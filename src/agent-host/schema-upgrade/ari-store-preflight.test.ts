import { createHash } from "node:crypto";
import {
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ARI_STORE_PREFLIGHT_MAX_BYTES,
  AriStorePreflightError,
  inspectAriStoreForV4Migration,
  preflightAriStoreForV4Migration,
} from "./ari-store-preflight";

const temporaryDirectories: string[] = [];
const CONTENT_CANARY = "private migration content canary";
const CREDENTIAL_CANARY = "credential-canary-must-not-escape";

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("Ari Store v4 migration preflight", () => {
  it("rejects a hard-linked Store source without writing through either alias", async () => {
    const { directory, filePath } = await writeFixture(storeFixture([]));
    const aliasPath = path.join(directory, "ari-alias.json");
    await link(filePath, aliasPath);
    const before = await directorySnapshot(directory);

    await expect(
      inspectAriStoreForV4Migration(filePath),
    ).rejects.toMatchObject({ code: "source_unavailable" });
    await expect(
      inspectAriStoreForV4Migration(aliasPath),
    ).rejects.toMatchObject({ code: "source_unavailable" });
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("returns only a stable file identity and pending Runtime Chat count", async () => {
    const { directory, filePath, source } = await writeFixture(
      storeFixture(pendingPair()),
    );
    const before = await directorySnapshot(directory);

    const snapshot = await inspectAriStoreForV4Migration(filePath);

    expect(snapshot).toEqual({
      schemaVersion: 1,
      sourceVersion: 4,
      identity: {
        byteCount: Buffer.byteLength(source),
        sha256: digest(source),
      },
      pendingRuntimeChatCount: 1,
    });
    const publicResult = JSON.stringify(snapshot);
    expect(publicResult).not.toContain(CONTENT_CANARY);
    expect(publicResult).not.toContain(CREDENTIAL_CANARY);
    expect(publicResult).not.toContain("runtime-session-preflight-1");
    expect(publicResult).not.toContain(filePath);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("fails closed on pending Runtime Chat without writing any file", async () => {
    const { directory, filePath } = await writeFixture(
      storeFixture(pendingPair()),
    );
    const before = await directorySnapshot(directory);

    await expect(preflightAriStoreForV4Migration(filePath)).rejects.toMatchObject({
      name: "AriStorePreflightError",
      code: "pending_runtime_chat",
      message: "Pending Runtime Chat responses must be settled before migration.",
    });
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("accepts a terminal Runtime Chat pair and leaves the source byte-identical", async () => {
    const pair = pendingPair();
    const response = pair[1];
    response.status = "completed";
    response.content = "safe terminal response";
    response.runtimeChat.terminal = {
      schemaVersion: 1,
      outboxEventId: "runtime-terminal-event-1",
      terminalSessionVersion: 4,
      state: "completed",
      usage: { source: "unavailable" },
      usageRecorded: true,
    };
    const { directory, filePath, source } = await writeFixture(
      storeFixture(pair),
    );
    const before = await directorySnapshot(directory);

    await expect(preflightAriStoreForV4Migration(filePath)).resolves.toEqual({
      schemaVersion: 1,
      sourceVersion: 4,
      identity: {
        byteCount: Buffer.byteLength(source),
        sha256: digest(source),
      },
      pendingRuntimeChatCount: 0,
    });
    expect(await readFile(filePath, "utf8")).toBe(source);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it.each([
    ["malformed JSON", "{not-json", "malformed_json"],
    [
      "future schema",
      JSON.stringify({ ...storeFixture([]), version: 5 }),
      "unsupported_version",
    ],
    [
      "missing collection",
      JSON.stringify(withoutKey(storeFixture([]), "agentSessions")),
      "invalid_store",
    ],
    ["invalid Store settings", JSON.stringify({ ...storeFixture([]), settings: {} }), "invalid_store"],
  ])("rejects %s with a static safe error and zero writes", async (
    _label,
    source,
    code,
  ) => {
    const { directory, filePath } = await writeFixtureSource(source);
    const before = await directorySnapshot(directory);

    const error = await capturedError(
      inspectAriStoreForV4Migration(filePath),
    );
    expect(error).toBeInstanceOf(AriStorePreflightError);
    expect(error).toMatchObject({ code });
    expect(error.message).not.toContain(filePath);
    expect(error.message).not.toContain(CONTENT_CANARY);
    expect(error.message).not.toContain(CREDENTIAL_CANARY);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("rejects a malformed Runtime Chat pair without exposing its identifiers or content", async () => {
    const pair = pendingPair();
    pair[1].runtimeChat.counterpartMessageId = "wrong-private-message-id";
    pair[1].content = `${CONTENT_CANARY} ${CREDENTIAL_CANARY}`;
    const { directory, filePath } = await writeFixture(storeFixture(pair));
    const before = await directorySnapshot(directory);

    const error = await capturedError(
      inspectAriStoreForV4Migration(filePath),
    );
    expect(error).toMatchObject({ code: "invalid_store" });
    expect(error.message).not.toContain("wrong-private-message-id");
    expect(error.message).not.toContain(CONTENT_CANARY);
    expect(error.message).not.toContain(CREDENTIAL_CANARY);
    expect(error.message).not.toContain(filePath);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("rejects invalid UTF-8 and does not create a repair or backup file", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "ari.json");
    await writeFile(filePath, Buffer.from([0x7b, 0xff, 0x7d]));
    const before = await directorySnapshot(directory);

    await expect(inspectAriStoreForV4Migration(filePath)).rejects.toMatchObject({
      code: "invalid_utf8",
    });
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("rejects a source over the bounded limit from metadata without modifying it", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "ari.json");
    await writeFile(filePath, "{");
    await truncate(filePath, ARI_STORE_PREFLIGHT_MAX_BYTES + 1);
    const before = await directorySnapshot(directory);

    await expect(inspectAriStoreForV4Migration(filePath)).rejects.toMatchObject({
      code: "source_too_large",
    });
    expect(await directorySnapshot(directory)).toEqual(before);
  });
});

function storeFixture(messages: unknown[]) {
  const hasMessages = messages.length > 0;
  const terminalResponse = messages.find(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      "runtimeChat" in message &&
      typeof message.runtimeChat === "object" &&
      message.runtimeChat !== null &&
      "terminal" in message.runtimeChat,
  ) as RuntimeChatFixtureMessage | undefined;
  return {
    version: 4,
    projects: hasMessages
      ? [
          {
            id: "project-preflight-1",
            name: "Preflight",
            sensitivity: "internal",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ]
      : [],
    threads: hasMessages
      ? [
          {
            id: "thread-preflight-1",
            projectId: "project-preflight-1",
            title: "Preflight",
            mode: "chat",
            status: "active",
            temporary: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ]
      : [],
    messages,
    runs: [],
    runTasks: [],
    runEvents: [],
    usageEntries: terminalResponse
      ? [
          {
            id: "usage-preflight-1",
            provider: terminalResponse.provider,
            model: terminalResponse.model,
            threadId: terminalResponse.threadId,
            source: "unavailable",
            costSource: "unavailable",
            createdAt: "2026-01-01T00:00:01.000Z",
            runtimeChat: {
              schemaVersion: 1,
              responseId: terminalResponse.runtimeChat.responseId,
              runtimeSessionId:
                terminalResponse.runtimeChat.execution.runtimeSessionId,
              generation: terminalResponse.runtimeChat.execution.generation,
              assistantMessageId: terminalResponse.id,
            },
          },
        ]
      : [],
    providerStatuses: [],
    providerConnections: [],
    forgeConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [],
    agentSessions: [],
    workspaceBindings: [],
    registryEvents: [],
    settings: {
      theme: "system",
      language: "ko-KR",
      timezone: "Asia/Seoul",
      accessibility: {
        reducedMotion: false,
        highContrast: false,
        fontScale: "normal",
      },
      routing: { profile: "auto", localOnly: false },
      usage: { monthlyCostWarningUsd: 0 },
      dataControls: { temporaryChatRetentionHours: 24 },
    },
  };
}

interface RuntimeChatFixtureMessage {
  id: string;
  threadId: string;
  role: string;
  content: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  provider?: string;
  model?: string;
  runtimeChat: {
    schemaVersion: number;
    responseId: string;
    messageKind: string;
    counterpartMessageId: string;
    execution: Record<string, string | number>;
    terminal?: Record<string, unknown>;
  };
}

function pendingPair(): RuntimeChatFixtureMessage[] {
  const execution = {
    schemaVersion: 1,
    runtimeSessionId: "runtime-session-preflight-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-preflight-1",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-preflight-1",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-binding-preflight-1",
    permissionPolicyId: "permission-policy-preflight-1",
    permissionPolicyHash: digest("permission-policy"),
    providerId: "runtime-profile-preflight-1",
    requestedModel: "gpt-test-model",
    resolvedModel: "gpt-test-model",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash: digest("prompt"),
    promptByteCount: 6,
  };
  return [
    {
      id: "request-message-preflight-1",
      threadId: "thread-preflight-1",
      role: "user",
      content: `${CONTENT_CANARY} ${CREDENTIAL_CANARY}`,
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      runtimeChat: {
        schemaVersion: 1,
        responseId: "response-preflight-1",
        messageKind: "request",
        counterpartMessageId: "response-message-preflight-1",
        execution: { ...execution },
      },
    },
    {
      id: "response-message-preflight-1",
      threadId: "thread-preflight-1",
      role: "assistant",
      content: "",
      status: "pending",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      provider: execution.providerId,
      model: execution.resolvedModel,
      runtimeChat: {
        schemaVersion: 1,
        responseId: "response-preflight-1",
        messageKind: "response",
        counterpartMessageId: "request-message-preflight-1",
        execution: { ...execution },
      },
    },
  ];
}

async function writeFixture(value: unknown) {
  return writeFixtureSource(`${JSON.stringify(value, null, 2)}\n`);
}

async function writeFixtureSource(source: string) {
  const directory = await temporaryDirectory();
  const filePath = path.join(directory, "ari.json");
  await writeFile(filePath, source, "utf8");
  return { directory, filePath, source };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-store-v4-preflight-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function directorySnapshot(directory: string) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => {
      const filePath = path.join(directory, name);
      const metadata = await stat(filePath, { bigint: true });
      const contentHash =
        metadata.isFile() && metadata.size <= 1024n * 1024n
          ? digest(await readFile(filePath))
          : undefined;
      return {
        name,
        size: metadata.size.toString(),
        mtimeNs: metadata.mtimeNs.toString(),
        contentHash,
      };
    }),
  );
}

function withoutKey(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const clone = { ...value };
  delete clone[key];
  return clone;
}

async function capturedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected the preflight to reject.");
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
