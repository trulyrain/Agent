import { describe, expect, it } from "vitest";

import {
  FakeTerminalProcessSupervisor,
  type TerminalProcessOutputSink,
} from "./terminal-supervisor";

describe("FakeTerminalProcessSupervisor", () => {
  it("keeps a slow terminal output sink from blocking another session", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fastChunks: string[] = [];
    const supervisor = new FakeTerminalProcessSupervisor({
      "terminal:slow": {
        chunks: ["slow-output"],
        exitAfterOutput: true,
      },
      "terminal:fast": {
        chunks: ["fast-output"],
        exitAfterOutput: true,
      },
    });
    const slow = await supervisor.start(
      launch("terminal:slow"),
      sink(async () => slowGate),
    );
    const fast = await supervisor.start(
      launch("terminal:fast"),
      sink(async (chunk) => {
        fastChunks.push(String(chunk));
      }),
    );

    await expect(fast.completion).resolves.toEqual({
      kind: "exited",
      exitCode: 0,
      treeEmpty: true,
    });
    expect(fastChunks).toEqual(["fast-output"]);
    releaseSlow();
    await expect(slow.completion).resolves.toEqual({
      kind: "exited",
      exitCode: 0,
      treeEmpty: true,
    });
  });

  it("hashes transient input without retaining or echoing its raw value", async () => {
    const supervisor = new FakeTerminalProcessSupervisor();
    const handle = await supervisor.start(
      launch("terminal:input"),
      sink(async () => undefined),
    );
    const receipt = await handle.input("private terminal command\r");
    expect(receipt).toEqual({
      acceptedBytes: 25,
      inputSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(receipt)).not.toContain("private terminal command");
    await handle.terminate();
    await expect(handle.completion).resolves.toMatchObject({
      kind: "interrupted",
      failureCode: "fake_terminal_terminated",
    });
  });

  it("settles interrupt and EOF exactly once", async () => {
    const supervisor = new FakeTerminalProcessSupervisor();
    const interrupted = await supervisor.start(
      launch("terminal:interrupt"),
      sink(async () => undefined),
    );
    await interrupted.signal("interrupt");
    await interrupted.terminate();
    await expect(interrupted.completion).resolves.toEqual({
      kind: "interrupted",
      failureCode: "fake_terminal_interrupt",
      treeEmpty: true,
    });

    const eof = await supervisor.start(
      launch("terminal:eof"),
      sink(async () => undefined),
    );
    await eof.signal("eof");
    await expect(eof.completion).resolves.toEqual({
      kind: "exited",
      exitCode: 0,
      treeEmpty: true,
    });
  });
});

function launch(terminalSessionId: string) {
  return {
    terminalSessionId,
    generation: 1,
    projectId: "project:one",
    workspaceBindingId: "workspace:one",
    workspaceBindingRevision: 3,
    shellProfileId: "shell:powershell",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 30 },
  };
}

function sink(
  write: TerminalProcessOutputSink["write"],
): TerminalProcessOutputSink {
  return {
    write,
    async close() {
      return undefined;
    },
  };
}
