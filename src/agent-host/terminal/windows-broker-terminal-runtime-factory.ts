import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { payloadHash } from "../canonical";
import { AgentHostDatabase } from "../database";
import { AgentHostError } from "../errors";
import {
  probeInstalledWindowsRuntimeBroker,
  type WindowsRuntimeBrokerBoundaryReceipt,
} from "../runtime/windows-runtime-broker-probe";
import type {
  TerminalRuntimeFactory,
} from "../service";
import { TerminalSessionRuntime } from "./terminal-runtime";
import {
  TerminalWorkspaceClaimingSupervisor,
  TerminalWorkspaceClaimRegistry,
} from "./terminal-workspace-claim";
import { WindowsBrokerConPtyTerminalSupervisor } from "./windows-broker-terminal-supervisor";

type Probe = () => Promise<WindowsRuntimeBrokerBoundaryReceipt>;
type ReadBinary = (candidate: string) => Promise<Buffer>;
type ResolveRealpath = (candidate: string) => Promise<string>;

export interface ConfiguredWindowsBrokerTerminalFactoryOptions {
  database: AgentHostDatabase;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probe?: Probe;
  readBinary?: ReadBinary;
  resolveRealpath?: ResolveRealpath;
  now?: () => number;
  sensitiveValues?: () => readonly string[];
}

/**
 * Attests the installed Broker once, then returns a synchronous Host-owned
 * assembly factory. Nothing is activated unless the explicit terminal launch
 * flag is present and the database has already passed the offline v6 gate.
 */
export async function createConfiguredWindowsBrokerTerminalFactory(
  input: ConfiguredWindowsBrokerTerminalFactoryOptions,
): Promise<TerminalRuntimeFactory | undefined> {
  const environment = input.environment ?? process.env;
  if (environment.ARI_WINDOWS_TERMINAL_LAUNCH !== "1") {
    return undefined;
  }
  if (
    (input.platform ?? process.platform) !== "win32" ||
    !(input.database instanceof AgentHostDatabase) ||
    input.database.schemaVersion < 6
  ) {
    throw configurationError();
  }
  const workspaceSetting = environment.ARI_WORKSPACE_ROOT?.trim();
  const programFiles = environment.ProgramFiles?.trim();
  if (
    !workspaceSetting ||
    !programFiles ||
    !path.win32.isAbsolute(programFiles)
  ) {
    throw configurationError();
  }
  const resolveRealpath = input.resolveRealpath ?? realpath;
  const workspaceRoot = await resolveRealpath(
    path.resolve(workspaceSetting),
  );
  const brokerBinary = path.win32.join(
    programFiles,
    "Ari Runtime Broker",
    "ari-windows-runtime-broker-service.exe",
  );
  const readBinary =
    input.readBinary ??
    (async (candidate: string) => readFile(candidate));
  try {
    const [receipt, brokerBytes] = await Promise.all([
      (input.probe ?? probeInstalledWindowsRuntimeBroker)(),
      readBinary(brokerBinary),
    ]);
    let brokerBuildHash: string;
    try {
      brokerBuildHash = createHash("sha256")
        .update(brokerBytes)
        .digest("hex");
    } finally {
      brokerBytes.fill(0);
    }
    const brokerInstanceId = payloadHash({
      schemaVersion: 1,
      brokerProcessId: receipt.brokerProcessId,
      brokerCreationFileTime: receipt.brokerCreationFileTime,
    });
    const outputDirectory = path.join(
      path.dirname(input.database.filePath),
      "terminal-output",
    );
    const now = input.now ?? Date.now;
    return (context) => {
      const claims = new TerminalWorkspaceClaimRegistry({
        canonicalWorkspaceRoot: workspaceRoot,
        realpath: resolveRealpath,
      });
      const processSupervisor =
        new WindowsBrokerConPtyTerminalSupervisor({
          controllerJournal:
            input.database.terminalControllerJournalV6(),
          fence: () => {
            const fence = context.fence();
            return fence
              ? { ...fence, nowMs: now() }
              : undefined;
          },
          brokerInstanceId,
          brokerBuildHash,
          now,
        });
      const supervisor = new TerminalWorkspaceClaimingSupervisor(
        claims,
        processSupervisor,
      );
      const runtime = new TerminalSessionRuntime({
        journal: input.database.terminalSessionJournalV6(),
        supervisor,
        outputDirectory,
        fence: context.fence,
        now,
        sensitiveValues: input.sensitiveValues,
      });
      return { runtime, workspaceClaims: claims };
    };
  } catch (error) {
    throw new AgentHostError(
      "terminal_attestation_invalid",
      "The installed Windows Runtime Broker terminal boundary failed verification.",
      503,
      { cause: error },
    );
  }
}

function configurationError(): AgentHostError {
  return new AgentHostError(
    "invalid_configuration",
    "The Windows Runtime Broker terminal configuration is invalid.",
    500,
  );
}
