import { StoreConflictError } from "./store";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function assertLoopbackSameOrigin(request: Request) {
  const target = new URL(request.url);
  const effectiveTarget = effectiveRequestTarget(request, target);
  if (!LOOPBACK.has(effectiveTarget.hostname.toLowerCase())) {
    throw new StoreConflictError("This operation is available only on the loopback server.");
  }
  const origin = request.headers.get("origin");
  if (origin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new StoreConflictError("Cross-origin settings changes are not allowed.");
    }
    if (parsedOrigin.origin !== effectiveTarget.origin) {
      throw new StoreConflictError("Cross-origin settings changes are not allowed.");
    }
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new StoreConflictError("Cross-site settings changes are not allowed.");
  }
}

/**
 * Next may normalize Request.url to localhost even when the browser reached the
 * loopback server through 127.0.0.1. The HTTP Host header is the browser-facing
 * authority, so use it for the exact Origin comparison after independently
 * requiring that it is still a loopback host. Forwarded hosts are deliberately
 * ignored; remote proxy deployments are not supported by this boundary.
 */
function effectiveRequestTarget(request: Request, fallback: URL): URL {
  const host = request.headers.get("host")?.trim();
  if (!host) return fallback;
  try {
    return new URL(`${fallback.protocol}//${host}`);
  } catch {
    throw new StoreConflictError("Cross-origin settings changes are not allowed.");
  }
}
