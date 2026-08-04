import http from "node:http";
import https from "node:https";

import next from "next";

import { attachRemoteWebSocket } from "./lib/remote-websocket.mjs";
import {
  canaryShutdownDelay,
  resolveRemoteBindConfig,
} from "./lib/remote-bind-config.mjs";

const options = parseArgs(process.argv.slice(2));
const bind = resolveRemoteBindConfig(options);
process.env.ARI_REMOTE_LISTENER_ACTIVE = bind.remote ? "1" : "0";

const app = next({
  dev: options.dev,
  hostname: options.hostname,
  port: options.port,
});
await app.prepare();
const handler = app.getRequestHandler();
const nextDevelopmentUpgrade = options.dev
  ? app.getUpgradeHandler()
  : undefined;
const listener = (request, response) => {
  delete request.headers.forwarded;
  delete request.headers["x-forwarded-for"];
  delete request.headers["x-forwarded-host"];
  delete request.headers["x-forwarded-proto"];
  delete request.headers["x-ari-client-address"];
  request.headers["x-ari-client-address"] = request.socket.remoteAddress ?? "";
  handler(request, response);
};
const server = bind.remote
  ? https.createServer({ cert: bind.cert, key: bind.key }, listener)
  : http.createServer(listener);
const adminServer = bind.remote ? http.createServer(listener) : undefined;
const realtime = attachRemoteWebSocket(server, {
  baseUrl: bind.origin,
  publicOrigin: bind.origin,
  isClientAllowed: bind.isClientAllowed,
  ...(nextDevelopmentUpgrade
    ? {
        fallbackUpgradePath: "/_next/webpack-hmr",
        fallbackUpgrade: nextDevelopmentUpgrade,
      }
    : {}),
});

const shutdown = () => {
  realtime.close();
  adminServer?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
if (bind.remote) {
  setTimeout(
    shutdown,
    canaryShutdownDelay(bind.canaryExpiresAt),
  ).unref();
}

server.listen(options.port, options.hostname, () => {
  process.stdout.write(
    `Ari Web ${options.dev ? "development" : "production"} ${bind.remote ? "bounded remote canary" : "loopback"} server ready on ${options.hostname}:${options.port}\n`,
  );
});
if (adminServer) {
  adminServer.listen(bind.adminPort, "127.0.0.1", () => {
    process.stdout.write(
      `Ari loopback remote-admin ready on 127.0.0.1:${bind.adminPort}\n`,
    );
  });
}

function parseArgs(args) {
  let dev = false;
  let hostname = "127.0.0.1";
  let port = 3100;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--dev") dev = true;
    else if (value === "--hostname" || value === "-H") hostname = args[++index];
    else if (value === "--port" || value === "-p") port = Number(args[++index]);
    else throw new Error(`Unknown Ari Web server argument '${value}'.`);
  }
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Ari Web server hostname or port is invalid.");
  }
  return { dev, hostname, port };
}
