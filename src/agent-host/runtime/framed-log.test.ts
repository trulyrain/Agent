import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import {
  FramedAppendLog,
  FramedLogCapacityError,
  readFramedLog,
  type FramedLogGapReason,
} from "./framed-log";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("FramedAppendLog", () => {
  it("appends bounded redacted frames with monotonic sequence and paged cursors", async () => {
    const { filePath } = await temporaryLog();
    const secret = "runtime-secret-canary";
    const prompt = "runtime prompt must stay ephemeral";
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-framed-1",
      generation: 1,
      sensitiveValues: [secret, prompt],
    });

    const frames = await Promise.all([
      log.append("status", "running"),
      log.append("message", `safe 답변 ${prompt} ${secret}`),
      log.append("usage", "{\"inputTokens\":10,\"outputTokens\":2}"),
    ]);
    expect(frames.map((frame) => frame.sequence)).toEqual([1, 2, 3]);
    expect(frames.map((frame) => frame.kind)).toEqual([
      "status",
      "message",
      "usage",
    ]);
    expect(frames[1]).toMatchObject({
      generation: 1,
      byteLength: Buffer.byteLength("safe 답변 [redacted] [redacted]", "utf8"),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      payload: "safe 답변 [redacted] [redacted]",
    });
    expect(log.cursor()).toEqual({
      sessionId: "session-framed-1",
      generation: 1,
      sequence: 3,
    });

    const firstPage = await log.read({ afterSequence: 0, limit: 2 });
    expect(firstPage.frames.map((frame) => frame.sequence)).toEqual([1, 2]);
    expect(firstPage).toMatchObject({
      nextSequence: 3,
      hasMore: true,
      tornTail: false,
      cursor: { generation: 1, sequence: 2 },
    });
    const secondPage = await log.read({
      afterSequence: firstPage.cursor.sequence,
      limit: 2,
    });
    expect(secondPage.frames.map((frame) => frame.sequence)).toEqual([3]);
    expect(secondPage).toMatchObject({
      nextSequence: 4,
      hasMore: false,
      cursor: { generation: 1, sequence: 3 },
    });
    expect(JSON.stringify([...firstPage.frames, ...secondPage.frames]))
      .not.toContain(secret);
    const wireText = await readFile(filePath, "utf8");
    expect(
      wireText
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .map((wire) => wire.version),
    ).toEqual([2, 2, 2]);
    expect(wireText).not.toContain(secret);
    expect(wireText).not.toContain(Buffer.from(secret).toString("base64"));
    expect(wireText).not.toContain(prompt);
    expect(wireText).not.toContain(Buffer.from(prompt).toString("base64"));

    const reopened = await FramedAppendLog.open({
      filePath,
      sessionId: "session-framed-1",
      generation: 1,
    });
    expect((await reopened.append("terminal", "completed")).sequence).toBe(4);

    const nextGeneration = await FramedAppendLog.open({
      filePath,
      sessionId: "session-framed-1",
      generation: 2,
    });
    expect((await nextGeneration.append("status", "running-again")).sequence)
      .toBe(1);
    const staleGeneration = await readFramedLog(filePath, {
      sessionId: "session-framed-1",
      generation: 1,
      afterSequence: 4,
      limit: 10,
    });
    expect(staleGeneration.frames).toEqual([]);
    expect(staleGeneration).toMatchObject({
      generation: 2,
      gap: {
        reason: "generation-mismatch",
        expectedGeneration: 1,
        actualGeneration: 2,
      },
    });
    log.dispose();
  });

  it("registers bounded dynamic sensitive values before output without persisting raw or base64 canaries", async () => {
    const { filePath } = await temporaryLog();
    const prompt = "dynamic runtime prompt canary";
    const promptFragment = "runtime prompt";
    const workspace = "C:\\Ari\\workspaces\\dynamic-project";
    const payload = `result ${prompt} from ${workspace}`;
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-dynamic-redaction",
      generation: 1,
    });

    log.registerSensitiveValues([
      workspace,
      promptFragment,
      prompt,
      prompt,
    ]);
    const frame = await log.append("message", payload);
    expect(frame.payload).toBe("result [redacted] from [redacted]");

    const wireText = await readFile(filePath, "utf8");
    for (const canary of [prompt, workspace, payload]) {
      expect(wireText).not.toContain(canary);
      expect(wireText).not.toContain(
        Buffer.from(canary, "utf8").toString("base64"),
      );
    }
  });

  it("locks dynamic sensitive value registration as soon as append starts", async () => {
    const { filePath } = await temporaryLog();
    const lateCanary = "late sensitive registration canary";
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-redaction-locked",
      generation: 1,
    });

    const append = log.append("status", "starting");
    let registrationError: unknown;
    try {
      log.registerSensitiveValues([lateCanary]);
    } catch (error) {
      registrationError = error;
    }
    expect(registrationError).toMatchObject({
      code: "runtime_output_redaction_locked",
      status: 409,
    });
    expect(String(registrationError)).not.toContain(lateCanary);
    await append;
  });

  it("fails closed for append, checkpoint, and registration after disposal", async () => {
    const { filePath } = await temporaryLog();
    const disposedCanary = "disposed sensitive registration canary";
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-redaction-disposed",
      generation: 1,
    });
    log.registerSensitiveValues(["registered before disposal"]);
    log.dispose();
    log.dispose();

    await expect(
      log.append("status", "must-not-persist"),
    ).rejects.toMatchObject({
      code: "runtime_output_disposed",
      status: 410,
    });
    await expect(log.checkpoint()).rejects.toMatchObject({
      code: "runtime_output_disposed",
      status: 410,
    });
    let registrationError: unknown;
    try {
      log.registerSensitiveValues([disposedCanary]);
    } catch (error) {
      registrationError = error;
    }
    expect(registrationError).toMatchObject({
      code: "runtime_output_disposed",
      status: 410,
    });
    expect(String(registrationError)).not.toContain(disposedCanary);
  });

  it("rejects an oversized payload without consuming a sequence", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-bounded",
      generation: 1,
      maxPayloadBytes: 8,
    });
    await expect(log.append("stdout", "123456789")).rejects.toThrow(
      "exceeds 8 bytes",
    );
    expect(log.cursor().sequence).toBe(0);
    expect((await log.append("stdout", "ok")).sequence).toBe(1);
  });

  it("durably syncs queued frames before returning a database checkpoint", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-durable",
      generation: 1,
    });

    const append = log.append("message", "durable answer");
    const checkpoint = log.checkpoint();
    const [frame, durableCheckpoint] = await Promise.all([
      append,
      checkpoint,
    ]);
    expect(durableCheckpoint).toEqual({
      sequence: 1,
      hash: frame.sha256,
    });

    const verified = await readFramedLog(filePath, {
      sessionId: "session-durable",
      generation: 1,
      expectedCheckpoint: durableCheckpoint,
      limit: 10,
    });
    expect(verified.gap).toBeUndefined();
    expect(verified.frames.map((item) => item.payload)).toEqual([
      "durable answer",
    ]);
  });

  it("chains every v2 frame across a generation boundary", async () => {
    const { filePath } = await temporaryLog();
    const firstGeneration = await FramedAppendLog.open({
      filePath,
      sessionId: "session-generation-chain",
      generation: 1,
    });
    const first = await firstGeneration.append("terminal", "interrupted");

    const secondGeneration = await FramedAppendLog.open({
      filePath,
      sessionId: "session-generation-chain",
      generation: 2,
    });
    const second = await secondGeneration.append("status", "restarted");
    const checkpoint = await secondGeneration.checkpoint();
    const wires = (await readFile(filePath, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(wires).toHaveLength(2);
    expect(wires[0]).toMatchObject({
      version: 2,
      generation: 1,
      sequence: 1,
      previousSha256: null,
      sha256: first.sha256,
    });
    expect(wires[1]).toMatchObject({
      version: 2,
      generation: 2,
      sequence: 1,
      previousSha256: first.sha256,
      sha256: second.sha256,
    });
    expect(recomputeV2WireSha256(wires[1]!)).toBe(second.sha256);

    const verified = await readFramedLog(filePath, {
      sessionId: "session-generation-chain",
      generation: 2,
      expectedCheckpoint: checkpoint,
      limit: 10,
    });
    expect(verified.gap).toBeUndefined();
    expect(verified.frames.map((frame) => frame.payload)).toEqual([
      "restarted",
    ]);
  });

  it("rejects a locally self-consistent v2 frame that breaks the generation-boundary link", async () => {
    const { filePath } = await temporaryLog();
    const firstGeneration = await FramedAppendLog.open({
      filePath,
      sessionId: "session-generation-link-tamper",
      generation: 1,
    });
    const first = await firstGeneration.append("terminal", "interrupted");
    const secondGeneration = await FramedAppendLog.open({
      filePath,
      sessionId: "session-generation-link-tamper",
      generation: 2,
    });
    await secondGeneration.append("status", "restarted");

    await mutateWireFrame(filePath, 1, (wire) => {
      wire.previousSha256 = "0".repeat(64);
      wire.sha256 = recomputeV2WireSha256(wire);
    });
    const page = await readFramedLog(filePath, {
      sessionId: "session-generation-link-tamper",
      generation: 2,
      limit: 10,
    });

    expect(page.frames).toEqual([]);
    expect(page.gap).toMatchObject({
      reason: "chain-link-mismatch",
      actualGeneration: 2,
      actualSequence: 1,
      expectedHash: first.sha256,
      actualHash: "0".repeat(64),
    });
  });

  it("enforces typed per-session frame and byte limits without consuming a sequence", async () => {
    const frameBounded = await temporaryLog();
    const frameLog = await FramedAppendLog.open({
      filePath: frameBounded.filePath,
      sessionId: "session-frame-limit",
      generation: 1,
      maxSessionFrames: 1,
    });
    await frameLog.append("status", "first");
    await expect(frameLog.append("status", "must-not-persist")).rejects
      .toMatchObject({
        name: "FramedLogCapacityError",
        code: "runtime_output_limit_exceeded",
        status: 413,
        capacityKind: "frames",
        limit: 1,
      });
    expect(frameLog.cursor().sequence).toBe(1);

    const byteBounded = await temporaryLog();
    const byteLog = await FramedAppendLog.open({
      filePath: byteBounded.filePath,
      sessionId: "session-byte-limit",
      generation: 1,
      maxSessionBytes: 1,
    });
    const rejectedPayload = "must-not-appear-in-the-error";
    let capacityError: unknown;
    try {
      await byteLog.append("stdout", rejectedPayload);
    } catch (error) {
      capacityError = error;
    }
    expect(capacityError).toBeInstanceOf(FramedLogCapacityError);
    expect(capacityError).toMatchObject({
      code: "runtime_output_limit_exceeded",
      status: 413,
      capacityKind: "bytes",
      limit: 1,
    });
    expect((capacityError as Error).message).not.toContain(rejectedPayload);
    expect(byteLog.cursor().sequence).toBe(0);
  });

  it("uses the durable checkpoint to detect complete frame loss and replacement", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-checkpoint-loss",
      generation: 1,
    });
    const first = await log.append("stdout", "first");
    await log.append("stdout", "second");
    const checkpoint = await log.checkpoint();

    const validEarlierCheckpoint = await readFramedLog(filePath, {
      sessionId: "session-checkpoint-loss",
      generation: 1,
      expectedCheckpoint: { sequence: 1, hash: first.sha256 },
      limit: 10,
    });
    expect(validEarlierCheckpoint.gap).toBeUndefined();

    const replacedCheckpoint = await readFramedLog(filePath, {
      sessionId: "session-checkpoint-loss",
      generation: 1,
      expectedCheckpoint: {
        sequence: checkpoint.sequence,
        hash: "0".repeat(64),
      },
      limit: 10,
    });
    expect(replacedCheckpoint.frames).toEqual([]);
    expect(replacedCheckpoint.gap).toMatchObject({
      reason: "checkpoint-hash-mismatch",
      expectedSequence: 2,
      actualSequence: 2,
      expectedHash: "0".repeat(64),
      actualHash: checkpoint.hash,
    });

    const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
    await writeFile(filePath, `${lines[0]}\n`, "utf8");
    const missingCompleteFrame = await readFramedLog(filePath, {
      sessionId: "session-checkpoint-loss",
      generation: 1,
      expectedCheckpoint: checkpoint,
      limit: 10,
    });
    expect(missingCompleteFrame.frames).toEqual([]);
    expect(missingCompleteFrame.gap).toMatchObject({
      reason: "checkpoint-missing",
      expectedSequence: 2,
      actualSequence: 1,
      expectedHash: checkpoint.hash,
    });

    await writeFile(filePath, "", "utf8");
    const missingWholeLog = await readFramedLog(filePath, {
      sessionId: "session-checkpoint-loss",
      generation: 1,
      expectedCheckpoint: checkpoint,
      limit: 10,
    });
    expect(missingWholeLog.frames).toEqual([]);
    expect(missingWholeLog.gap).toMatchObject({
      reason: "checkpoint-missing",
      expectedSequence: 2,
      actualSequence: 0,
    });
  });

  it("fails closed for durable proof and append when a legacy v1 prefix exists", async () => {
    const { filePath } = await temporaryLog();
    const payload = "legacy display only";
    const legacyWire = {
      version: 1,
      sessionId: "session-legacy-v1",
      generation: 1,
      sequence: 1,
      kind: "message",
      byteLength: Buffer.byteLength(payload, "utf8"),
      sha256: sha256(payload),
      payloadBase64: Buffer.from(payload, "utf8").toString("base64"),
    };
    const original = `${JSON.stringify(legacyWire)}\n`;
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, original, "utf8");

    const displayOnly = await readFramedLog(filePath, {
      sessionId: "session-legacy-v1",
      generation: 1,
      limit: 10,
    });
    expect(displayOnly.gap).toBeUndefined();
    expect(displayOnly.frames).toMatchObject([
      { payload, sha256: legacyWire.sha256 },
    ]);

    const durableProof = await readFramedLog(filePath, {
      sessionId: "session-legacy-v1",
      generation: 1,
      expectedCheckpoint: {
        sequence: 1,
        hash: legacyWire.sha256,
      },
      limit: 10,
    });
    expect(durableProof.frames).toEqual([]);
    expect(durableProof.gap).toMatchObject({
      reason: "legacy-frame-unverifiable",
      actualGeneration: 1,
      actualSequence: 1,
    });

    await expect(
      FramedAppendLog.open({
        filePath,
        sessionId: "session-legacy-v1",
        generation: 1,
      }),
    ).rejects.toThrow("Legacy framed log v1 files are read-only");
    expect(await readFile(filePath, "utf8")).toBe(original);
  });

  it("detects an earlier payload rewrite even when its local v2 fields are recomputed", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-chain-rewrite",
      generation: 1,
    });
    await log.append("message", "original answer");
    await log.append("usage", "{\"outputTokens\":2}");
    await log.append("terminal", "completed");
    const checkpoint = await log.checkpoint();

    await mutateWireFrame(filePath, 0, (wire) => {
      const replacement = Buffer.from("forged answer", "utf8");
      wire.byteLength = replacement.byteLength;
      wire.payloadBase64 = replacement.toString("base64");
      wire.sha256 = recomputeV2WireSha256(wire);
    });
    const page = await readFramedLog(filePath, {
      sessionId: "session-chain-rewrite",
      generation: 1,
      expectedCheckpoint: checkpoint,
      limit: 10,
    });

    expect(page.frames.map((frame) => frame.payload)).toEqual([
      "forged answer",
    ]);
    expect(page.gap).toMatchObject({
      reason: "chain-link-mismatch",
      actualGeneration: 1,
      actualSequence: 2,
    });
  });

  it("rejects malformed expected checkpoints before scanning", async () => {
    const { filePath } = await temporaryLog();
    await expect(
      readFramedLog(filePath, {
        sessionId: "session-checkpoint-validation",
        generation: 1,
        expectedCheckpoint: { sequence: 1 },
      }),
    ).rejects.toThrow("requires a SHA-256 hash");
    await expect(
      readFramedLog(filePath, {
        sessionId: "session-checkpoint-validation",
        generation: 1,
        expectedCheckpoint: { sequence: 0, hash: "0".repeat(64) },
      }),
    ).rejects.toThrow("must not include a hash");
  });

  it("ignores and truncates a torn tail before continuing the last valid sequence", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-torn",
      generation: 1,
    });
    await log.append("stdout", "one");
    await log.append("stderr", "two");
    await appendFile(filePath, "{\"version\":1,\"sessionId\":\"session-torn\"");

    const recovered = await readFramedLog(filePath, {
      sessionId: "session-torn",
      generation: 1,
      limit: 10,
    });
    expect(recovered.frames.map((frame) => frame.payload)).toEqual([
      "one",
      "two",
    ]);
    expect(recovered.tornTail).toBe(true);
    expect(recovered.gap).toBeUndefined();

    const reopened = await FramedAppendLog.open({
      filePath,
      sessionId: "session-torn",
      generation: 1,
    });
    expect((await reopened.append("terminal", "completed")).sequence).toBe(3);
    const complete = await reopened.read({ limit: 10 });
    expect(complete.frames.map((frame) => frame.sequence)).toEqual([1, 2, 3]);
    expect(complete.tornTail).toBe(false);
  });

  it.each([
    {
      label: "byte length",
      reason: "length-mismatch" as FramedLogGapReason,
      mutate: (frame: Record<string, unknown>) => {
        frame.byteLength = Number(frame.byteLength) + 1;
      },
    },
    {
      label: "sha256",
      reason: "hash-mismatch" as FramedLogGapReason,
      mutate: (frame: Record<string, unknown>) => {
        frame.sha256 = "0".repeat(64);
      },
    },
  ])("stops at the last valid frame and reports a $label gap", async ({ reason, mutate }) => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-integrity",
      generation: 1,
    });
    await log.append("stdout", "first");
    await log.append("stdout", "second");
    await log.append("terminal", "completed");
    await mutateWireFrame(filePath, 1, mutate);

    const page = await readFramedLog(filePath, {
      sessionId: "session-integrity",
      generation: 1,
      limit: 10,
    });
    expect(page.frames.map((frame) => frame.payload)).toEqual(["first"]);
    expect(page.gap).toMatchObject({
      reason,
      actualSequence: 2,
    });
  });

  it("reports a sequence gap and a cursor that is ahead of the authoritative tail", async () => {
    const { filePath } = await temporaryLog();
    const log = await FramedAppendLog.open({
      filePath,
      sessionId: "session-gap",
      generation: 1,
    });
    await log.append("status", "queued");
    await log.append("status", "running");
    await mutateWireFrame(filePath, 1, (frame) => {
      frame.sequence = 3;
      frame.sha256 = recomputeV2WireSha256(frame);
    });

    const sequenceGap = await readFramedLog(filePath, {
      sessionId: "session-gap",
      generation: 1,
      limit: 10,
    });
    expect(sequenceGap.frames.map((frame) => frame.sequence)).toEqual([1]);
    expect(sequenceGap.gap).toMatchObject({
      reason: "sequence-gap",
      expectedSequence: 2,
      actualSequence: 3,
    });

    const clean = await temporaryLog();
    const cleanLog = await FramedAppendLog.open({
      filePath: clean.filePath,
      sessionId: "session-cursor",
      generation: 1,
    });
    await cleanLog.append("status", "running");
    const cursorAhead = await cleanLog.read({ afterSequence: 5, limit: 10 });
    expect(cursorAhead.frames).toEqual([]);
    expect(cursorAhead.gap).toMatchObject({
      reason: "cursor-ahead",
      expectedSequence: 1,
      actualSequence: 5,
    });
  });
});

