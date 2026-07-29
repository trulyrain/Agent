import { createHash } from "node:crypto";

import type { TerminalDimensions } from "./terminal-protocol";

export interface SafeTerminalLaunchSpec {
  terminalSessionId: string;
  generation: number;
  projectId: string;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  shellProfileId: string;
  relativeCwd: string;
  dimensions: TerminalDimensions;
}

export interface TerminalProcessExit {
  kind: "exited" | "failed" | "interrupted";
  exitCode?: number;
  failureCode?: string;
  treeEmpty: true;
}

export interface TerminalProcessOutputSink {
  write(chunk: Uint8Array | string): Promise<void>;
  close(): Promise<void>;
}

export interface TerminalProcessHandle {
  controllerId: string;
  processId: number;
  processCreationTime: string;
  completion: Promise<TerminalProcessExit>;
  input(data: string): Promise<{ acceptedBytes: number; inputSha256: string }>;
  resize(dimensions: TerminalDimensions): Promise<void>;
  signal(signal: "interrupt" | "break" | "eof"): Promise<void>;
  terminate(): Promise<void>;
}

export interface TerminalProcessSupervisor {
  available(): boolean;
  start(
    launch: SafeTerminalLaunchSpec,
    sink: TerminalProcessOutputSink,
  ): Promise<TerminalProcessHandle>;
}

export class DisabledTerminalProcessSupervisor
  implements TerminalProcessSupervisor
{
  available(): boolean {
    return false;
  }

  async start(): Promise<TerminalProcessHandle> {
    throw new Error("The terminal process supervisor is not configured.");
  }
}

export interface FakeTerminalScript {
  chunks: readonly (Uint8Array | string)[];
  exitAfterOutput?: boolean;
  echoInput?: boolean;
}

export class FakeTerminalProcessSupervisor
  implements TerminalProcessSupervisor
{
  private nextProcessId = 20_000;
  private readonly scripts = new Map<string, FakeTerminalScript>();

  constructor(
    scripts: Readonly<Record<string, FakeTerminalScript>> = {},
  ) {
    for (const [sessionId, script] of Object.entries(scripts)) {
      this.scripts.set(sessionId, script);
    }
  }

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeTerminalLaunchSpec,
    sink: TerminalProcessOutputSink,
  ): Promise<TerminalProcessHandle> {
    const script = this.scripts.get(launch.terminalSessionId) ?? {
      chunks: [],
      exitAfterOutput: false,
    };
    const processId = this.nextProcessId;
    this.nextProcessId += 1;
    let settled = false;
    let dimensions = { ...launch.dimensions };
    let resolveCompletion!: (exit: TerminalProcessExit) => void;
    const completion = new Promise<TerminalProcessExit>((resolve) => {
      resolveCompletion = resolve;
    });
    const settle = async (exit: TerminalProcessExit) => {
      if (settled) return;
      settled = true;
      await sink.close();
      resolveCompletion(exit);
    };
    const output = (async () => {
      try {
        for (const chunk of script.chunks) {
          await sink.write(chunk);
        }
        if (script.exitAfterOutput) {
          await settle({ kind: "exited", exitCode: 0, treeEmpty: true });
        }
      } catch {
        await settle({
          kind: "failed",
          failureCode: "fake_terminal_output_failed",
          treeEmpty: true,
        });
      }
    })();
    void output;

    return {
      controllerId: `fake_terminal_controller_${String(processId).padStart(8, "0")}`,
      processId,
      processCreationTime: String(132_537_600_000_000_000n + BigInt(processId)),
      completion,
      async input(data) {
        if (settled) throw new Error("The fake terminal is not running.");
        const bytes = Buffer.from(data, "utf8");
        if (script.echoInput) await sink.write(bytes);
        return {
          acceptedBytes: bytes.byteLength,
          inputSha256: createHash("sha256").update(bytes).digest("hex"),
        };
      },
      async resize(next) {
        if (settled) throw new Error("The fake terminal is not running.");
        dimensions = { ...next };
        void dimensions;
      },
      async signal(signal) {
        if (settled) return;
        if (signal === "eof") {
          await settle({ kind: "exited", exitCode: 0, treeEmpty: true });
        } else {
          await settle({
            kind: "interrupted",
            failureCode: `fake_terminal_${signal}`,
            treeEmpty: true,
          });
        }
      },
      async terminate() {
        await settle({
          kind: "interrupted",
          failureCode: "fake_terminal_terminated",
          treeEmpty: true,
        });
      },
    };
  }
}
