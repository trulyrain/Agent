import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInstalledWindowsSyntheticControllerClient } from "../.ari-build/agent-host/runtime/windows-runtime-broker-synthetic.js";

const argumentsAfterScript = process.argv.slice(2);
if (argumentsAfterScript.includes("--child")) {
  const development = argumentsAfterScript.includes("--development-addon");
  const client = createClient(development);
  const armed = client.prepare();
  assert.equal(typeof armed.armNonce, "string");
  const running = client.resume({
    controllerId: armed.controllerId,
    armNonce: armed.armNonce,
    expectedControllerVersion: armed.controllerVersion,
  });
  process.send?.({
    rootProcessId: running.rootProcessId,
    rootCreationFileTime: running.rootCreationFileTime,
  });
  process.exit(0);
}

assert.deepEqual(
  argumentsAfterScript,
  argumentsAfterScript.length === 0 ? [] : ["--development-addon"],
);
const development = argumentsAfterScript.length === 1;
const child = fork(fileURLToPath(import.meta.url), [
  ...(development ? ["--development-addon"] : []),
  "--child",
], {
  silent: true,
});
const identity = await new Promise((resolve, reject) => {
  const timer = setTimeout(
    () => reject(new Error("Synthetic Host child did not report identity.")),
    10_000,
  );
  timer.unref?.();
  child.once("message", (message) => {
    clearTimeout(timer);
    resolve(message);
  });
  child.once("error", reject);
});
await new Promise((resolve, reject) => {
  child.once("exit", (code, signal) => {
    if (code === 0 && signal === null) resolve();
    else reject(new Error("Synthetic Host child did not exit cleanly."));
  });
});

assert.equal(Number.isInteger(identity.rootProcessId), true);
assert.match(identity.rootCreationFileTime, /^[1-9][0-9]*$/u);
const client = createClient(development);
const receipt = {
  schemaVersion: 1,
  rootProcessId: identity.rootProcessId,
  rootCreationFileTime: identity.rootCreationFileTime,
};
const deadline = Date.now() + 12_000;
let alive = true;
while (Date.now() < deadline) {
  alive = client.isExactRootProcessAlive(receipt);
  if (!alive) break;
  await new Promise((resolve) => setTimeout(resolve, 50));
}
assert.equal(alive, false, "Host disconnect left an exact process orphan.");
process.stdout.write(
  `${JSON.stringify({
    schemaVersion: 1,
    hostExited: true,
    exactOrphans: 0,
    heartbeatTimeoutBounded: true,
    trustMode: development ? "development" : "installed",
    syntheticOnly: true,
    runtimeLaunchEnabled: false,
    productionReady: false,
    realProviderCalls: 0,
  })}\n`,
);

function createClient(development) {
  if (!development) return createInstalledWindowsSyntheticControllerClient();
  const addon = createRequire(import.meta.url)(
    path.resolve(
      ".ari-build",
      "windows-runtime-broker",
      "ari-windows-pipe-client.node",
    ),
  );
  return createInstalledWindowsSyntheticControllerClient({ addon });
}
