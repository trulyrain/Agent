import { createHash } from "node:crypto";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES } from "./input-broker";
import {
  decodeRuntimeStageEnvelope,
  encodeRuntimeStageEnvelope,
  MAX_RUNTIME_STAGE_ENVELOPE_BYTES,
  MAX_RUNTIME_STAGE_METADATA_BYTES,
  RUNTIME_STAGE_ENVELOPE_HEADER_BYTES,
  RUNTIME_STAGE_ENVELOPE_MAGIC,
  RuntimeStageEnvelopeError,
} from "./stage-envelope";
import type { RuntimeStageMetadata } from "./stage-coordinator";

describe("Runtime stage binary envelope", () => {
  it("round-trips strict metadata and raw UTF-8 prompt bytes", () => {
    const prompt = Buffer.from("binary prompt 한글 \u0000 tail", "utf8");
    const promptBefore = Buffer.from(prompt);
    const metadata = stageMetadata(prompt, "C:\\Ari\\workspace");
    const metadataBefore = structuredClone(metadata);

    const envelope = encodeRuntimeStageEnvelope(metadata, prompt);
    const envelopeBeforeDecode = Buffer.from(envelope);
    const metadataLength = envelope.readUInt32BE(4);
    const promptOffset =
      RUNTIME_STAGE_ENVELOPE_HEADER_BYTES + metadataLength;

    expect(envelope.subarray(0, 4).toString("ascii")).toBe(
      RUNTIME_STAGE_ENVELOPE_MAGIC,
    );
    expect(envelope.subarray(promptOffset)).toEqual(prompt);
    expect(prompt).toEqual(promptBefore);
    expect(metadata).toEqual(metadataBefore);
    expect(Object.isFrozen(metadata)).toBe(false);
    expect(Object.isFrozen(metadata.start)).toBe(false);

    const decoded = decodeRuntimeStageEnvelope(envelope);
    expect(decoded.metadata).toEqual(metadata);
    expect(decoded.promptBytes).toEqual(prompt);
    expect(Buffer.isBuffer(decoded.promptBytes)).toBe(true);
    expect(decoded.promptByteCount).toBe(prompt.byteLength);
    expect(envelope).toEqual(envelopeBeforeDecode);
    expect(metadata).toEqual(metadataBefore);
    expect(Object.isFrozen(decoded.metadata)).toBe(true);
    expect(Object.isFrozen(decoded.metadata.start)).toBe(true);

    envelope.fill(0x7f);
    expect(decoded.promptBytes).toEqual(promptBefore);
    decoded.zeroize();
    decoded.zeroize();
    expect(decoded.zeroized).toBe(true);
    expect([...decoded.promptBytes].every((value) => value === 0)).toBe(
      true,
    );
    expect(JSON.stringify(decoded)).not.toContain(metadata.workspacePath);
    expect(JSON.stringify(decoded)).not.toContain(
      promptBefore.toString("utf8"),
    );
    expect(inspect(decoded)).not.toContain(metadata.workspacePath);
    expect(inspect(decoded)).not.toContain(promptBefore.toString("utf8"));
    expect(JSON.stringify({ ...decoded })).not.toContain(
      metadata.workspacePath,
    );
    expect(JSON.stringify({ ...decoded })).not.toContain(
      promptBefore.toString("utf8"),
    );

    prompt.fill(0);
    promptBefore.fill(0);
    envelope.fill(0);
    envelopeBeforeDecode.fill(0);
  });

  it("returns an independent caller-owned encoding", () => {
    const prompt = Buffer.from("caller ownership proof", "utf8");
    const original = Buffer.from(prompt);
    const envelope = encodeRuntimeStageEnvelope(
      stageMetadata(prompt),
      prompt,
    );

    prompt.fill(0);
    const decoded = decodeRuntimeStageEnvelope(envelope);
    expect(decoded.promptBytes).toEqual(original);

    decoded.zeroize();
    envelope.fill(0);
    original.fill(0);
  });

  it("rejects an invalid header, truncated metadata and oversized metadata before parsing content", () => {
    const invalidMagic = Buffer.alloc(RUNTIME_STAGE_ENVELOPE_HEADER_BYTES);
    invalidMagic.write("FAIL", 0, "ascii");
    invalidMagic.writeUInt32BE(1, 4);

    const truncated = Buffer.alloc(RUNTIME_STAGE_ENVELOPE_HEADER_BYTES + 1);
    truncated.write(RUNTIME_STAGE_ENVELOPE_MAGIC, 0, "ascii");
    truncated.writeUInt32BE(2, 4);

    const oversizedMetadata = Buffer.alloc(
      RUNTIME_STAGE_ENVELOPE_HEADER_BYTES,
    );
    oversizedMetadata.write(
      RUNTIME_STAGE_ENVELOPE_MAGIC,
      0,
      "ascii",
    );
    oversizedMetadata.writeUInt32BE(
      MAX_RUNTIME_STAGE_METADATA_BYTES + 1,
      4,
    );

    expectEnvelopeError(
      () => decodeRuntimeStageEnvelope(invalidMagic),
      "runtime_stage_envelope_invalid",
      400,
    );
    expectEnvelopeError(
      () => decodeRuntimeStageEnvelope(truncated),
      "runtime_stage_envelope_invalid",
      400,
    );
    expectEnvelopeError(
      () => decodeRuntimeStageEnvelope(oversizedMetadata),
      "runtime_stage_envelope_too_large",
      413,
    );
  });

  it("rejects malformed or non-strict metadata without reflecting private values", () => {
    const privateValue = "private-stage-value-must-not-appear";
    const prompt = Buffer.from(privateValue, "utf8");
    const metadata = {
      ...stageMetadata(prompt, `C:\\${privateValue}`),
      unexpected: privateValue,
    };

    let error: unknown;
    try {
      encodeRuntimeStageEnvelope(metadata, prompt);
    } catch (candidate) {
      error = candidate;
    }

    expect(error).toBeInstanceOf(RuntimeStageEnvelopeError);
    expect(JSON.stringify(error)).not.toContain(privateValue);
    expect((error as Error).message).not.toContain(privateValue);
    prompt.fill(0);
  });

  it("rejects byte-count, digest and wire tampering without mutating caller buffers", () => {
    const prompt = Buffer.from("binding proof", "utf8");
    const originalPrompt = Buffer.from(prompt);

    expectEnvelopeError(
      () =>
        encodeRuntimeStageEnvelope(
          {
            ...stageMetadata(prompt),
            start: {
              ...stageMetadata(prompt).start,
              promptByteCount: prompt.byteLength + 1,
            },
          },
          prompt,
        ),
      "runtime_stage_envelope_mismatch",
      409,
    );
    expect(prompt).toEqual(originalPrompt);

    const envelope = encodeRuntimeStageEnvelope(
      stageMetadata(prompt),
      prompt,
    );
    const tampered = Buffer.from(envelope);
    const finalByte = tampered.byteLength - 1;
    tampered[finalByte] = tampered[finalByte]! ^ 0xff;
    const beforeDecode = Buffer.from(tampered);
    expectEnvelopeError(
      () => decodeRuntimeStageEnvelope(tampered),
      "runtime_stage_envelope_mismatch",
      409,
    );
    expect(tampered).toEqual(beforeDecode);

    prompt.fill(0);
    originalPrompt.fill(0);
    envelope.fill(0);
    tampered.fill(0);
    beforeDecode.fill(0);
  });

  it("enforces the prompt and total transport bounds", () => {
    const oversizedPrompt = Buffer.alloc(
      DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES + 1,
      0x61,
    );
    expectEnvelopeError(
      () =>
        encodeRuntimeStageEnvelope(
          stageMetadata(oversizedPrompt),
          oversizedPrompt,
        ),
      "runtime_stage_envelope_too_large",
      413,
    );

    const oversizedEnvelope = Buffer.alloc(
      MAX_RUNTIME_STAGE_ENVELOPE_BYTES + 1,
    );
    expectEnvelopeError(
      () => decodeRuntimeStageEnvelope(oversizedEnvelope),
      "runtime_stage_envelope_too_large",
      413,
    );

    oversizedPrompt.fill(0);
    oversizedEnvelope.fill(0);
  });
});

