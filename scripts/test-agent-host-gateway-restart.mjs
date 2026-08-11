import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";

const repositoryRoot = process.cwd();
const expectedHostVersion = "0.4.12-ac10g12";
const expectedProtocolVersion = 9;
const expectedSchemaVersion = 11;
const hostEntry = path.join(repositoryRoot, ".ari-build", "agent-host", "main.js");
const gatewayEntry = path.join(repositoryRoot, "scripts", "ari-web-server.mjs");
const nextBuildId = path.join(repositoryRoot, ".next", "BUILD_ID");
if (!existsSync(hostEntry) || !existsSync(gatewayEntry) || !existsSync(nextBuildId)) {
  throw new Error("Agent Host and custom Next server builds are required before the restart test.");
}
assertHostVersionMismatchFailsClosed();

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "ari-gateway-restart-"));
const token = randomBytes(48).toString("base64url");
const hostPort = await availablePort();
let gatewayPort = await availablePort();
while (gatewayPort === hostPort) gatewayPort = await availablePort();
const children = [];

try {
  const host = startChild(hostEntry, {
    ARI_AGENT_HOST_TOKEN: token,
    ARI_AGENT_HOST_PORT: String(hostPort),
    ARI_AGENT_HOST_DB: path.join(temporaryRoot, "host", "agent-host.db"),
  });
  children.push(host);
  const initialHost = await waitForJson(
    `http://127.0.0.1:${hostPort}/health`,
    30_000,
    host,
  );
  assert(initialHost.status === "ok", "Agent Host did not acquire the scheduler lease.");
  assertCurrentHostContract(initialHost, "Initial Agent Host");

  let gateway = startGateway();
  children.push(gateway);
  const initialGateway = await waitForJson(
    `http://127.0.0.1:${gatewayPort}/api/agent-host/health`,
    45_000,
    gateway,
  );
  assert(initialGateway.status === "ready", "Initial Gateway did not see a ready Agent Host.");
  assertCurrentHostContract(initialGateway.health, "Initial Gateway");

  const transition = await rpc("state.transition", {
    aggregateType: "run",
    aggregateId: "gateway-process-restart-run",
    expectedVersion: 0,
    nextState: "running",
    statePayload: { objective: "survive a real Gateway process restart" },
    eventType: "run.started",
    eventPayload: { source: "process-level-test" },
  }, "gateway-process-restart-command-0001");

  await stopChild(gateway);
  children.splice(children.indexOf(gateway), 1);
  const hostWhileGatewayDown = await waitForJson(
    `http://127.0.0.1:${hostPort}/health`,
    5_000,
  );
  assertCurrentHostContract(hostWhileGatewayDown, "Agent Host while Gateway was down");
  assert(hostWhileGatewayDown.pid === initialHost.pid, "Agent Host PID changed while Gateway was down.");
  assert(hostWhileGatewayDown.lease?.epoch === initialHost.lease?.epoch, "Scheduler lease epoch changed while Gateway was down.");

  gateway = startGateway();
  children.push(gateway);
  const restartedGateway = await waitForJson(
    `http://127.0.0.1:${gatewayPort}/api/agent-host/health`,
    45_000,
    gateway,
  );
  assertCurrentHostContract(restartedGateway.health, "Restarted Gateway");
  const events = await rpc("outbox.list", { afterSequence: 0, limit: 20 });
  assert(restartedGateway.health?.pid === initialHost.pid, "Restarted Gateway attached to a different Host PID.");
  assert(restartedGateway.health?.hostId === initialHost.hostId, "Restarted Gateway attached to a different Host identity.");
  assert(
    Array.isArray(events) && events.some((event) => event.eventId === transition.eventId),
    "Durable Run event was lost across Gateway restart.",
  );

  console.log(
    JSON.stringify({
      status: "passed",
      hostPidStable: true,
      hostIdentityStable: true,
      leaseEpochStable: true,
      durableEventRecovered: true,
      hostVersion: expectedHostVersion,
      protocolVersion: expectedProtocolVersion,
      schemaVersion: expectedSchemaVersion,
    }),
  );
} finally {
  for (const child of children.reverse()) await stopChild(child);
  await rm(temporaryRoot, { recursive: true, force: true });
}

