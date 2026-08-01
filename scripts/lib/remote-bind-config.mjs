import {
  X509Certificate,
  createHash,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import path from "node:path";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

export function resolveRemoteBindConfig(
  options,
  environment = process.env,
  system = { localAddresses: localIpv4Addresses() },
) {
  const loopback = isLoopback(options.hostname);
  if (loopback) {
    return {
      remote: false,
      origin: `http://${options.hostname === "::1" ? `[${options.hostname}]` : options.hostname}:${options.port}`,
      isClientAllowed: (address) => isLoopback(normalizedAddress(address)),
    };
  }
  if (environment.ARI_REMOTE_BIND_ENABLED !== "1") {
    throw new Error("Ari remote bind is disabled.");
  }
  const origin = exactHttpsOrigin(environment.ARI_REMOTE_ORIGIN);
  const parsedOrigin = new URL(origin);
  const originPort = parsedOrigin.port ? Number(parsedOrigin.port) : 443;
  if (originPort !== options.port) {
    throw new Error("The remote origin port does not match the listener port.");
  }
  if (environment.ARI_REMOTE_RP_ID?.trim().toLowerCase() !== parsedOrigin.hostname.toLowerCase()) {
    throw new Error("The remote RP ID does not match the HTTPS origin.");
  }
  const trustedCidrs = parseTrustedCidrs(environment.ARI_REMOTE_TRUSTED_CIDRS);
  if (
    isIP(options.hostname) !== 4 ||
    !trustedCidrs.some((cidr) => addressInCidr(options.hostname, cidr))
  ) {
    throw new Error("The remote listener must use an IPv4 address inside the trusted overlay CIDRs.");
  }
  if (!system.localAddresses?.includes(options.hostname)) {
    throw new Error("The remote listener address is not assigned to a local network interface.");
  }
  const adminPort = Number(environment.ARI_REMOTE_ADMIN_PORT ?? 3101);
  if (!Number.isInteger(adminPort) || adminPort < 1 || adminPort > 65_535 || adminPort === options.port) {
    throw new Error("The loopback remote-admin port is invalid.");
  }
  const canaryExpiresAt = Date.parse(environment.ARI_REMOTE_CANARY_EXPIRES_AT ?? "");
  if (
    environment.ARI_REMOTE_CANARY_MODE !== "1" ||
    !Number.isFinite(canaryExpiresAt) ||
    canaryExpiresAt <= Date.now() ||
    canaryExpiresAt > Date.now() + 60 * 60_000
  ) {
    throw new Error("A bounded AC-07 remote canary approval is required before remote bind.");
  }
  (system.assertPrivateKeyAcl ?? assertWindowsPrivateKeyAcl)(environment);
  const certPath = secureFile(environment.ARI_REMOTE_TLS_CERT_PATH, "TLS certificate");
  const keyPath = secureFile(environment.ARI_REMOTE_TLS_KEY_PATH, "TLS private key");
  let cert;
  let key;
  try {
    cert = readFileSync(certPath);
    key = readFileSync(keyPath);
  } catch {
    throw new Error("The remote TLS certificate or private key could not be read safely.");
  }
  const certificate = new X509Certificate(cert);
  const now = Date.now();
  if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
    throw new Error("The remote TLS certificate is not currently valid.");
  }
  if (certificate.checkHost(parsedOrigin.hostname) !== parsedOrigin.hostname) {
    throw new Error("The remote TLS certificate does not cover the configured origin.");
  }
  const certificateKey = certificate.publicKey.export({ type: "spki", format: "der" });
  const privateKeyPublic = createPublicKey(createPrivateKey(key)).export({ type: "spki", format: "der" });
  if (!Buffer.from(certificateKey).equals(Buffer.from(privateKeyPublic))) {
    throw new Error("The remote TLS certificate and private key do not match.");
  }
  return {
    remote: true,
    origin,
    cert,
    key,
    certificateSha256: createHash("sha256").update(certificate.raw).digest("hex"),
    trustedCidrs,
    adminPort,
    canaryExpiresAt: new Date(canaryExpiresAt).toISOString(),
    isClientAllowed: (address) => {
      const normalized = normalizedAddress(address);
      return Boolean(normalized && trustedCidrs.some((cidr) => addressInCidr(normalized, cidr)));
    },
  };
}

export function addressInCidr(address, cidr) {
  const [network, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (isIP(address) !== 4 || isIP(network) !== 4 || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) return false;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4(address) & mask) === (ipv4(network) & mask);
}

export function canaryShutdownDelay(expiresAt, now = Date.now()) {
  const deadline = Date.parse(expiresAt);
  if (!Number.isFinite(deadline)) throw new Error("The remote canary expiry is invalid.");
  return Math.max(1, deadline - now);
}

function parseTrustedCidrs(value) {
  const cidrs = String(value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!cidrs.length || cidrs.some((cidr) => !safePrivateCidr(cidr))) {
    throw new Error("The trusted private overlay CIDR list is invalid.");
  }
  return cidrs;
}

function safePrivateCidr(cidr) {
  const [network, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (isIP(network) !== 4 || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) return false;
  return PRIVATE_RANGES.some(
    ([base, basePrefix]) => prefix >= basePrefix && addressInCidr(network, `${base}/${basePrefix}`),
  );
}

const PRIVATE_RANGES = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
];

function secureFile(value, label) {
  if (!value || !isAbsolute(value)) throw new Error(`${label} path must be absolute.`);
  let real;
  let stat;
  try {
    real = realpathSync(value);
    stat = lstatSync(value);
  } catch {
    throw new Error(`${label} file is unavailable.`);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || real !== value) {
    throw new Error(`${label} must be a canonical non-link file.`);
  }
  return real;
}

function assertWindowsPrivateKeyAcl(environment) {
  if (process.platform !== "win32") {
    throw new Error("The AC-07 private key ACL verifier is available only on Windows.");
  }
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("The Windows ACL verifier is unavailable.");
  const powershell = path.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "assert-ac07-private-key-acl.ps1",
  );
  const child = spawnSync(
    powershell,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    {
      windowsHide: true,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        ARI_REMOTE_TLS_KEY_PATH: environment.ARI_REMOTE_TLS_KEY_PATH ?? "",
      },
    },
  );
  if (child.status !== 0 || child.error) {
    throw new Error("The remote TLS private key ACL is not restricted to approved principals.");
  }
}

function exactHttpsOrigin(value) {
  if (!value) throw new Error("The remote HTTPS origin is missing.");
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== value ||
    parsed.pathname !== "/" ||
    parsed.username ||
    parsed.password ||
    isIP(parsed.hostname) !== 0 ||
    !validRemoteDnsName(parsed.hostname)
  ) {
    throw new Error("The remote origin must be an exact HTTPS origin.");
  }
  return parsed.origin;
}

function validRemoteDnsName(value) {
  if (value.length > 253 || !value.includes(".")) return false;
  return value.split(".").every(
    (label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label),
  );
}

function normalizedAddress(value) {
  if (!value) return undefined;
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

function isLoopback(value) {
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

function localIpv4Addresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((entry) => entry?.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
}

function ipv4(value) {
  return value.split(".").reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}
