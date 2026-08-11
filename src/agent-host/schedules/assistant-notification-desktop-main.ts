import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcResponseSchema,
  type RpcMethod,
} from "../protocol";
import {
  assistantNotificationDeliveryAckResultSchema,
  assistantNotificationDeliveryClaimResultSchema,
  assistantNotificationDeliveryDeferResultSchema,
} from "./assistant-notification-protocol";
import {
  consumeAssistantDesktopNotifications,
  type AssistantDesktopNotificationEnvelope,
  type AssistantDesktopNotificationHostClient,
} from "./assistant-notification-desktop-consumer";
import { assistantDesktopConsumerStatusSignature } from "./assistant-notification-desktop-status";

const POLL_INTERVAL_MS = 3_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const startedAt = new Date().toISOString();
let stopping = false;

async function main(): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("The desktop notification consumer requires Windows.");
  }
  const baseUrl = exactLoopbackUrl(required("ARI_AGENT_HOST_URL"));
  const token = required("ARI_AGENT_HOST_TOKEN");
  if (Buffer.byteLength(token, "utf8") < 32) {
    throw new Error("The Agent Host token is invalid.");
  }
  const statusFile = boundedRuntimePath(required("ARI_DESKTOP_NOTIFICATION_STATUS_FILE"));
  const stopFile = boundedRuntimePath(required("ARI_DESKTOP_NOTIFICATION_STOP_FILE"));
  const statusKey = required("ARI_DESKTOP_NOTIFICATION_STATUS_KEY");
  if (Buffer.byteLength(statusKey, "utf8") < 32) {
    throw new Error("The desktop status key is invalid.");
  }
  const adapterScript = path.resolve(required("ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT"));
  const independent = process.env.ARI_DESKTOP_NOTIFICATION_INDEPENDENT === "1";
  const parentPid = independent
    ? undefined
    : positivePid(required("ARI_DESKTOP_NOTIFICATION_PARENT_PID"));
  if (path.basename(adapterScript) !== "show-windows-desktop-notification.ps1") {
    throw new Error("The desktop notification adapter script is invalid.");
  }
  await stat(adapterScript);
  await mkdir(path.dirname(statusFile), { recursive: true });
  await rm(stopFile, { force: true });

  const client = new PrivateNotificationHostClient(baseUrl, token);
  const adapter = new WindowsUserSessionBalloonAdapter(adapterScript);
  let nextHeartbeatAt = 0;
  try {
    while (
      !stopping &&
      (parentPid === undefined || processAlive(parentPid)) &&
      !(await exists(stopFile))
    ) {
      const now = Date.now();
      if (now >= nextHeartbeatAt) {
        await writeStatus(statusFile, statusKey, now);
        nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
      }
      try {
        const result = await consumeAssistantDesktopNotifications({
          client,
          adapter,
          limit: 1,
          leaseMs: 60_000,
          retryDelayMs: 60_000,
        });
        if (result.claimed > 0) {
          process.stdout.write(`${JSON.stringify({
            event: "desktop-notification-delivery",
            ...result,
          })}\n`);
        }
      } catch {
        // Host restart and brief transport failures are expected. No prompt,
        // token or native adapter error is ever copied to this log boundary.
      }
      await delay(POLL_INTERVAL_MS);
    }
  } finally {
    await rm(statusFile, { force: true }).catch(() => undefined);
  }
}

class PrivateNotificationHostClient implements AssistantDesktopNotificationHostClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async claimAssistantNotificationDeliveries(params: Parameters<
    AssistantDesktopNotificationHostClient["claimAssistantNotificationDeliveries"]
  >[0]) {
    return assistantNotificationDeliveryClaimResultSchema.parse(
      await this.rpc("assistant.notification.delivery.claim", params),
    );
  }

  async acknowledgeAssistantNotificationDelivery(params: Parameters<
    AssistantDesktopNotificationHostClient["acknowledgeAssistantNotificationDelivery"]
  >[0]) {
    return assistantNotificationDeliveryAckResultSchema.parse(
      await this.rpc(
        "assistant.notification.delivery.ack",
        params,
        params.idempotencyKey,
      ),
    );
  }

  async deferAssistantNotificationDelivery(params: Parameters<
    AssistantDesktopNotificationHostClient["deferAssistantNotificationDelivery"]
  >[0]) {
    return assistantNotificationDeliveryDeferResultSchema.parse(
      await this.rpc(
        "assistant.notification.delivery.defer",
        params,
        params.idempotencyKey,
      ),
    );
  }

  private async rpc(
    method: RpcMethod,
    params: unknown,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const requestId = randomUUID();
    const response = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        method,
        params,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    const payload = rpcResponseSchema.parse(await response.json());
    if (payload.requestId !== requestId || !payload.ok) {
      throw new Error("The Agent Host rejected the desktop delivery operation.");
    }
    return payload.result;
  }
}

class WindowsUserSessionBalloonAdapter {
  constructor(private readonly scriptPath: string) {}

  display(envelope: AssistantDesktopNotificationEnvelope): Promise<{
    displayed: true;
    deliveryId: string;
  }> {
    return new Promise((resolve, reject) => {
      const systemRoot = process.env.SystemRoot || process.env.WINDIR;
      if (!systemRoot) return reject(new Error("Windows system root is unavailable."));
      const executable = path.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const child = spawn(executable, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        this.scriptPath,
      ], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: allowlistedWindowsEnvironment(),
      });
      const stdout: Buffer[] = [];
      let byteCount = 0;
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("The desktop display adapter timed out."));
      }, 8_000);
      child.stdout.on("data", (chunk: Buffer) => {
        byteCount += chunk.byteLength;
        if (byteCount <= 2_048) stdout.push(chunk);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || byteCount > 2_048) {
          return reject(new Error("The desktop display adapter failed."));
        }
        try {
          const receipt = JSON.parse(Buffer.concat(stdout).toString("utf8"));
          if (
            receipt?.schemaVersion !== 1 ||
            receipt?.displayed !== true ||
            receipt?.deliveryId !== envelope.deliveryId
          ) {
            throw new Error("receipt mismatch");
          }
          resolve({ displayed: true, deliveryId: envelope.deliveryId });
        } catch {
          reject(new Error("The desktop display receipt is invalid."));
        }
      });
      child.stdin.end(`${JSON.stringify(envelope)}\n`, "utf8");
    });
  }
}

async function writeStatus(file: string, key: string, now: number) {
  const unsigned = {
    schemaVersion: 1 as const,
    consumerId: "ari-desktop-notification-v1" as const,
    pid: process.pid,
    startedAt,
    heartbeatAt: new Date(now).toISOString(),
    adapter: "windows-user-session-balloon-v1" as const,
  };
  const status = {
    ...unsigned,
    signature: assistantDesktopConsumerStatusSignature(unsigned, key),
  };
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(status), { mode: 0o600 });
  await rename(temporary, file);
}

function allowlistedWindowsEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    ...Object.fromEntries([
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    ].flatMap((name) => process.env[name] ? [[name, process.env[name]]] : [])),
  };
}

function boundedRuntimePath(value: string): string {
  const root = path.resolve(process.cwd(), ".ari-build", "desktop-notifications");
  const candidate = path.resolve(value);
  const relative = path.relative(root, candidate);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("The desktop notification runtime path is invalid.");
  }
  return candidate;
}

function exactLoopbackUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("The Agent Host URL must be exact loopback HTTP.");
  }
  return url.origin;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function positivePid(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("The desktop notification parent PID is invalid.");
  }
  return parsed;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

void main().catch(() => {
  process.exitCode = 1;
});
