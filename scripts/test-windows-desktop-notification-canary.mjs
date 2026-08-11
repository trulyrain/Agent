import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AgentHostDatabase } from "../.ari-build/agent-host/database.js";
import { AgentHostServer } from "../.ari-build/agent-host/server.js";

if (process.platform !== "win32") {
  throw new Error("The Windows desktop notification canary requires Windows.");
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const canaryRoot = path.join(root, ".ari-build", "desktop-notifications", "canary");
const databasePath = path.join(canaryRoot, "agent-host.db");
const statusFile = path.join(root, ".ari-build", "desktop-notifications", "canary-status.json");
const stopFile = path.join(root, ".ari-build", "desktop-notifications", "canary.stop");
const consumerEntry = path.join(
  root,
  ".ari-build",
  "agent-host",
  "schedules",
  "assistant-notification-desktop-main.js",
);
const adapterScript = path.join(root, "scripts", "show-windows-desktop-notification.ps1");
const token = randomBytes(48).toString("base64url");
const statusKey = randomBytes(32).toString("base64url");
let database;
let server;
let consumer;
let notificationId;
let passed = false;

await rm(canaryRoot, { recursive: true, force: true });
await rm(statusFile, { force: true });
await rm(stopFile, { force: true });
await mkdir(canaryRoot, { recursive: true });

try {
  database = new AgentHostDatabase(databasePath);
  server = new AgentHostServer({
    database,
    token,
    hostId: randomUUID(),
    port: 0,
    assistantScheduleRequestDirectory: path.join(canaryRoot, "requests"),
  });
  await server.start();
  const policy = server.service.assistantNotifications.getPolicy();
  server.service.assistantNotifications.updatePolicy({
    idempotencyKey: "desktop-notification-canary-policy-0001",
    expectedVersion: policy.version,
    channels: { browser: false, desktop: true },
    quietHours: {
      enabled: false,
      startLocalTime: "22:00",
      endLocalTime: "07:00",
      timeZone: "Asia/Seoul",
    },
    timestamp: new Date().toISOString(),
  });
  const recorded = server.service.assistantNotifications.recordApprovalRequired({
    nowMs: Date.now(),
    projectId: "11111111-1111-4111-8111-111111111111",
    threadId: "22222222-2222-4222-8222-222222222222",
    runId: "33333333-3333-4333-8333-333333333333",
    planRevision: 1,
  });
  notificationId = recorded.notification.notificationId;

  consumer = spawn(process.execPath, [consumerEntry], {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ARI_AGENT_HOST_URL: server.url,
      ARI_AGENT_HOST_TOKEN: token,
      ARI_DESKTOP_NOTIFICATION_STATUS_FILE: statusFile,
      ARI_DESKTOP_NOTIFICATION_STATUS_KEY: statusKey,
      ARI_DESKTOP_NOTIFICATION_STOP_FILE: stopFile,
      ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT: adapterScript,
      ARI_DESKTOP_NOTIFICATION_PARENT_PID: String(process.pid),
    },
  });
  const safeOutput = [];
  capture(consumer.stdout, safeOutput);
  capture(consumer.stderr, safeOutput);
  const delivered = await waitForDelivered(
    server.service.assistantNotifications,
    notificationId,
    consumer,
    30_000,
  );
  passed = delivered?.deliveries.desktop.state === "delivered";
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    isolatedDatabase: true,
    userSessionConsumerStarted: true,
    nativeAdapter: "windows-user-session-balloon-v1",
    desktopDeliveryState: delivered?.deliveries.desktop.state ?? null,
    browserDeliveryState: delivered?.deliveries.browser.state ?? null,
    contentFreeDisplay: true,
    realProviderCalls: 0,
    canaryPassed: passed,
  })}\n`);
  if (!passed) process.exitCode = 2;
} finally {
  if (consumer && consumer.exitCode === null) {
    await writeFile(stopFile, "stop", "utf8").catch(() => undefined);
    await waitForExit(consumer, 10_000).catch(() => consumer.kill());
  }
  if (server) await server.close().catch(() => undefined);
  database?.close();
  await rm(canaryRoot, { recursive: true, force: true }).catch(() => undefined);
  await rm(statusFile, { force: true }).catch(() => undefined);
  await rm(stopFile, { force: true }).catch(() => undefined);
}

async function waitForDelivered(journal, id, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error("The desktop notification consumer exited early.");
    }
    const notification = journal.get(id);
    if (notification?.deliveries.desktop.state === "delivered") {
      return notification;
    }
    await delay(250);
  }
  throw new Error("The native desktop notification was not acknowledged.");
}

function capture(stream, target) {
  stream?.on("data", (chunk) => {
    if (target.length < 20) target.push(String(chunk).slice(0, 500));
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child stop timeout")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
