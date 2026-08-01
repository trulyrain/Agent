import { isIP } from "node:net";

import { StoreConflictError } from "./store";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const CLIENT_ADDRESS_HEADER = "x-ari-client-address";

export interface RemoteNetworkPolicy {
  enabled: boolean;
  origin?: string;
  rpId?: string;
  trustedCidrs: string[];
}

export function remoteNetworkPolicy(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): RemoteNetworkPolicy {
  if (environment.ARI_REMOTE_BIND_ENABLED !== "1") {
    return { enabled: false, trustedCidrs: [] };
  }
  const origin = exactHttpsOrigin(environment.ARI_REMOTE_ORIGIN);
  const rpId = environment.ARI_REMOTE_RP_ID?.trim().toLowerCase();
  if (!rpId || rpId !== new URL(origin).hostname.toLowerCase()) {
    throw new StoreConflictError("The remote RP ID is not bound to the configured HTTPS origin.");
  }
  const trustedCidrs = (environment.ARI_REMOTE_TRUSTED_CIDRS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!trustedCidrs.length || trustedCidrs.some((cidr) => !safePrivateCidr(cidr))) {
    throw new StoreConflictError("The trusted private overlay CIDR policy is invalid.");
  }
  return { enabled: true, origin, rpId, trustedCidrs };
}

export function assertRemoteNetworkRequest(request: Request) {
  const target = effectiveTarget(request);
  if (LOOPBACK.has(target.hostname.toLowerCase())) return undefined;
  const policy = remoteNetworkPolicy();
  if (!policy.enabled || !policy.origin) {
    throw new StoreConflictError("Remote access is disabled.");
  }
  if (
    target.origin !== policy.origin ||
    request.headers.get("origin") !== policy.origin ||
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.has("forwarded") ||
    request.headers.has("x-forwarded-for") ||
    request.headers.has("x-forwarded-host") ||
    request.headers.has("x-forwarded-proto")
  ) {
    throw new StoreConflictError("The remote request origin is not trusted.");
  }
  const address = normalizedAddress(request.headers.get(CLIENT_ADDRESS_HEADER));
  if (!address || !policy.trustedCidrs.some((cidr) => addressInCidr(address, cidr))) {
    throw new StoreConflictError("The remote client is outside the trusted private overlay.");
  }
  return policy;
}

export function remoteRpBinding(request: Request) {
  const target = effectiveTarget(request);
  if (LOOPBACK.has(target.hostname.toLowerCase())) {
    const origin = request.headers.get("origin");
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin ?? "");
    } catch {
      throw new StoreConflictError("The loopback Passkey origin is invalid.");
    }
    if (
      !origin ||
      parsedOrigin.origin !== origin ||
      parsedOrigin.protocol !== "http:" ||
      !LOOPBACK.has(parsedOrigin.hostname.toLowerCase())
    ) {
      throw new StoreConflictError("The loopback Passkey origin is invalid.");
    }
    return { origin, rpId: parsedOrigin.hostname.toLowerCase() };
  }
  const policy = assertRemoteNetworkRequest(request);
  if (!policy?.origin || !policy.rpId) {
    throw new StoreConflictError("The remote Passkey policy is unavailable.");
  }
  return { origin: policy.origin, rpId: policy.rpId };
}

export function addressInCidr(address: string, cidr: string): boolean {
  const [network, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (isIP(address) !== 4 || isIP(network) !== 4 || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4(address) & mask) === (ipv4(network) & mask);
}

function safePrivateCidr(cidr: string) {
  const [network, prefixText] = cidr.split("/");
  const prefix = Number(prefixText);
  if (isIP(network) !== 4 || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) return false;
  return PRIVATE_RANGES.some(
    ([base, basePrefix]) =>
      prefix >= basePrefix && addressInCidr(network, `${base}/${basePrefix}`),
  );
}

const PRIVATE_RANGES = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
] as const;

function exactHttpsOrigin(value: string | undefined) {
  if (!value) throw new StoreConflictError("The remote HTTPS origin is missing.");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new StoreConflictError("The remote HTTPS origin is invalid.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== value ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    isIP(parsed.hostname) !== 0 ||
    !validRemoteDnsName(parsed.hostname)
  ) {
    throw new StoreConflictError("The remote origin must be an exact HTTPS origin.");
  }
  return parsed.origin;
}

function validRemoteDnsName(value: string) {
  if (value.length > 253 || !value.includes(".")) return false;
  return value.split(".").every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label),
  );
}

function effectiveTarget(request: Request) {
  const fallback = new URL(request.url);
  const host = request.headers.get("host")?.trim();
  if (!host) return fallback;
  try {
    return new URL(`${fallback.protocol}//${host}`);
  } catch {
    throw new StoreConflictError("The remote request target is invalid.");
  }
}

function normalizedAddress(value: string | null) {
  if (!value) return undefined;
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

function ipv4(value: string) {
  return value.split(".").reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}
