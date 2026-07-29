import { createRequire } from "node:module";

if (process.platform !== "win32") {
  throw new Error("The Windows Runtime Broker Agent Host probe is Windows-only.");
}

const require = createRequire(import.meta.url);
const {
  probeInstalledWindowsRuntimeBroker,
} = require("../.ari-build/agent-host/runtime/windows-runtime-broker-probe.js");

const receipt = await probeInstalledWindowsRuntimeBroker();
process.stdout.write(`${JSON.stringify(receipt)}\n`);
