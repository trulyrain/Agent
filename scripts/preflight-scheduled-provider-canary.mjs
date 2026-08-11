import { access, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const allowedRoot = path.join(
  root,
  ".ari-build",
  "scheduled-provider-canary",
);
const requestedRoot = path.resolve(
  process.env.ARI_SCHEDULE_CANARY_ROOT ?? allowedRoot,
);
const providerId = process.env.ARI_SCHEDULE_CANARY_PROVIDER_ID;
const modelId = process.env.ARI_SCHEDULE_CANARY_MODEL_ID;
const confirmation = process.env.ARI_SCHEDULE_CANARY_CONFIRM;
const expectedConfirmation = "I_ACCEPT_THREE_REAL_PROVIDER_CALLS";
const issues = [];

if (!samePath(requestedRoot, allowedRoot)) {
  issues.push("canary_root_not_isolated");
}
if (!providerId || !/^[a-z0-9][a-z0-9._:-]{1,199}$/u.test(providerId)) {
  issues.push("provider_id_missing_or_invalid");
}
if (!modelId || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(modelId)) {
  issues.push("model_id_missing_or_invalid");
}
if (confirmation !== expectedConfirmation) {
  issues.push("explicit_real_call_confirmation_missing");
}

let rootReady = false;
if (issues.length === 0) {
  await mkdir(requestedRoot, { recursive: true });
  const actual = await realpath(requestedRoot);
  rootReady = samePath(actual, allowedRoot);
  if (!rootReady) issues.push("canary_root_realpath_changed");
}

const sourceGuard = [
  path.join(root, "src", "server", "agent-host", "scheduled-execution-worker.ts"),
  path.join(root, "src", "server", "runtime.ts"),
  path.join(root, "src", "agent-host", "schedules", "assistant-schedule-protocol.ts"),
];
for (const file of sourceGuard) {
  try {
    await access(file);
  } catch {
    issues.push("scheduled_execution_source_missing");
    break;
  }
}

const ready = issues.length === 0 && rootReady;
process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  ready,
  isolatedCanaryRoot: samePath(requestedRoot, allowedRoot),
  providerSelected: Boolean(providerId),
  modelSelected: Boolean(modelId),
  explicitThreeCallConfirmation: confirmation === expectedConfirmation,
  expectedProviderCallUpperBound: 3,
  requestPolicy: "fixed-content-free-canary-v1",
  workspacePolicy: "isolated-read-only",
  durableSettlementRequired: true,
  usageTelemetryRequired: true,
  realProviderCalls: 0,
  issues,
})}\n`);

if (!ready) process.exitCode = 2;

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}
