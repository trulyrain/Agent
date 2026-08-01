import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostClient, AgentHostClientError } from "@/server/agent-host/client";

import { AgentHostDatabase } from "./database";
import { AGENT_HOST_PROTOCOL_VERSION } from "./protocol";
import {
  AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT,
  AgentHostServer,
} from "./server";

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
  it.each([4190, 6000, 6679])(
    "rejects Fetch-blocked explicit loopback port %i",
    async (port) => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), "ari-host-server-port-"),
      );
      const database = new AgentHostDatabase(path.join(directory, "host.db"));
      resources.push({ database, directory });

      expect(() => new AgentHostServer({
        database,
        token: TOKEN,
        hostId: "host-browser-port-test",
        port,
      })).toThrow(/port is not browser-safe/iu);
    },
  );

  it("gates ordinary startup routes while keeping authenticated launcher shutdown reachable", async () => {
    let shutdownRequests = 0;
    const { server } = await unstartedServer({
      requestLauncherShutdown: async () => {
        shutdownRequests += 1;
      },
    });
    const originalStart = server.service.start.bind(server.service);
    let releaseServiceStart!: () => void;
    const serviceGate = new Promise<void>((resolve) => {
      releaseServiceStart = resolve;
    });
    vi.spyOn(server.service, "start").mockImplementation(async () => {
      await serviceGate;
      await originalStart();
    });

    const start = server.start();
    await waitUntil(() => {
      try {
        void server.url;
        return true;
      } catch {
        return false;
      }
    });

    const ordinaryResponses = await Promise.all([
      fetch(`${server.url}/health`),
      fetch(`${server.url}/rpc`, { method: "POST" }),
    ]);
    for (const response of ordinaryResponses) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "Agent Host is starting.",
      });
    }

    const unauthenticated = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      { method: "POST" },
    );
    expect(unauthenticated.status).toBe(401);

    const shutdown = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(shutdown.status).toBe(202);
    expect(await shutdown.json()).toEqual({
      schemaVersion: 1,
      accepted: true,
    });
    await waitUntil(() => shutdownRequests === 1);

    releaseServiceStart();
    await expect(start).resolves.toBeUndefined();
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
  });

  it("keeps closing sticky when close wins before listener binding", async () => {
    const reserved = createNetServer();
    await listen(reserved, 0);
    const address = reserved.address();
    if (!address || typeof address === "string") {
      throw new Error("The reserved listener did not receive a TCP port.");
    }
    const port = address.port;
    await closeNetServer(reserved);

    const { server, database } = await unstartedServer({ port });
    const serviceStart = vi.spyOn(server.service, "start");
    const serviceStop = vi.spyOn(server.service, "stop");
    const registerHost = vi.spyOn(database, "registerHost");
    const acquireLease = vi.spyOn(database, "acquireLease");

    const start = server.start();
    const startFailure = expect(start).rejects.toMatchObject({
      code: "host_stopping",
    });
    await expect(server.close()).resolves.toBeUndefined();
    await startFailure;

    expect(serviceStart).not.toHaveBeenCalled();
    expect(serviceStop).not.toHaveBeenCalled();
    expect(registerHost).not.toHaveBeenCalled();
    expect(acquireLease).not.toHaveBeenCalled();
    expect(() => server.url).toThrow("Agent Host is not listening.");

    const rebound = createNetServer();
    try {
      await listen(rebound, port);
    } finally {
      await closeNetServer(rebound);
    }
  });

  it("serializes repeated launcher shutdown behind startup and never becomes ready", async () => {
    let server!: AgentHostServer;
    let shutdownRequests = 0;
    const fixture = await unstartedServer({
      requestLauncherShutdown: async () => {
        shutdownRequests += 1;
        await server.close();
      },
    });
    server = fixture.server;
    const enteredStart = deferred();
    const releaseStart = deferred();
    const events: string[] = [];
    const originalStart = server.service.start.bind(server.service);
    const originalStop = server.service.stop.bind(server.service);
    const serviceStart = vi
      .spyOn(server.service, "start")
      .mockImplementation(async () => {
        events.push("start-enter");
        enteredStart.resolve();
        await releaseStart.promise;
        await originalStart();
        events.push("start-exit");
      });
    const serviceStop = vi
      .spyOn(server.service, "stop")
      .mockImplementation(async () => {
        events.push("stop-enter");
        await originalStop();
        events.push("stop-exit");
      });

    const start = server.start();
    const startFailure = expect(start).rejects.toMatchObject({
      code: "host_stopping",
    });
    await enteredStart.promise;
    const url = server.url;
    const port = Number.parseInt(new URL(url).port, 10);

    const shutdowns = await Promise.all([
      fetch(`${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
      fetch(`${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    ]);
    expect(shutdowns.map((response) => response.status)).toEqual([
      202,
      202,
    ]);
    await Promise.all(shutdowns.map((response) => response.arrayBuffer()));
    await waitUntil(() => shutdownRequests === 2);
    expect(serviceStart).toHaveBeenCalledTimes(1);
    expect(serviceStop).not.toHaveBeenCalled();

    const ordinary = await fetch(`${url}/health`);
    expect(ordinary.status).toBe(503);
    expect(await ordinary.json()).toEqual({
      error: "Agent Host is stopping.",
    });

    releaseStart.resolve();
    await startFailure;
    await waitUntil(() => {
      try {
        void server.url;
        return false;
      } catch {
        return true;
      }
    });

    expect(serviceStop).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "start-enter",
      "start-exit",
      "stop-enter",
      "stop-exit",
    ]);

    const rebound = createNetServer();
    try {
      await listen(rebound, port);
    } finally {
      await closeNetServer(rebound);
    }
  });

  it("drains an admitted failing request before stopping the service", async () => {
    let launcherRequests = 0;
    const { server } = await runningServer({
      requestLauncherShutdown: async () => {
        launcherRequests += 1;
      },
    });
    const requestEntered = deferred();
    const releaseRequest = deferred();
    const originalStop = server.service.stop.bind(server.service);
    const serviceStop = vi
      .spyOn(server.service, "stop")
      .mockImplementation(originalStop);
    vi.spyOn(server.service, "handle").mockImplementationOnce(
      async () => {
        requestEntered.resolve();
        await releaseRequest.promise;
        throw new Error("synthetic admitted request failure");
      },
    );

    const url = server.url;
    const admitted = fetch(`${url}/rpc`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "admitted-request-drain",
        method: "host.status",
        params: {},
      }),
    });
    await requestEntered.promise;

    const closing = server.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(serviceStop).not.toHaveBeenCalled();

    const rejectedOrdinary = await fetch(`${url}/health`);
    expect(rejectedOrdinary.status).toBe(503);
    const launcher = await fetch(
      `${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(launcher.status).toBe(202);
    await launcher.arrayBuffer();
    await waitUntil(() => launcherRequests === 1);
    expect(serviceStop).not.toHaveBeenCalled();

    releaseRequest.resolve();
    expect((await admitted).status).toBe(500);
    await expect(closing).resolves.toBeUndefined();
    expect(serviceStop).toHaveBeenCalledTimes(1);
    expect(() => server.url).toThrow("Agent Host is not listening.");
  });

  it("does not start or mutate the service when listener binding fails", async () => {
    const blocker = createNetServer();
    await listen(blocker, 0);
    const address = blocker.address();
    if (!address || typeof address === "string") {
      throw new Error("The blocker did not receive a TCP port.");
    }
    try {
      const { server, database } = await unstartedServer({
        port: address.port,
      });
      const serviceStart = vi.spyOn(server.service, "start");
      const serviceStop = vi.spyOn(server.service, "stop");
      const registerHost = vi.spyOn(database, "registerHost");
      const acquireLease = vi.spyOn(database, "acquireLease");

      await expect(server.start()).rejects.toThrow();

      expect(serviceStart).not.toHaveBeenCalled();
      expect(serviceStop).not.toHaveBeenCalled();
      expect(registerHost).not.toHaveBeenCalled();
      expect(acquireLease).not.toHaveBeenCalled();
      expect(() => server.url).toThrow("Agent Host is not listening.");
    } finally {
      await closeNetServer(blocker);
    }
  });

  it("stops the partial service and closes the listener when service startup fails", async () => {
    const { server } = await unstartedServer();
    let boundPort = 0;
    const serviceStart = vi
      .spyOn(server.service, "start")
      .mockImplementation(async () => {
        boundPort = Number.parseInt(new URL(server.url).port, 10);
        throw new Error("synthetic service startup failure");
      });
    const serviceStop = vi
      .spyOn(server.service, "stop")
      .mockResolvedValue(undefined);

    await expect(server.start()).rejects.toThrow(
      "synthetic service startup failure",
    );

    expect(serviceStart).toHaveBeenCalledTimes(1);
    expect(serviceStop).toHaveBeenCalledTimes(1);
    expect(() => server.url).toThrow("Agent Host is not listening.");
    expect(boundPort).toBeGreaterThan(0);
    const rebound = createNetServer();
    try {
      await listen(rebound, boundPort);
    } finally {
      await closeNetServer(rebound);
    }
  });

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

  it("keeps the listener and retry path open when service drain fails", async () => {
    const { server } = await runningServer();
    const url = server.url;
    const originalStop = server.service.stop.bind(server.service);
    const stop = vi
      .spyOn(server.service, "stop")
      .mockRejectedValueOnce(new Error("synthetic drain failure"))
      .mockImplementation(originalStop);

    await expect(server.close()).rejects.toThrow(
      "synthetic drain failure",
    );
    expect(stop).toHaveBeenCalledTimes(1);
    expect(server.url).toBe(url);

    const stopping = await fetch(`${url}/health`);
    expect(stopping.status).toBe(503);
    expect(await stopping.json()).toEqual({
      error: "Agent Host is stopping.",
    });

    await expect(server.close()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(() => server.url).toThrow("Agent Host is not listening.");
  });

  it("accepts only an authenticated, strictly empty launcher shutdown request", async () => {
    let shutdownRequests = 0;
    const { server, database } = await runningServer({
      requestLauncherShutdown: async () => {
        shutdownRequests += 1;
      },
    });

    const unauthenticated = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      { method: "POST" },
    );
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.text()).not.toContain(TOKEN);

    const nonempty = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: "{}",
      },
    );
    expect(nonempty.status).toBe(400);
    expect(await nonempty.json()).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "launcher_shutdown_body_invalid" },
    });

    const wrongMethod = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(wrongMethod.status).toBe(404);

    const accepted = await fetch(
      `${server.url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(accepted.status).toBe(202);
    const acceptedText = await accepted.text();
    expect(JSON.parse(acceptedText)).toEqual({
      schemaVersion: 1,
      accepted: true,
    });
    expect(acceptedText).not.toContain(TOKEN);
    expect(acceptedText).not.toContain(database.filePath);
    await waitUntil(() => shutdownRequests === 1);
  });

  it("keeps only the authenticated launcher shutdown retry available after a drain failure", async () => {
    let server!: AgentHostServer;
    let database!: AgentHostDatabase;
    let shutdownRequests = 0;
    const fixture = await runningServer({
      requestLauncherShutdown: async () => {
        shutdownRequests += 1;
        await server.close();
        database.close();
      },
    });
    server = fixture.server;
    database = fixture.database;
    const originalStop = server.service.stop.bind(server.service);
    const stop = vi
      .spyOn(server.service, "stop")
      .mockRejectedValueOnce(new Error("synthetic launcher drain failure"))
      .mockImplementation(originalStop);
    const url = server.url;

    const first = await fetch(
      `${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(first.status).toBe(202);
    await first.arrayBuffer();
    await waitUntil(() => shutdownRequests === 1);
    expect(stop).toHaveBeenCalledTimes(1);

    const ordinaryRoute = await fetch(`${url}/health`);
    expect(ordinaryRoute.status).toBe(503);
    const unauthenticatedRetry = await fetch(
      `${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      { method: "POST" },
    );
    expect(unauthenticatedRetry.status).toBe(401);

    const retry = await fetch(
      `${url}${AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(retry.status).toBe(202);
    await retry.arrayBuffer();
    await waitUntil(() => shutdownRequests === 2);
    await waitUntil(() => {
      try {
        void server.url;
        return false;
      } catch {
        return true;
      }
    });
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

async function runningServer(options: {
  requestLauncherShutdown?: () => Promise<void>;
} = {}) {
  const fixture = await unstartedServer(options);
  await fixture.server.start();
  return fixture;
}

async function unstartedServer(options: {
  port?: number;
  requestLauncherShutdown?: () => Promise<void>;
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-server-"));
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-test-1",
    port: options.port ?? 0,
    leaseTtlMs: 30_000,
    requestLauncherShutdown: options.requestLauncherShutdown,
  });
  resources.push({ server, database, directory });
  return { server, database, directory };
}

async function listen(
  server: ReturnType<typeof createNetServer>,
  port: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function closeNetServer(
  server: ReturnType<typeof createNetServer>,
): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the launcher shutdown test state.");
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((settled) => {
    resolve = settled;
  });
  return { promise, resolve };
}
