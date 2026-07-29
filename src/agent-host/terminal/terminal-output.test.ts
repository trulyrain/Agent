import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendTornTailForTest,
  TerminalFramedOutput,
} from "./terminal-output";

const temporaryDirectories: string[] = [];
const NOW = new Date("2026-07-23T14:00:00.000Z");

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("TerminalFramedOutput", () => {
  it("redacts a sensitive value split across arbitrary UTF-8 chunks before persistence", async () => {
    const fixture = await temporaryLog();
    const secret = "terminal-secret-canary";
    const output = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:one",
      generation: 1,
      sensitiveValues: [secret],
      now: () => NOW,
    });

    expect(await output.write("safe terminal-")).toEqual([]);
    await output.write("secret-");
    await output.write("canary output\r\n");
    await output.close();

    const replay = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:one",
      generation: 1,
      sensitiveValues: [secret],
      now: () => NOW,
    });
    const page = await replay.read({});
    expect(page.mode).toBe("delta");
    if (page.mode !== "delta") throw new Error("Expected terminal delta.");
    const text = page.frames
      .map((frame) =>
        Buffer.from(frame.dataBase64, "base64").toString("utf8"),
      )
      .join("");
    expect(text).toBe("safe [redacted] output\r\n");
    const wire = await readFile(fixture.filePath, "utf8");
    expect(wire).not.toContain(secret);
    expect(wire).not.toContain(
      Buffer.from(secret, "utf8").toString("base64"),
    );
    await replay.close();
  });

  it("fails closed on malformed UTF-8 without appending raw bytes", async () => {
    const fixture = await temporaryLog();
    const output = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:utf8",
      generation: 1,
      now: () => NOW,
    });
    await expect(
      output.write(Uint8Array.from([0xc3, 0x28])),
    ).rejects.toThrow("invalid UTF-8");
    expect(await readTextIfPresent(fixture.filePath)).toBe("");
  });

  it("recovers a torn tail and preserves the last complete sequence", async () => {
    const fixture = await temporaryLog();
    const first = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:torn",
      generation: 1,
      now: () => NOW,
    });
    await first.write("first\n");
    await first.close();
    await appendTornTailForTest(fixture.filePath);

    const reopened = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:torn",
      generation: 1,
      now: () => NOW,
    });
    await reopened.write("second\n");
    await reopened.close();

    const reader = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:torn",
      generation: 1,
      now: () => NOW,
    });
    const page = await reader.read({});
    expect(page.mode).toBe("delta");
    if (page.mode !== "delta") throw new Error("Expected terminal delta.");
    expect(page.frames.map((frame) => frame.sequence)).toEqual([1, 2]);
    await reader.close();
  });

  it("requires a snapshot when the attach generation changed", async () => {
    const fixture = await temporaryLog();
    const first = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:generation",
      generation: 1,
      now: () => NOW,
    });
    await first.write("generation one\n");
    await first.close();
    const second = await TerminalFramedOutput.open({
      filePath: fixture.filePath,
      terminalSessionId: "terminal:generation",
      generation: 2,
      now: () => NOW,
    });
    await second.write("generation two\n");
    const replay = await second.read({
      afterCursor: { generation: 1, sequence: 1 },
    });
    expect(replay).toMatchObject({
      mode: "snapshot-required",
      reason: "generation-changed",
      generation: 2,
    });
    await second.close();
  });
});

async function temporaryLog() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-output-"),
  );
  temporaryDirectories.push(directory);
  return { filePath: path.join(directory, "terminal.frames") };
}

async function readTextIfPresent(filePath: string) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
