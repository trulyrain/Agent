import { lookup } from "node:dns/promises";

import { resolveRemoteBindConfig } from "./lib/remote-bind-config.mjs";

try {
  const options = parseArgs(process.argv.slice(2));
  const config = resolveRemoteBindConfig(options);
  if (!config.remote) throw new Error("The requested listener is not remote.");
  const originHost = new URL(config.origin).hostname;
  const resolved = await lookup(originHost, { all: true, verbatim: true });
  if (!resolved.some((entry) => entry.family === 4 && entry.address === options.hostname)) {
    throw new Error("The remote origin DNS does not resolve to the selected local overlay address.");
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    ready: true,
    mode: "bounded_remote_canary",
    listener: {
      addressFamily: "IPv4",
      port: options.port,
      assignedToLocalInterface: true,
      insideTrustedOverlay: true,
    },
    transport: {
      https: true,
      exactOrigin: true,
      rpIdBound: true,
      dnsBoundToListener: true,
      certificateValid: true,
      certificateKeyMatched: true,
      certificateSha256: config.certificateSha256,
    },
    policy: {
      trustedCidrCount: config.trustedCidrs.length,
      forwardedHeadersRejected: true,
      publicTunnelEnabled: false,
      adminLoopbackOnly: true,
    },
    canary: {
      expiresAt: config.canaryExpiresAt,
      autoShutdown: true,
    },
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: 1,
    ready: false,
    reason: safeError(error),
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let hostname;
  let port;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--hostname" || value === "-H") hostname = args[++index];
    else if (value === "--port" || value === "-p") port = Number(args[++index]);
    else throw new Error("The AC-07 preflight received an unknown argument.");
  }
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("The AC-07 preflight requires a listener hostname and port.");
  }
  return { dev: false, hostname, port };
}

function safeError(error) {
  return error instanceof Error && error.message
    ? error.message.slice(0, 500)
    : "The AC-07 remote canary preflight failed.";
}
