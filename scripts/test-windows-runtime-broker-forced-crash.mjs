import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const iterations = 10;
let brokerCrashes = 0;
let exactRootOrphans = 0;
let exactBrokerOrphans = 0;

try {
  for (let index = 0; index < iterations; index += 1) {
    const client = createInstalledWindowsSyntheticControllerClient();
    const armed = client.prepare();
    assert.equal(typeof armed.armNonce, "string");
    const running = client.resume({
      controllerId: armed.controllerId,
      armNonce: armed.armNonce,
      expectedControllerVersion: armed.controllerVersion,
    });
    assert.equal(client.isExactRootProcessAlive(running), true);
    assert.equal(
      client.isExactRootProcessAlive(brokerIdentity(running)),
      true,
    );

    execFileSync(
      "taskkill.exe",
      ["/PID", String(running.brokerProcessId), "/F"],
      { windowsHide: true, stdio: "pipe" },
    );
    brokerCrashes += 1;
    waitForServiceState("Stopped");

    if (await exactIdentityRemainsAlive(client, running)) {
      exactRootOrphans += 1;
    }
    if (
      await exactIdentityRemainsAlive(client, brokerIdentity(running))
    ) {
      exactBrokerOrphans += 1;
    }

    startService();
    waitForServiceState("Running");
  }
} finally {
  ensureServiceRunning();
}

assert.equal(exactRootOrphans, 0);
assert.equal(exactBrokerOrphans, 0);
process.stdout.write(
  `${JSON.stringify({
    schemaVersion: 1,
    iterations,
    brokerCrashes,
    exactRootOrphans,
    exactBrokerOrphans,
    killOnJobCloseVerified: true,
    trustMode: "installed",
    syntheticOnly: true,
    runtimeLaunchEnabled: false,
    productionReady: false,
    realProviderCalls: 0,
  })}\n`,
);

function brokerIdentity(receipt) {
  return {
    schemaVersion: 1,
    rootProcessId: receipt.brokerProcessId,
    rootCreationFileTime: receipt.brokerCreationFileTime,
  };
}

async function exactIdentityRemainsAlive(client, receipt) {
  const deadline = Date.now() + 5_000;
  do {
    if (!client.isExactRootProcessAlive(receipt)) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  return true;
}

function waitForServiceState(state) {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `(Get-Service -Name 'AriRuntimeBroker').WaitForStatus('${state}', [TimeSpan]::FromSeconds(15))`,
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}

function startService() {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Start-Service -Name 'AriRuntimeBroker'",
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}

function ensureServiceRunning() {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$service = Get-Service -Name 'AriRuntimeBroker'; if ($service.Status -ne 'Running') { Start-Service -Name 'AriRuntimeBroker'; $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(15)) }",
    ],
    { windowsHide: true, stdio: "pipe" },
  );
}
