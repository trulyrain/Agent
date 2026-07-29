import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

if (process.platform !== "win32") {
  throw new Error("The Windows Runtime Broker service probe is Windows-only.");
}

const binary =
  process.env.ARI_RUNTIME_BROKER_BINARY ??
  "C:\\Program Files\\Ari Runtime Broker\\ari-windows-runtime-broker-service.exe";
try {
  await execFileAsync("sc.exe", ["query", "AriRuntimeBroker"], {
    windowsHide: true,
    timeout: 5_000,
    maxBuffer: 16 * 1024,
  });
} catch {
  throw new Error(
    "AriRuntimeBroker is not installed. Re-run the administrator installer and review .ari-build/windows-runtime-broker/service-install-result.json.",
  );
}
const { stdout, stderr } = await execFileAsync(binary, ["--probe"], {
  windowsHide: true,
  timeout: 10_000,
  maxBuffer: 16 * 1024,
});
if (stderr.trim()) throw new Error("The Runtime Broker probe wrote stderr.");
const receipt = JSON.parse(stdout);
const expected = {
  schemaVersion: 1,
  serviceBoundaryReady: true,
  explicitDacl: true,
  remoteClientsRejected: true,
  clientSidVerified: true,
  restrictedServiceSid: true,
  restrictedClientToken: true,
  restrictedClientLaunch: true,
  runtimeLaunchEnabled: false,
  productionReady: false,
  realProviderCalls: 0,
};
for (const [key, value] of Object.entries(expected)) {
  if (receipt[key] !== value) {
    throw new Error(`The Runtime Broker service probe failed at ${key}.`);
  }
}
process.stdout.write(`${JSON.stringify(receipt)}\n`);
