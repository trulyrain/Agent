import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import path from "node:path";
import process from "node:process";

const projectRoot = path.resolve(import.meta.dirname, "..");
const executable = path.resolve(
  process.argv[2] ??
    path.join(
      projectRoot,
      ".ari-build",
      "windows-runtime-broker",
      "ari-windows-runtime-broker-prototype.exe",
    ),
);
const safeEnvironment = Object.fromEntries(
  ["SystemRoot", "WINDIR", "TEMP", "TMP"].flatMap((name) =>
    process.env[name] ? [[name, process.env[name]]] : [],
  ),
);

if (process.platform !== "win32") {
  throw new Error("The Windows Runtime Broker prototype audit requires Windows.");
}

const selfTest = spawnSync(executable, ["--self-test"], {
  cwd: projectRoot,
  encoding: "utf8",
  env: safeEnvironment,
  timeout: 30_000,
  windowsHide: true,
});
if (selfTest.error) throw selfTest.error;
if (selfTest.status !== 0 || selfTest.signal) {
  throw new Error("The native Job Object self-test failed.");
}
const selfResult = parseSingleJsonLine(selfTest.stdout, "self-test");
assertExactResult(selfResult, {
  schemaVersion: 1,
  mode: "self-test",
  implementationKind: "native-prototype",
  productionReady: false,
  jobListBoundAtCreation: true,
  breakawayBlocked: true,
  brokerHandleDuplicationBlocked: true,
  sameUserBrokerTerminationAllowed: true,
  restrictedToken: true,
  lowIntegrity: true,
  environmentAllowlisted: true,
  terminateJobVerified: true,
  killOnJobCloseVerified: true,
  terminateFailureCode: "none",
  closeFailureCode: "none",
  success: true,
});
if (selfTest.stderr !== "") {
  throw new Error("The native Job Object self-test emitted diagnostic output.");
}

let broker;
let ready;
try {
  broker = spawn(executable, ["--hold-job"], {
    cwd: projectRoot,
    env: safeEnvironment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stderr = [];
  broker.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  ready = await readFirstJsonLine(broker, 10_000);
  assertReady(ready);
  if (!ready.processes.every(({ pid }) => isProcessAlive(pid))) {
    throw new Error("The synthetic descendant tree was not live before crash audit.");
  }
  if (!broker.kill()) {
    throw new Error("The native broker prototype could not be forcibly terminated.");
  }
  await withTimeout(once(broker, "exit"), 10_000, "broker_exit_timeout");
  await waitForProcessesToExit(
    ready.processes.map(({ pid }) => pid),
    10_000,
  );
  if (Buffer.concat(stderr).byteLength !== 0) {
    throw new Error("The native broker prototype emitted diagnostic output.");
  }
} finally {
  if (broker && broker.exitCode === null && broker.signalCode === null) {
    broker.kill();
    await withTimeout(once(broker, "exit"), 10_000, "broker_cleanup_timeout").catch(
      () => undefined,
    );
  }
  if (
    ready &&
    ready.processes.some(({ pid }) => isProcessAlive(pid))
  ) {
    const cleanup = spawnSync(
      executable,
      [
        "--cleanup-owned",
        ...ready.processes.flatMap(({ pid, creationTime }) => [
          String(pid),
          creationTime,
        ]),
      ],
      {
        cwd: projectRoot,
        env: safeEnvironment,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    if (cleanup.status !== 0) {
      throw new Error("Exact-identity cleanup of synthetic descendants failed.");
    }
  }
}

process.stdout.write(
  `${JSON.stringify({
    schemaVersion: 1,
    implementationKind: "native-prototype",
    productionReady: false,
    selfTest: "passed",
    forcedBrokerCrashOrphans: 0,
    realProviderCalls: 0,
  })}\n`,
);

function parseSingleJsonLine(value, label) {
  const lines = value.trimEnd().split(/\r?\n/u);
  if (lines.length !== 1 || !lines[0]) {
    throw new Error(`The ${label} returned an invalid line count.`);
  }
  try {
    return JSON.parse(lines[0]);
  } catch {
    throw new Error(`The ${label} returned invalid JSON.`);
  }
}

function assertExactResult(actual, expected) {
  if (
    !actual ||
    typeof actual !== "object" ||
    Array.isArray(actual) ||
    JSON.stringify(actual) !== JSON.stringify(expected)
  ) {
    throw new Error("The native self-test result did not match its strict contract.");
  }
}

function assertReady(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.schemaVersion !== 1 ||
    value.event !== "ready" ||
    value.implementationKind !== "native-prototype" ||
    value.productionReady !== false ||
    value.breakawayBlocked !== true ||
    value.brokerHandleDuplicationBlocked !== true ||
    value.sameUserBrokerTerminationAllowed !== true ||
    value.restrictedToken !== true ||
    value.lowIntegrity !== true ||
    value.environmentAllowlisted !== true ||
    !Number.isSafeInteger(value.rootPid) ||
    value.rootPid < 1 ||
    !Number.isSafeInteger(value.leafPid) ||
    value.leafPid < 1 ||
    value.rootPid === value.leafPid ||
    !/^\d{1,20}$/u.test(value.rootCreationTime) ||
    !/^\d{1,20}$/u.test(value.leafCreationTime) ||
    !Array.isArray(value.processes) ||
    value.processes.length < 2 ||
    value.processes.length > 32
  ) {
    throw new Error("The native broker ready receipt was invalid.");
  }
  const processIds = new Set();
  for (const processIdentity of value.processes) {
    if (
      !processIdentity ||
      typeof processIdentity !== "object" ||
      Array.isArray(processIdentity) ||
      !Number.isSafeInteger(processIdentity.pid) ||
      processIdentity.pid < 1 ||
      !/^\d{1,20}$/u.test(processIdentity.creationTime) ||
      processIds.has(processIdentity.pid)
    ) {
      throw new Error("The native broker process list was invalid.");
    }
    processIds.add(processIdentity.pid);
  }
  if (!processIds.has(value.rootPid) || !processIds.has(value.leafPid)) {
    throw new Error("The native broker process list omitted its synthetic tree.");
  }
}

async function readFirstJsonLine(child, timeoutMs) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    const result = await withTimeout(
      Promise.race([
        once(lines, "line").then(([line]) => parseSingleJsonLine(`${line}\n`, "ready")),
        once(child, "exit").then(() => {
          throw new Error("The native broker exited before its ready receipt.");
        }),
      ]),
      timeoutMs,
      "broker_ready_timeout",
    );
    return result;
  } finally {
    lines.close();
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitForProcessesToExit(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isProcessAlive(pid))) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Synthetic descendants survived the broker crash deadline.");
}

async function withTimeout(operation, timeoutMs, code) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