async function temporaryLog() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-framed-log-"));
  temporaryDirectories.push(directory);
  return { directory, filePath: path.join(directory, "runtime", "output.log") };
}

async function mutateWireFrame(
  filePath: string,
  index: number,
  mutate: (frame: Record<string, unknown>) => void,
) {
  const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
  const frame = JSON.parse(lines[index]!) as Record<string, unknown>;
  mutate(frame);
  lines[index] = JSON.stringify(frame);
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
}

function recomputeV2WireSha256(wire: Record<string, unknown>): string {
  if (
    wire.version !== 2 ||
    typeof wire.sessionId !== "string" ||
    typeof wire.generation !== "number" ||
    typeof wire.sequence !== "number" ||
    typeof wire.kind !== "string" ||
    typeof wire.byteLength !== "number" ||
    !(
      wire.previousSha256 === null ||
      typeof wire.previousSha256 === "string"
    ) ||
    typeof wire.payloadBase64 !== "string"
  ) {
    throw new TypeError("Expected a complete wire v2 frame.");
  }
  const hash = createHash("sha256");
  hash.update(Buffer.from("ari.framed-log.chain.v2\0", "utf8"));
  if (wire.previousSha256) {
    hash.update(Buffer.from([1]));
    hash.update(Buffer.from(wire.previousSha256, "hex"));
  } else {
    hash.update(Buffer.from([0]));
  }
  updateLengthPrefixedTestHash(hash, Buffer.from(wire.sessionId, "utf8"));
  updateSafeIntegerTestHash(hash, wire.generation);
  updateSafeIntegerTestHash(hash, wire.sequence);
  updateLengthPrefixedTestHash(hash, Buffer.from(wire.kind, "utf8"));
  updateSafeIntegerTestHash(hash, wire.byteLength);
  updateLengthPrefixedTestHash(
    hash,
    Buffer.from(wire.payloadBase64, "base64"),
  );
  return hash.digest("hex");
}

function updateSafeIntegerTestHash(
  hash: ReturnType<typeof createHash>,
  value: number,
): void {
  const encoded = Buffer.allocUnsafe(8);
  encoded.writeBigUInt64BE(BigInt(value));
  hash.update(encoded);
}

function updateLengthPrefixedTestHash(
  hash: ReturnType<typeof createHash>,
  value: Buffer,
): void {
  updateSafeIntegerTestHash(hash, value.byteLength);
  hash.update(value);
}
