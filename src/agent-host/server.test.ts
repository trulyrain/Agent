import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient, AgentHostClientError } from "@/server/agent-host/client";

import { AgentHostDatabase } from "./database";
import { AGENT_HOST_PROTOCOL_VERSION } from "./protocol";
import { AgentHostServer } from "./server";

const TOKEN = "unit-test-agent-host-token-00000000000000000000";
const resources: Array<{ server?: AgentHostServer; database?: AgentHostDatabase; directory?: string }> = [];

afterEach(async () => {
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    if (resource.server) await resource.server.close();
    resource.database?.close();
    if (resource.directory) await rm(resource.directory, { recursive: true, force: true });
  }
});

describe("AgentHostServer", () => {
  it("exposes safe health, rejects unauthenticated RPC and keeps token/path out of responses", async () => {
    const { server, database } = await runningServer();
    const healthResponse = await fetch(`${server.url}/health`);
    const healthText = await healthResponse.text();
    expect(healthResponse.status).toBe(200);
    expect(healthText).not.toContain(TOKEN);
    expect(healthText).not.toContain(database.filePath);

    const unauthorized = await fetch(`${server.url}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "unauthorized-request",
        method: "host.status",
        params: {},
      }),
    });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.text()).not.toContain(TOKEN);
  });

  it("preserves Host identity, lease and durable state when the Gateway client is recreated", async () => {
    const { server } = await runningServer();
    const firstGateway = new AgentHostClient({ baseUrl: server.url, token: TOKEN });
    const initial = await firstGateway.rpc<{ hostId: string; pid: number; lease: { held: boolean; epoch: number } }>("host.status");
    const transition = await firstGateway.rpc<{ eventId: string; replayed: boolean }>(
      "state.transition",
      {
        aggregateType: "run",
        aggregateId: "gateway-restart-run",
        expectedVersion: 0,
        nextState: "running",
        statePayload: { objective: "survive Gateway restart" },
        eventType: "run.started",
        eventPayload: {},
      },
      "gateway-restart-command-0001",
    );

    const restartedGateway = new AgentHostClient({ baseUrl: server.url, token: TOKEN });
    const after = await restartedGateway.rpc<typeof initial>("host.status");
    const events = await restartedGateway.rpc<Array<{ eventId: string }>>("outbox.list", {
      afterSequence: 0,
      limit: 20,
    });
    const replay = await restartedGateway.rpc<{ eventId: string; replayed: boolean }>(
      "state.transition",
      {
        aggregateType: "run",
        aggregateId: "gateway-restart-run",
        expectedVersion: 0,
        nextState: "running",
        statePayload: { objective: "survive Gateway restart" },
        eventType: "run.started",
        eventPayload: {},
      },
      "gateway-restart-command-0001",
    );

    expect(initial.lease.held).toBe(true);
    expect(after).toMatchObject({ hostId: initial.hostId, pid: initial.pid, lease: { held: true, epoch: initial.lease.epoch } });
    expect(events.map((event) => event.eventId)).toContain(transition.eventId);
    expect(replay).toMatchObject({ eventId: transition.eventId, replayed: true });
  });

  it("rejects non-loopback Gateway configuration and protocol mismatch", async () => {
    expect(() => new AgentHostClient({ baseUrl: "https://example.invalid", token: TOKEN })).toThrow(AgentHostClientError);
    const { server } = await runningServer();
    const response = await fetch(`${server.url}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        protocolVersion: 99,
        requestId: "protocol-mismatch",
        method: "host.status",
        params: {},
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(TOKEN);
  });

  it("keeps exactly one scheduler owner when two HTTP Host processes share a database", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-race-"));
    const filePath = path.join(directory, "host.db");
    const firstDatabase = new AgentHostDatabase(filePath);
    const secondDatabase = new AgentHostDatabase(filePath);
    const first = new AgentHostServer({
      database: firstDatabase,
      token: TOKEN,
      hostId: "host-race-a",
      port: 0,
      leaseTtlMs: 30_000,
    });
    const second = new AgentHostServer({
      database: secondDatabase,
      token: TOKEN,
      hostId: "host-race-b",
      port: 0,
      leaseTtlMs: 30_000,
    });
    resources.push({ directory }, { server: first, database: firstDatabase }, { server: second, database: secondDatabase });
    await Promise.all([first.start(), second.start()]);

    const ownership = [first.service.health().lease.held, second.service.health().lease.held];
    expect(ownership.filter(Boolean)).toHaveLength(1);
  });
});

async function runningServer() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-server-"));
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-test-1",
    port: 0,
    leaseTtlMs: 30_000,
  });
  resources.push({ server, database, directory });
  await server.start();
  return { server, database, directory };
}
