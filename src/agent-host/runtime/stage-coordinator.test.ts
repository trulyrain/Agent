import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { sha256 } from "../canonical";
import type { RuntimeSessionStartParams } from "../protocol";
import { RuntimeInputBroker } from "./input-broker";
import { RuntimeLaunchTicketRegistry } from "./launch-ticket";
import {
  RuntimeStageCoordinator,
  type RuntimeStageMetadata,
} from "./stage-coordinator";
import type { SafeRuntimeLaunchSpec } from "./supervisor";

describe("RuntimeStageCoordinator", () => {
  it("stages one exact prompt/workspace hand-off and replays only its safe receipt", async () => {
    const fixture = stageFixture();
    const [left, right] = await Promise.all([
      fixture.coordinator.stage(
        fixture.metadata,
        promptBytes(fixture.prompt),
      ),
      fixture.coordinator.stage(
        structuredClone(fixture.metadata),
        promptBytes(fixture.prompt),
      ),
    ]);

    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(left.receipt).toEqual(right.receipt);
    expect(left.receipt).toMatchObject({
      schemaVersion: 2,
      sessionId: fixture.metadata.start.sessionId,
      responseId: fixture.metadata.responseId,
      generation: 1,
      agentDefinitionId: fixture.metadata.agentDefinitionId,
      agentDefinitionRevision:
        fixture.metadata.agentDefinitionRevision,
      workspaceBindingId:
        fixture.metadata.start.workspaceBindingId,
      workspaceBindingRevision:
        fixture.metadata.workspaceBindingRevision,
      promptHash: fixture.metadata.start.promptHash,
      promptByteCount: fixture.metadata.start.promptByteCount,
      canonicalWorkspaceHash: sha256(fixture.workspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        fixture.workspace,
        "utf8",
      ),
      expiresAtMs: 11_000,
    });
    expect(left.receipt.metadataHash).toMatch(/^[a-f0-9]{64}$/);
    expect(left.receipt.canonicalWorkspaceHash).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);
    expect(fixture.coordinator.size).toBe(1);
    expect(
      fixture.coordinator.assertStartAuthorized(
        fixture.metadata.start,
      ),
    ).toEqual(left.receipt);
    expect(Object.hasOwn(left.receipt, "start")).toBe(false);

    const safeProjection = JSON.stringify({
      receipt: left.receipt,
      coordinator: fixture.coordinator,
    });
    expect(safeProjection).not.toContain(fixture.prompt);
    expect(safeProjection).not.toContain(fixture.workspace);
    expect(safeProjection).not.toContain(fixture.root);
    expect(safeProjection).not.toContain(
      fixture.metadata.start.projectId,
    );
    expect(safeProjection).not.toContain(
      fixture.metadata.start.modelProfileId,
    );
    expect(JSON.parse(JSON.stringify(fixture.coordinator))).toEqual({
      kind: "runtime-stage-coordinator",
      size: 1,
    });
  });

  it("rejects metadata, prompt, and unknown-key drift without consuming the valid stage", async () => {
    const fixture = stageFixture();
    await fixture.coordinator.stage(
      fixture.metadata,
      promptBytes(fixture.prompt),
    );

    await expect(
      fixture.coordinator.stage(
        {
          ...fixture.metadata,
          workspaceBindingRevision:
            fixture.metadata.workspaceBindingRevision + 1,
        },
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    await expect(
      fixture.coordinator.stage(
        fixture.metadata,
        promptBytes("a different staged prompt"),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    await expect(
      fixture.coordinator.stage(
        { ...fixture.metadata, unknown: "not allowed" },
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_invalid",
      status: 400,
    });

    expect(fixture.coordinator.size).toBe(1);
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);
  });

  it("rejects malformed UTF-8 before staging prompt or workspace resources", async () => {
    const fixture = stageFixture();
    const invalidPrompt = Uint8Array.from([0xc3, 0x28]);
    const metadata = structuredClone(fixture.metadata);
    metadata.start.promptHash = createHash("sha256")
      .update(invalidPrompt)
      .digest("hex");
    metadata.start.promptByteCount = invalidPrompt.byteLength;

    await expect(
      fixture.coordinator.stage(metadata, invalidPrompt),
    ).rejects.toMatchObject({
      code: "runtime_stage_prompt_invalid",
      status: 400,
    });
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    expect(fixture.coordinator.size).toBe(0);
  });

  it("normalizes explicit undefined optional start keys to the binary wire shape", async () => {
    const fixture = stageFixture();
    const withUndefined = structuredClone(fixture.metadata);
    Object.assign(withUndefined.start, {
      runId: undefined,
      taskId: undefined,
      attemptId: undefined,
      agentSessionId: undefined,
    });
    const wireShape = structuredClone(withUndefined);
    delete wireShape.start.runId;
    delete wireShape.start.taskId;
    delete wireShape.start.attemptId;
    delete wireShape.start.agentSessionId;

    const first = await fixture.coordinator.stage(
      withUndefined,
      promptBytes(fixture.prompt),
    );
    const replay = await fixture.coordinator.stage(
      wireShape,
      promptBytes(fixture.prompt),
    );

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.metadataHash).toBe(
      first.receipt.metadataHash,
    );

    await expect(
      fixture.coordinator.stage(
        fixture.metadata,
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
  });

  it("discards the issued launch and zeroizes a failed broker copy", async () => {
    const zeroized: Buffer[] = [];
    const order: string[] = [];
    const fixture = stageFixture({
      inputBroker: new RuntimeInputBroker({
        clock: () => 10_000,
        maxPromptBytes: 4,
        onZeroizedForTest: ({ buffer }) => zeroized.push(buffer),
      }),
    });
    const issueWithReceipt =
      fixture.launchTickets.issueWithReceipt.bind(
        fixture.launchTickets,
      );
    vi.spyOn(
      fixture.launchTickets,
      "issueWithReceipt",
    ).mockImplementation(async (input) => {
      order.push("launch");
      return issueWithReceipt(input);
    });
    const stage = fixture.inputBroker.stage.bind(fixture.inputBroker);
    vi.spyOn(fixture.inputBroker, "stage").mockImplementation((input) => {
      order.push("prompt");
      return stage(input);
    });

    await expect(
      fixture.coordinator.stage(
        fixture.metadata,
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "prompt_too_large",
      status: 413,
    });

    expect(order).toEqual(["launch", "prompt"]);
    expect(zeroized).toHaveLength(1);
    expect([...zeroized[0]]).toEqual(
      Array(fixture.metadata.start.promptByteCount).fill(0),
    );
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    expect(fixture.coordinator.size).toBe(0);
  });

  it("compares the start and SafeRuntimeLaunchSpec before consuming both resources once", async () => {
    const zeroized: Buffer[] = [];
    const fixture = stageFixture({
      observeZeroized: (buffer) => zeroized.push(buffer),
    });
    await fixture.coordinator.stage(
      fixture.metadata,
      promptBytes(fixture.prompt),
    );

    expect(() =>
      fixture.coordinator.assertStartAuthorized({
        ...fixture.metadata.start,
        modelProfileRevision:
          fixture.metadata.start.modelProfileRevision + 1,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_stage_mismatch",
        status: 409,
      }),
    );
    await expect(
      fixture.coordinator.consume(
        {
          ...fixture.launch,
          workspaceBindingId: "workspace-binding-other",
        },
        () => undefined,
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    expect(fixture.inputBroker.size).toBe(1);
    expect(fixture.launchTickets.size).toBe(1);

    let consumedPrompt: Buffer | undefined;
    const result = await fixture.coordinator.consume(
      fixture.launch,
      (prompt, workspace) => {
        consumedPrompt = prompt;
        expect(prompt.toString("utf8")).toBe(fixture.prompt);
        const proof = workspace.takeCanonicalWorkspace();
        expect({
          sessionId: proof.sessionId,
          generation: proof.generation,
          canonicalWorkspace: proof.canonicalWorkspace,
          canonicalWorkspaceHash:
            proof.canonicalWorkspaceHash,
          canonicalWorkspaceByteCount:
            proof.canonicalWorkspaceByteCount,
        }).toEqual({
          sessionId: fixture.launch.sessionId,
          generation: fixture.launch.generation,
          canonicalWorkspace: fixture.workspace,
          canonicalWorkspaceHash: sha256(fixture.workspace),
          canonicalWorkspaceByteCount: Buffer.byteLength(
            fixture.workspace,
            "utf8",
          ),
        });
        return "consumed";
      },
    );

    expect(result).toBe("consumed");
    expect(consumedPrompt).toBeDefined();
    expect([...consumedPrompt!]).toEqual(
      Array(fixture.metadata.start.promptByteCount).fill(0),
    );
    expect(zeroized).toHaveLength(1);
    expect(fixture.inputBroker.size).toBe(0);
    expect(
      fixture.coordinator.assertStartAuthorized(
        fixture.metadata.start,
      ),
    ).toMatchObject({
      sessionId: fixture.metadata.start.sessionId,
    });
    await expect(
      fixture.coordinator.consume(
        fixture.launch,
        () => undefined,
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_unavailable",
      status: 410,
    });
    await expect(
      fixture.coordinator.discard(fixture.metadata),
    ).resolves.toBe(false);
  });

  it("binds the Web Search grant across stage, launch ticket, and consume", async () => {
    const fixture = stageFixture();
    const metadata = structuredClone(fixture.metadata);
    metadata.start.toolGrant = ["web-search"];
    const grantedLaunch: SafeRuntimeLaunchSpec = {
      ...fixture.launch,
      toolGrant: ["web-search"],
    };
    await fixture.coordinator.stage(metadata, promptBytes(fixture.prompt));

    await expect(
      fixture.coordinator.consume(fixture.launch, () => undefined),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    await expect(
      fixture.coordinator.consume(
        { ...grantedLaunch, toolGrant: ["shell"] } as never,
        () => undefined,
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    await expect(
      fixture.coordinator.consume(grantedLaunch, () => "consumed"),
    ).resolves.toBe("consumed");
  });

  it("discards only an exact staged hand-off and cannot revive it", async () => {
    const zeroized: Buffer[] = [];
    const fixture = stageFixture({
      observeZeroized: (buffer) => zeroized.push(buffer),
    });
    await fixture.coordinator.stage(
      fixture.metadata,
      promptBytes(fixture.prompt),
    );

    await expect(
      fixture.coordinator.discard({
        ...fixture.metadata,
        workspacePath: path.join(fixture.root, "other-project"),
      }),
    ).rejects.toMatchObject({
      code: "runtime_stage_mismatch",
      status: 409,
    });
    await expect(
      fixture.coordinator.discard(fixture.metadata),
    ).resolves.toBe(true);
    await expect(
      fixture.coordinator.discard(fixture.metadata),
    ).resolves.toBe(false);

    expect(zeroized).toHaveLength(1);
    expect([...zeroized[0]]).toEqual(
      Array(fixture.metadata.start.promptByteCount).fill(0),
    );
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    expect(() =>
      fixture.coordinator.assertStartAuthorized(
        fixture.metadata.start,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_stage_unavailable",
        status: 410,
      }),
    );
    await expect(
      fixture.coordinator.stage(
        fixture.metadata,
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_unavailable",
      status: 410,
    });
  });

  it("rejects project and managed-workspace path drift before staging either resource", async () => {
    const fixture = stageFixture();
    const invalidMetadata: RuntimeStageMetadata[] = [
      {
        ...fixture.metadata,
        workspacePath: path.join(
          fixture.root,
          "projects",
          "project-stage-other",
        ),
      },
      {
        ...fixture.metadata,
        workspacePath: path.join(fixture.root, "cache"),
      },
      {
        ...fixture.metadata,
        workspacePath: path.join(fixture.workspace, "files"),
      },
      {
        ...fixture.metadata,
        start: {
          ...fixture.metadata.start,
          projectId: "project-stage-other",
        },
      },
    ];

    for (const metadata of invalidMetadata) {
      const result = fixture.coordinator.stage(
        metadata,
        promptBytes(fixture.prompt),
      );
      await expect(result).rejects.toMatchObject({
        code: "runtime_workspace_project_mismatch",
        status: 403,
      });
      await expect(result).rejects.not.toThrow(metadata.workspacePath);
      expect(fixture.coordinator.size).toBe(0);
      expect(fixture.inputBroker.size).toBe(0);
      expect(fixture.launchTickets.size).toBe(0);
    }
  });

  it("requires strict generation-one metadata before issuing either resource", async () => {
    const fixture = stageFixture();
    const invalid = {
      ...fixture.metadata,
      generation: 2,
    };

    await expect(
      fixture.coordinator.stage(
        invalid,
        promptBytes(fixture.prompt),
      ),
    ).rejects.toMatchObject({
      code: "runtime_stage_invalid",
      status: 400,
    });
    expect(fixture.coordinator.size).toBe(0);
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
  });

  it("prunes an expired staged hand-off and zeroizes its prompt", async () => {
    let now = 10_000;
    const zeroized: Buffer[] = [];
    const fixture = stageFixture({
      clock: () => now,
      observeZeroized: (buffer) => zeroized.push(buffer),
    });
    await fixture.coordinator.stage(
      fixture.metadata,
      promptBytes(fixture.prompt),
    );

    now = 11_000;
    expect(fixture.coordinator.size).toBe(0);
    expect(fixture.inputBroker.size).toBe(0);
    expect(fixture.launchTickets.size).toBe(0);
    expect(zeroized).toHaveLength(1);
    expect([...zeroized[0]]).toEqual(
      Array(fixture.metadata.start.promptByteCount).fill(0),
    );
  });
});

interface StageFixtureOptions {
  inputBroker?: RuntimeInputBroker;
  observeZeroized?: (buffer: Buffer) => void;
  clock?: () => number;
}

function stageFixture(options: StageFixtureOptions = {}) {
  const clock = options.clock ?? (() => 10_000);
  const base = path.join(
    path.parse(process.cwd()).root,
    "ari-stage-coordinator-tests",
    path.basename(os.tmpdir()),
  );
  const root = path.join(base, "workspace-root");
  const projectId = "project-stage-1";
  const workspace = path.join(root, "projects", projectId);
  const prompt = "stage coordinator prompt canary";
  const inputBroker =
    options.inputBroker ??
    new RuntimeInputBroker({
      clock,
      ttlMs: 2_000,
      onZeroizedForTest: ({ buffer }) =>
        options.observeZeroized?.(buffer),
    });
  const launchTickets = new RuntimeLaunchTicketRegistry({
    canonicalWorkspaceRoot: root,
    realpath: async (candidate) => candidate,
    clock,
    ttlMs: 1_000,
  });
  const coordinator = new RuntimeStageCoordinator({
    inputBroker,
    launchTickets,
    clock,
  });
  const start: RuntimeSessionStartParams = {
    sessionId: "runtime-stage-session-1",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    projectId,
    threadId: "thread-stage-1",
    attemptId: "response-stage-1",
    agentSessionId: "agent-session-stage-1",
    runtimeProfileId: "runtime-profile-stage-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-stage-1",
    modelProfileRevision: 4,
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    workspaceBindingId: "workspace-binding-stage-1",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: sha256("stage read-only policy"),
    effectiveSandbox: "read-only",
    promptHash: sha256(prompt),
    promptByteCount: Buffer.byteLength(prompt, "utf8"),
  };
  const metadata: RuntimeStageMetadata = {
    schemaVersion: 1,
    start,
    generation: 1,
    responseId: "response-stage-1",
    agentDefinitionId: "agent-definition-stage-1",
    agentDefinitionRevision: 3,
    workspaceBindingRevision: 5,
    workspacePath: workspace,
  };
  const launch: SafeRuntimeLaunchSpec = {
    sessionId: start.sessionId,
    generation: 1,
    runtimeKind: start.runtimeKind,
    runtimeProfileId: start.runtimeProfileId,
    runtimeProfileRevision: start.runtimeProfileRevision,
    modelProfileId: start.modelProfileId,
    modelProfileRevision: start.modelProfileRevision,
    workspaceBindingId: start.workspaceBindingId,
    permissionPolicyId: start.permissionPolicyId,
    permissionPolicyHash: start.permissionPolicyHash,
    effectiveSandbox: start.effectiveSandbox,
    requestedModel: start.requestedModel,
    resolvedModel: start.resolvedModel,
    requestedReasoning: start.requestedReasoning,
    resolvedReasoning: start.resolvedReasoning,
    promptHash: start.promptHash,
    promptByteCount: start.promptByteCount,
  };
  return {
    root,
    workspace,
    prompt,
    inputBroker,
    launchTickets,
    coordinator,
    metadata,
    launch,
  };
}

function promptBytes(prompt: string): Uint8Array {
  return new Uint8Array(Buffer.from(prompt, "utf8"));
}
