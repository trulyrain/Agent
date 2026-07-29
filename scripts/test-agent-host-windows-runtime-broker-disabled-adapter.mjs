import { createRequire } from "node:module";

if (process.platform !== "win32") {
  throw new Error("The Windows Runtime Broker adapter test is Windows-only.");
}

const require = createRequire(import.meta.url);
const {
  createDisabledInstalledWindowsBrokerAdapter,
} = require("../.ari-build/agent-host/runtime/windows-runtime-broker-disabled-transport.js");
const {
  WindowsBrokerProtocolClient,
} = require("../.ari-build/agent-host/runtime/windows-broker-protocol.js");

const adapter = await createDisabledInstalledWindowsBrokerAdapter();
const methods = [];
let requestCounter = 0;
const client = new WindowsBrokerProtocolClient({
  expectedBuildId: adapter.descriptor.buildId,
  requestId: () => `installed-adapter-${++requestCounter}`,
  transport: async (frame, context) => {
    methods.push(context.method);
    return adapter.transport(frame, context);
  },
});

const descriptor = await client.describe();
let mutationErrorCode = null;
try {
  await client.prepareAndBind({
    operationId: "installed-adapter-operation",
    sessionId: "installed-adapter-session",
    generation: 1,
    bundleId: "installed-codex-bundle",
    bundleHash: "b".repeat(64),
    launchIdentityHash: "c".repeat(64),
    ownerHostId: "installed-adapter-host",
    ownerHostCreationTime: "2026-07-23T00:00:00.000Z",
    schedulerLeaseName: "installed-adapter-scheduler",
    schedulerEpoch: 1,
    effectiveSandbox: "read-only",
  });
} catch (error) {
  mutationErrorCode =
    error && typeof error === "object" && "code" in error ? error.code : null;
}

if (
  descriptor.implementationKind !== "native" ||
  descriptor.status !== "disabled" ||
  descriptor.productionCapabilities.authenticatedHostChannel !== "disabled" ||
  descriptor.productionCapabilities.pinnedBundle !== "disabled" ||
  descriptor.productionCapabilities.durableControllerJournal !== "disabled" ||
  descriptor.productionCapabilities.currentFenceAttestation !== "disabled" ||
  descriptor.productionCapabilities.crashTakeover !== "disabled" ||
  mutationErrorCode !== "broker_disabled" ||
  methods.some((method) => method !== "broker.describe")
) {
  throw new Error("The installed Runtime Broker adapter did not fail closed.");
}

process.stdout.write(
  `${JSON.stringify({
    schemaVersion: 1,
    implementationKind: descriptor.implementationKind,
    status: descriptor.status,
    addonBuildHash: descriptor.buildId,
    authenticatedBoundaryObserved: true,
    mutationErrorCode,
    transmittedMethods: methods,
    runtimeLaunchEnabled: false,
    productionReady: false,
  })}\n`,
);
