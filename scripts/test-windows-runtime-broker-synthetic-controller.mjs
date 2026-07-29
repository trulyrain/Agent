import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const iterations = 10;
const developmentAudit = process.argv.slice(2);
assert.deepEqual(
  developmentAudit,
  developmentAudit.length === 0 ? [] : ["--development-addon"],
  "Only the explicit development-addon audit flag is supported.",
);
const trustMode =
  developmentAudit.length === 0 ? "installed" : "development";
const addon =
  trustMode === "development"
    ? createRequire(import.meta.url)(
        path.resolve(
          ".ari-build",
          "windows-runtime-broker",
          "ari-windows-pipe-client.node",
        ),
      )
    : undefined;
const client = createInstalledWindowsSyntheticControllerClient(
  addon ? { addon } : undefined,
);
let prepared = 0;
let resumed = 0;
let terminated = 0;
let exactOrphans = 0;

for (let index = 0; index < iterations; index += 1) {
  const armed = client.prepare();
  prepared += 1;
  assert.equal(armed.syntheticOnly, true);
  assert.equal(armed.runtimeLaunchEnabled, false);
  assert.equal(armed.productionReady, false);
  assert.equal(armed.realProviderCalls, 0);
  assert.equal(armed.state, "armed-suspended");
  assert.equal(armed.activeProcessCount, 1);
  assert.equal(client.isExactRootProcessAlive(armed), true);

  const queriedArmed = client.query({
    controllerId: armed.controllerId,
    expectedControllerVersion: armed.controllerVersion,
  });
  assert.equal(queriedArmed.state, "armed-suspended");
  assert.equal(queriedArmed.rootProcessId, armed.rootProcessId);
  assert.equal(
    queriedArmed.rootCreationFileTime,
    armed.rootCreationFileTime,
  );

  let current = armed;
  if (index % 2 === 0) {
    current = client.resume({
      controllerId: armed.controllerId,
      armNonce: armed.armNonce,
      expectedControllerVersion: armed.controllerVersion,
    });
    resumed += 1;
    assert.equal(current.state, "running");
    assert.equal(current.controllerVersion, armed.controllerVersion + 1);
    assert.equal(client.isExactRootProcessAlive(current), true);
  }

  const empty = client.terminate({
    controllerId: current.controllerId,
    expectedControllerVersion: current.controllerVersion,
  });
  terminated += 1;
  assert.equal(empty.state, "empty");
  assert.equal(empty.activeProcessCount, 0);
  assert.equal(empty.armNonce, null);
  assert.equal(typeof empty.emptyProof, "string");

  const queriedEmpty = client.query({
    controllerId: empty.controllerId,
    expectedControllerVersion: empty.controllerVersion,
  });
  assert.equal(queriedEmpty.state, "empty");
  assert.equal(queriedEmpty.emptyProof, empty.emptyProof);
  if (await exactProcessRemainsAlive(client, empty)) exactOrphans += 1;
}

assert.equal(exactOrphans, 0);
process.stdout.write(
  `${JSON.stringify({
    schemaVersion: 1,
    iterations,
    prepared,
    resumed,
    terminated,
    exactOrphans,
    authenticatedBoundary: true,
    syntheticOnly: true,
    trustMode,
    runtimeLaunchEnabled: false,
    productionReady: false,
    realProviderCalls: 0,
  })}\n`,
);

async function exactProcessRemainsAlive(client, receipt) {
  const deadline = Date.now() + 2_000;
  do {
    if (!client.isExactRootProcessAlive(receipt)) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  return true;
}