function startGateway() {
  return startChild(
    gatewayEntry,
    {
      NODE_ENV: "production",
      ARI_AGENT_HOST_URL: `http://127.0.0.1:${hostPort}`,
      ARI_AGENT_HOST_TOKEN: token,
      ARI_AGENT_HOST_TIMEOUT_MS: "5000",
      ARI_DATA_DIR: path.join(temporaryRoot, "json"),
      ARI_WORKSPACE_ROOT: path.join(temporaryRoot, "workspaces"),
      ARI_DEMO_MODE: "true",
      LOCAL_LLM_ENABLED: "false",
      CODEX_WORKER_ENABLED: "false",
    },
    ["--hostname", "127.0.0.1", "--port", String(gatewayPort)],
  );
}

function startChild(entry, extraEnvironment, args = []) {
  const output = [];
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: repositoryRoot,
    env: childEnvironment(extraEnvironment),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  capture(child.stdout, output);
  capture(child.stderr, output);
  child.safeOutput = output;
  child.once("error", (error) => {
    child.safeSpawnError = safeError(error);
  });
  return child;
}

function childEnvironment(extra) {
  const allowed = [
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATH",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
  ];
  const environment = {};
  for (const key of allowed) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  return { ...environment, ...extra };
}

async function rpc(method, params, idempotencyKey) {
  const response = await fetch(`http://127.0.0.1:${hostPort}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      protocolVersion: expectedProtocolVersion,
      requestId: randomUUID(),
      method,
      params,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),
    redirect: "error",
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(`Agent Host RPC '${method}' failed with HTTP ${response.status}.`);
  }
  return payload.result;
}

async function waitForJson(url, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { cache: "no-store", redirect: "error" });
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const diagnostic = safeChildDiagnostic(child);
  throw new Error(
    `Timed out waiting for a local process endpoint: ${safeError(lastError)}${diagnostic ? ` (${diagnostic})` : ""}`,
  );
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  let exit = waitForExit(child, 5_000);
  child.kill("SIGTERM");
  if (await exit) return;
  exit = waitForExit(child, 5_000);
  child.kill("SIGKILL");
  if (!(await exit)) {
    throw new Error("A local test child process did not exit after termination.");
  }
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return true;
  return Promise.race([
    once(child, "exit").then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

function capture(stream, output) {
  stream?.on("data", (chunk) => {
    output.push(String(chunk).slice(0, 2_000));
    if (output.length > 20) output.shift();
  });
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (!port) throw new Error("Could not reserve a loopback test port.");
  return port;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertCurrentHostContract(health, label) {
  assert(
    health?.hostVersion === expectedHostVersion,
    `${label} did not negotiate exact Agent Host version ${expectedHostVersion}.`,
  );
  assert(
    health?.protocolVersion === expectedProtocolVersion,
    `${label} did not negotiate Agent Host protocol ${expectedProtocolVersion}.`,
  );
  assert(
    health?.schemaVersion === expectedSchemaVersion,
    `${label} did not negotiate Agent Host schema ${expectedSchemaVersion}.`,
  );
}

function assertHostVersionMismatchFailsClosed() {
  let rejected = false;
  try {
    assertCurrentHostContract({
      hostVersion: `${expectedHostVersion}-stale`,
      protocolVersion: expectedProtocolVersion,
      schemaVersion: expectedSchemaVersion,
    }, "Synthetic incompatible Agent Host");
  } catch {
    rejected = true;
  }
  assert(
    rejected,
    "The Gateway restart contract accepted an incompatible Agent Host version.",
  );
}

function safeError(error) {
  if (!(error instanceof Error)) return "UnknownError";
  return /^HTTP \d{3}$/u.test(error.message) ? error.message : error.name;
}

function safeChildDiagnostic(child) {
  if (!child) return "";
  const output = child.safeOutput
    .slice(-3)
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, "[redacted]")
    .slice(0, 500);
  return [
    child.safeSpawnError ? `spawn=${child.safeSpawnError}` : "",
    child.exitCode !== null ? `exit=${child.exitCode}` : "",
    child.signalCode ? `signal=${child.signalCode}` : "",
    output,
  ].filter(Boolean).join(" ");
}
