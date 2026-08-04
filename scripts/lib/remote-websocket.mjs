import { createHash } from "node:crypto";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CONNECTIONS = 16;
const MAX_CONNECTIONS_PER_ADDRESS = 4;

export function attachRemoteWebSocket(server, options) {
  const clients = new Set();
  const byAddress = new Map();
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const invalidateIntervalMs = options.invalidateIntervalMs ?? 2_000;

  server.on("upgrade", async (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", options.baseUrl).pathname;
    if (pathname !== "/api/remote/realtime") {
      if (
        typeof options.fallbackUpgrade === "function" &&
        pathname === options.fallbackUpgradePath
      ) {
        try {
          await options.fallbackUpgrade(request, socket, head);
        } catch {
          rejectUpgrade(socket, 500);
        }
        return;
      }
      rejectUpgrade(socket, 404);
      return;
    }
    const address = normalizedAddress(socket.remoteAddress);
    if (
      !address ||
      !(options.isClientAllowed?.(address) ?? isLoopbackAddress(address)) ||
      clients.size >= MAX_CONNECTIONS ||
      (byAddress.get(address) ?? 0) >= MAX_CONNECTIONS_PER_ADDRESS ||
      !validUpgradeRequest(request, options.publicOrigin ?? options.baseUrl)
    ) {
      rejectUpgrade(socket, 403);
      return;
    }

    let session;
    try {
      session = await inspectSession(
        request,
        options.baseUrl,
        options.fetchImpl ?? fetch,
        options.publicOrigin,
      );
    } catch {
      rejectUpgrade(socket, 401);
      return;
    }
    if (session?.status !== "active") {
      rejectUpgrade(socket, 401);
      return;
    }

    const key = request.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${key}${WEBSOCKET_GUID}`, "ascii")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "Cache-Control: no-store\r\n\r\n",
    );

    const client = {
      socket,
      address,
      cookie: request.headers.cookie ?? "",
      origin: request.headers.origin ?? "",
      sessionId: session.id,
      sequence: 0,
      closed: false,
      cleaned: false,
    };
    clients.add(client);
    byAddress.set(address, (byAddress.get(address) ?? 0) + 1);
    socket.setNoDelay(true);
    sendJson(client, {
      schemaVersion: 1,
      type: "ready",
      sessionId: session.id,
      at: new Date().toISOString(),
    });

    const poll = setInterval(async () => {
      if (client.closed) return;
      try {
        const current = await inspectSession(
          { headers: { cookie: client.cookie, origin: client.origin } },
          options.baseUrl,
          options.fetchImpl ?? fetch,
          options.publicOrigin,
        );
        if (current.id !== client.sessionId || current.status !== "active") {
          closeClient(client, 4001, "session revoked");
        }
      } catch {
        closeClient(client, 4001, "session revoked");
      }
    }, pollIntervalMs);
    poll.unref?.();
    const invalidate = setInterval(() => {
      client.sequence += 1;
      sendJson(client, {
        schemaVersion: 1,
        type: "invalidate",
        sequence: client.sequence,
        resources: ["inbox", "runs"],
        at: new Date().toISOString(),
      });
    }, invalidateIntervalMs);
    invalidate.unref?.();

    const cleanup = () => {
      if (client.cleaned) return;
      client.cleaned = true;
      client.closed = true;
      clearInterval(poll);
      clearInterval(invalidate);
      clients.delete(client);
      const next = Math.max(0, (byAddress.get(address) ?? 1) - 1);
      if (next) byAddress.set(address, next);
      else byAddress.delete(address);
    };
    socket.on("data", (data) => consumeClientFrames(client, data));
    socket.on("close", cleanup);
    socket.on("end", cleanup);
    socket.on("error", cleanup);
  });

  return {
    close() {
      for (const client of clients) closeClient(client, 1001, "server shutdown");
    },
    connectionCount() {
      return clients.size;
    },
  };
}

export function validUpgradeRequest(request, baseUrl) {
  if (request.method !== "GET") return false;
  if (String(request.headers.upgrade ?? "").toLowerCase() !== "websocket") return false;
  if (!headerContains(request.headers.connection, "upgrade")) return false;
  if (request.headers["sec-websocket-version"] !== "13") return false;
  if (!/^[A-Za-z0-9+/]{22}==$/u.test(String(request.headers["sec-websocket-key"] ?? ""))) {
    return false;
  }
  if (request.headers["sec-fetch-site"] !== "same-origin") return false;
  try {
    const origin = new URL(String(request.headers.origin ?? ""));
    const expected = new URL(baseUrl);
    return origin.origin === expected.origin;
  } catch {
    return false;
  }
}

export function encodeWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  if (body.length > 65_535) throw new Error("WebSocket frame payload is too large.");
  if (body.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x80 | opcode;
  header[1] = 126;
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

async function inspectSession(request, baseUrl, fetchImpl, publicOrigin) {
  const response = await fetchImpl(new URL("/api/remote/session", baseUrl), {
    method: "GET",
    headers: {
      host: new URL(baseUrl).host,
      origin: request.headers.origin ?? publicOrigin ?? new URL(baseUrl).origin,
      "sec-fetch-site": "same-origin",
      cookie: request.headers.cookie ?? "",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Remote session is unavailable.");
  const body = await response.json();
  const session = body?.remoteSession?.session;
  if (
    !session ||
    typeof session.id !== "string" ||
    typeof session.deviceId !== "string" ||
    session.status !== "active"
  ) {
    throw new Error("Remote session projection is invalid.");
  }
  return session;
}

function consumeClientFrames(client, data) {
  if (client.closed || data.length < 2) return;
  const first = data[0];
  const second = data[1];
  const opcode = first & 0x0f;
  const masked = Boolean(second & 0x80);
  let length = second & 0x7f;
  let offset = 2;
  if (!masked || !(first & 0x80)) {
    closeClient(client, 1002, "protocol error");
    return;
  }
  if (length === 126) {
    if (data.length < 4) return;
    length = data.readUInt16BE(2);
    offset = 4;
  } else if (length === 127 || length > 4_096) {
    closeClient(client, 1009, "message too large");
    return;
  }
  if (data.length < offset + 4 + length) return;
  const mask = data.subarray(offset, offset + 4);
  const body = Buffer.from(data.subarray(offset + 4, offset + 4 + length));
  for (let index = 0; index < body.length; index += 1) body[index] ^= mask[index % 4];
  if (opcode === 0x8) closeClient(client, 1000, "closed");
  else if (opcode === 0x9) client.socket.write(encodeWebSocketFrame(0x0a, body));
  else if (opcode !== 0x0a && opcode !== 0x1) closeClient(client, 1003, "unsupported data");
}

function sendJson(client, value) {
  if (client.closed || client.socket.destroyed) return;
  client.socket.write(encodeWebSocketFrame(0x01, JSON.stringify(value)));
}

function closeClient(client, code, reason) {
  if (client.closed) return;
  client.closed = true;
  const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 120);
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  client.socket.write(encodeWebSocketFrame(0x08, payload));
  client.socket.end();
}

function rejectUpgrade(socket, status) {
  const label = status === 404 ? "Not Found" : status === 401 ? "Unauthorized" : "Forbidden";
  socket.end(
    `HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`,
  );
}

function headerContains(value, expected) {
  return String(value ?? "")
    .split(",")
    .some((item) => item.trim().toLowerCase() === expected);
}

function normalizedAddress(value) {
  if (!value) return undefined;
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

function isLoopbackAddress(value) {
  return value === "::1" || value === "127.0.0.1";
}
