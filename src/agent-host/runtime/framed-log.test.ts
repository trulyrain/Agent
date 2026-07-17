import {
  appendFile,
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
      sha256: sha256("safe 답변 [redacted] [redacted]"),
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
