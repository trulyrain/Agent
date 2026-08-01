import http from "node:http";
import net from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  attachRemoteWebSocket,
  encodeWebSocketFrame,
  validUpgradeRequest,
} from "./lib/remote-websocket.mjs";

const servers = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise((resolve) => server.close(resolve)),
    ),
  );
});

describe("AC-07C4 authenticated remote WebSocket", () => {
  it("requires exact same-origin WebSocket upgrade fields", () => {
    const baseUrl = "http://127.0.0.1:3100";
    const request = {
      method: "GET",
      headers: {
        upgrade: "websocket",
        connection: "keep-alive, Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.alloc(16, 0x11).toString("base64"),
        "sec-fetch-site": "same-origin",
        origin: baseUrl,
      },
    };
    expect(validUpgradeRequest(request, baseUrl)).toBe(true);
    expect(
      validUpgradeRequest(
        { ...request, headers: { ...request.headers, origin: "https://evil.example" } },
        baseUrl,
      ),
    ).toBe(false);
  });

  it("authenticates through the Host-backed session route and closes after revoke", async () => {
    const server = http.createServer((_request, response) => response.end("ok"));
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    let revoked = false;
    let inspections = 0;
    const realtime = attachRemoteWebSocket(server, {
      baseUrl,
      pollIntervalMs: 20,
      invalidateIntervalMs: 20,
      fetchImpl: async (_url, init) => {
        inspections += 1;
        expect(init.headers.cookie).toBe("ari_remote_session=opaque-token");
        if (revoked) return new Response("{}", { status: 409 });
        return Response.json({
          remoteSession: {
            schemaVersion: 1,
            session: {
              id: "20000000-0000-4000-8000-000000000001",
              deviceId: "10000000-0000-4000-8000-000000000001",
              status: "active",
            },
          },
        });
      },
    });
    const socket = net.createConnection({ host: "127.0.0.1", port: address.port });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write(
      "GET /api/remote/realtime HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${address.port}\r\n` +
        `Origin: ${baseUrl}\r\n` +
        "Sec-Fetch-Site: same-origin\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Version: 13\r\n" +
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 0x22).toString("base64")}\r\n` +
        "Cookie: ari_remote_session=opaque-token\r\n\r\n",
    );
    await waitFor(() => Buffer.concat(chunks).includes(Buffer.from("101 Switching Protocols")));
    expect(realtime.connectionCount()).toBe(1);
    revoked = true;
    await new Promise((resolve) => socket.once("end", resolve));

    const received = Buffer.concat(chunks);
    expect(received.includes(Buffer.from("101 Switching Protocols"))).toBe(true);
    expect(inspections).toBeGreaterThanOrEqual(2);
    expect(received.includes(Buffer.from([0x88]))).toBe(true);
    expect(received.includes(Buffer.from([0x0f, 0xa1]))).toBe(true);
    await waitFor(() => realtime.connectionCount() === 0);
  });

  it("encodes bounded server frames without exposing transport state", () => {
    const frame = encodeWebSocketFrame(0x01, JSON.stringify({ type: "invalidate" }));
    expect(frame[0]).toBe(0x81);
    expect(frame.subarray(2).toString("utf8")).toContain("invalidate");
    expect(() => encodeWebSocketFrame(0x01, Buffer.alloc(65_536))).toThrow(
      "too large",
    );
  });
});

async function waitFor(predicate) {
  const expires = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > expires) throw new Error("Timed out waiting for WebSocket state.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
