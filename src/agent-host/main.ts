import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { AgentHostDatabase } from "./database";
import { AgentHostServer } from "./server";

async function main(): Promise<void> {
  const token = process.env.ARI_AGENT_HOST_TOKEN?.trim();
  if (!token) throw new Error("ARI_AGENT_HOST_TOKEN is required.");
  const port = positivePort(process.env.ARI_AGENT_HOST_PORT, 3210);
  const databasePath = path.resolve(
    process.env.ARI_AGENT_HOST_DB?.trim() ||
      path.join(os.homedir(), ".ari", "agent-host", "ari-agent-host.db"),
  );
  const database = new AgentHostDatabase(databasePath);
  const server = new AgentHostServer({
    database,
    token,
    hostId: randomUUID(),
    port,
  });

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => undefined);
    database.close();
  };
  process.once("SIGINT", () => void close().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void close().finally(() => process.exit(0)));
  process.once("uncaughtException", (error) => {
    console.error(`Agent Host stopped after an uncaught exception: ${safeError(error)}`);
    void close().finally(() => process.exit(1));
  });
  process.once("unhandledRejection", (error) => {
    console.error(`Agent Host stopped after an unhandled rejection: ${safeError(error)}`);
    void close().finally(() => process.exit(1));
  });

  await server.start();
  const health = server.service.health();
  console.log(
    `Ari Agent Host ${health.hostVersion} listening on 127.0.0.1:${port} (protocol ${health.protocolVersion}, schema ${health.schemaVersion}).`,
  );
}

function positivePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("ARI_AGENT_HOST_PORT must be a valid TCP port.");
  }
  return port;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

void main().catch((error) => {
  console.error(`Ari Agent Host failed to start: ${safeError(error)}`);
  process.exitCode = 1;
});
