export class AriRuntimeStartupError extends Error {
  constructor(code, status) {
    super("Ari Web runtime initialization failed safely.");
    this.name = "AriRuntimeStartupError";
    this.code = code;
    this.status = status;
  }
}

export async function initializeAriWebRuntime({
  origin,
  fetchImpl = fetch,
  timeoutMs = 30_000,
}) {
  const parsedOrigin = new URL(origin);
  if (
    (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
    parsedOrigin.username ||
    parsedOrigin.password ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search ||
    parsedOrigin.hash ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1_000 ||
    timeoutMs > 120_000
  ) {
    throw new AriRuntimeStartupError("invalid_configuration");
  }

  let response;
  try {
    response = await fetchImpl(new URL("/api/health", parsedOrigin), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AriRuntimeStartupError("unavailable");
  }

  if (!response.ok) {
    throw new AriRuntimeStartupError(
      "runtime_initialization_failed",
      response.status,
    );
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new AriRuntimeStartupError("invalid_response", response.status);
  }
  if (
    !body ||
    typeof body !== "object" ||
    body.storage !== "ready" ||
    (body.status !== "ok" && body.status !== "degraded")
  ) {
    throw new AriRuntimeStartupError("invalid_response", response.status);
  }
  return Object.freeze({ status: body.status, storage: body.storage });
}
