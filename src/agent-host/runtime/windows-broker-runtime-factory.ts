import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { AgentHostError } from "../errors";
import { AgentHostDatabase } from "../database";
import { payloadHash } from "../canonical";
import { RuntimeInputBroker } from "./input-broker";
import { RuntimeLaunchTicketRegistry } from "./launch-ticket";
import {
  runtimeBundleManifestSchema,
  verifyRuntimeBundleManifest,
} from "./runtime-bundle-manifest";
import { RuntimeStageCoordinator } from "./stage-coordinator";
import type { RuntimeProcessSupervisor } from "./supervisor";
import { WindowsBrokerCodexRuntimeSupervisor } from "./windows-broker-supervisor";
import { probeInstalledWindowsRuntimeBroker } from "./windows-runtime-broker-probe";

const DEFAULT_BUNDLE_ID = "codex-0.144.4-win32-x64";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export async function createConfiguredWindowsBrokerRuntime(input: {
  database: AgentHostDatabase;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<RuntimeProcessSupervisor | undefined> {
  const environment = input.environment ?? process.env;
  if (environment.ARI_WINDOWS_RUNTIME_LAUNCH !== "1") return undefined;
  if ((input.platform ?? process.platform) !== "win32") {
    throw configurationError();
  }
  if (!(input.database instanceof AgentHostDatabase)) {
    throw configurationError();
  }
  const workspaceSetting = environment.ARI_WORKSPACE_ROOT?.trim();
  const programFiles = environment.ProgramFiles?.trim();
  const bundleId =
    environment.ARI_CODEX_RUNTIME_BUNDLE_ID?.trim() ?? DEFAULT_BUNDLE_ID;
  if (
    !workspaceSetting ||
    !programFiles ||
    !IDENTIFIER.test(bundleId) ||
    !path.win32.isAbsolute(programFiles)
  ) {
    throw configurationError();
  }
  const workspaceRoot = await realpath(path.resolve(workspaceSetting));
  const bundleRoot = path.win32.join(
    programFiles,
    "Ari Runtime Broker",
    "bundles",
    bundleId,
  );
  const manifestPath = path.win32.join(
    bundleRoot,
    "bundle-manifest.json",
  );
  let manifest;
  try {
    manifest = runtimeBundleManifestSchema.parse(
      JSON.parse(await readFile(manifestPath, "utf8")),
    );
    if (manifest.bundleId !== bundleId) throw configurationError();
    await verifyRuntimeBundleManifest(bundleRoot, manifest);
    const receipt = await probeInstalledWindowsRuntimeBroker();
    const brokerBinary = path.win32.join(
      programFiles,
      "Ari Runtime Broker",
      "ari-windows-runtime-broker-service.exe",
    );
    const brokerBuildHash = createHash("sha256")
      .update(await readFile(brokerBinary))
      .digest("hex");
    const staging = new RuntimeStageCoordinator({
      inputBroker: new RuntimeInputBroker(),
      launchTickets: new RuntimeLaunchTicketRegistry({
        canonicalWorkspaceRoot: workspaceRoot,
        realpath,
        authorizeGitWorktree: (binding) => {
          const attempt = input.database
            .gitWorkspaceJournalV7()
            .attempt(binding.attemptId);
          return Boolean(
            attempt &&
              attempt.projectId === binding.projectId &&
              attempt.runId === binding.runId &&
              attempt.taskId === binding.taskId &&
              attempt.relativeStorageRef ===
                `attempts/${binding.attemptId}` &&
              attempt.state === "ready",
          );
        },
      }),
    });
    return new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: staging,
      bundleId,
      bundleManifestHash: manifest.manifestHash,
      controllerJournal:
        input.database.runtimeControllerJournalV5(),
      brokerInstanceId: payloadHash({
        schemaVersion: 1,
        brokerProcessId: receipt.brokerProcessId,
        brokerCreationFileTime:
          receipt.brokerCreationFileTime,
      }),
      brokerBuildHash,
      brokerAttestationHash: payloadHash(receipt),
    });
  } catch (error) {
    throw new AgentHostError(
      "runtime_attestation_invalid",
      "The installed Windows Runtime Broker or Codex bundle failed verification.",
      503,
      { cause: error },
    );
  }
}

function configurationError(): AgentHostError {
  return new AgentHostError(
    "invalid_configuration",
    "The Windows Runtime Broker configuration is invalid.",
    500,
  );
}
