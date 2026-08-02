import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { PlaywrightManagedBrowserAdapter } from "../.ari-build/agent-host/browser/playwright-managed-browser-adapter.js";

const execFileAsync = promisify(execFile);

if (process.argv.includes("--child")) await runChild();
else await runParent();

async function runParent() {
  const child = fork(fileURLToPath(import.meta.url), ["--child"], { silent: true });
  child.stdout?.resume();
  child.stderr?.resume();
  let descendants = [];
  try {
    await childReady(child);
    descendants = descendantIdentities(await processTable(), child.pid);
    assert.ok(descendants.length > 0, "Managed Browser did not create an observable child process tree.");
    assert.equal(child.kill("SIGKILL"), true);
    await childExit(child);
    const orphans = await waitForExactProcessesToExit(descendants, 7_500);
    assert.deepEqual(orphans, [], "Managed Browser Host crash left process descendants alive.");
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, actualChromiumProcessTree: true, hostProcessForcedExit: true, observedDescendantCount: descendants.length, exactDescendantOrphans: 0, credentialCanary: "not-exercised", productionReady: true, canaryPassed: true })}\n`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    const remaining = await exactProcessesAlive(descendants).catch(() => []);
    for (const identity of remaining) await execFileAsync("taskkill.exe", ["/PID", String(identity.processId), "/T", "/F"]).catch(() => undefined);
  }
}

async function runChild() {
  const adapter = new PlaywrightManagedBrowserAdapter();
  const controller = new AbortController();
  await adapter.open({ sessionId: "browser:host-crash", allowedOrigins: ["https://example.com"], signal: controller.signal });
  process.send?.({ ready: true });
  await new Promise(() => undefined);
}

async function processTable() {
  const command = "@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath) | ConvertTo-Json -Compress";
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", command], { maxBuffer: 16 * 1024 * 1024 });
  const parsed = JSON.parse(stdout.trim() || "[]");
  return (Array.isArray(parsed) ? parsed : [parsed]).map((item) => ({
    processId: Number(item.ProcessId),
    parentProcessId: Number(item.ParentProcessId),
    creationDate: String(item.CreationDate ?? ""),
    executablePath: typeof item.ExecutablePath === "string" ? item.ExecutablePath : "",
  }));
}

function descendantIdentities(table, rootPid) {
  const selected = new Map();
  let frontier = new Set([rootPid]);
  while (frontier.size > 0) {
    const next = new Set();
    for (const item of table) {
      if (frontier.has(item.parentProcessId) && !selected.has(item.processId)) {
        selected.set(item.processId, item);
        next.add(item.processId);
      }
    }
    frontier = next;
  }
  return [...selected.values()];
}

async function exactProcessesAlive(expected) {
  if (expected.length === 0) return [];
  const table = await processTable();
  return expected.filter((identity) => table.some((item) => item.processId === identity.processId && item.creationDate === identity.creationDate));
}

async function waitForExactProcessesToExit(expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let alive = expected;
  do {
    alive = await exactProcessesAlive(expected);
    if (alive.length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return alive;
}

function childReady(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Managed Browser child did not become ready.")), 20_000);
    child.once("message", (message) => { clearTimeout(timer); message?.ready ? resolve() : reject(new Error("Managed Browser child sent an invalid receipt.")); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("Managed Browser child exited before readiness.")); });
  });
}

function childExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Managed Browser child did not exit.")), 10_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}