function stageMetadata(
  prompt: Uint8Array,
  workspacePath = "C:\\Ari\\workspace",
): RuntimeStageMetadata {
  return {
    schemaVersion: 1,
    start: {
      sessionId: "runtime-stage-envelope-1",
      runtimeKind: "codex-cli",
      resultConsumer: "none",
      projectId: "project-stage-envelope-1",
      threadId: "thread-stage-envelope-1",
      attemptId: "response-stage-envelope-1",
      agentSessionId: "agent-session-stage-envelope-1",
      runtimeProfileId: "runtime-profile-stage-envelope-1",
      runtimeProfileRevision: 2,
      modelProfileId: "model-profile-stage-envelope-1",
      modelProfileRevision: 4,
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "high",
      resolvedReasoning: "high",
      workspaceBindingId: "workspace-binding-stage-envelope-1",
      permissionPolicyId: "policy:default:ask",
      permissionPolicyHash: "a".repeat(64),
      effectiveSandbox: "read-only",
      promptHash: createHash("sha256").update(prompt).digest("hex"),
      promptByteCount: prompt.byteLength,
    },
    generation: 1,
    responseId: "response-stage-envelope-1",
    agentDefinitionId: "agent-definition-stage-envelope-1",
    agentDefinitionRevision: 3,
    workspaceBindingRevision: 5,
    workspacePath,
  };
}

function expectEnvelopeError(
  operation: () => unknown,
  code: string,
  status: number,
): void {
  let error: unknown;
  try {
    operation();
  } catch (candidate) {
    error = candidate;
  }
  expect(error).toBeInstanceOf(RuntimeStageEnvelopeError);
  expect(error).toMatchObject({ code, status });
}
