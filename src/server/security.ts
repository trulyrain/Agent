const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

const CHILD_ENV_ALLOWLIST = new Set([
  "APPDATA",
  "COMSPEC",
  "CODEX_HOME",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "NO_PROXY",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "TEMP",
  "TMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
]);

export type ProviderUrlKind = "local" | "openai" | "gemini";

export interface ProviderUrlValidation {
  ok: boolean;
  normalized?: string;
  remote: boolean;
  reason?: string;
}

/**
 * Validates the server-side base URL before a credential can be attached to it.
 * Cloud adapters are pinned to their official origin. The private/local adapter
 * may use any HTTPS origin, or plain HTTP only on the loopback interface.
 */
export function validateProviderBaseUrl(
  value: string,
  kind: ProviderUrlKind,
): ProviderUrlValidation {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalidUrl("Provider base URL is not a valid absolute URL.");
  }

  const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.username || parsed.password) {
    return invalidUrl("Provider base URL must not contain credentials.", !loopback);
  }
  if (parsed.search || parsed.hash) {
    return invalidUrl("Provider base URL must not contain a query or fragment.", !loopback);
  }
  if (parsed.protocol !== "https:" && !(kind === "local" && loopback && parsed.protocol === "http:")) {
    return invalidUrl(
      kind === "local"
        ? "Provider base URL must use HTTPS; HTTP is allowed only for loopback."
        : "Cloud provider base URL must use HTTPS.",
      !loopback,
    );
  }

  const expectedOrigin =
    kind === "openai"
      ? "https://api.openai.com"
      : kind === "gemini"
        ? "https://generativelanguage.googleapis.com"
        : undefined;
  if (expectedOrigin && parsed.origin !== expectedOrigin) {
    return invalidUrl(
      `${kind === "openai" ? "OpenAI" : "Gemini"} credentials may only be sent to the official API origin.`,
      true,
    );
  }

  return {
    ok: true,
    normalized: parsed.toString().replace(/\/$/, ""),
    remote: !loopback,
  };
}

export function isLoopbackProviderUrl(value: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(value).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Redacts both common key shapes and exact server-side secret values. */
export function redactText(
  value: string,
  secretValues: readonly (string | undefined)[] = [],
): string {
  let redacted = value;
  for (const secret of secretValues) {
    if (secret && secret.length >= 4) {
      redacted = redacted.replaceAll(secret, "[redacted]");
    }
  }
  return redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(
      /(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret)\s*[:=]\s*["']?[^\s,"';}]+/gi,
      "$1=[redacted]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]")
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1[redacted]@");
}

export function errorText(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error));
}

/**
 * Codex runs as a separate trust boundary. It receives only the operating-system
 * variables required to start, never Ari's provider credentials.
 */
export function childProcessEnvironment(
  source: Readonly<Record<string, string | undefined>> = process.env,
  additions: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (CHILD_ENV_ALLOWLIST.has(key.toUpperCase()) && value !== undefined) {
      result[key] = value;
    }
  }
  return { ...result, ...additions } as NodeJS.ProcessEnv;
}

function invalidUrl(reason: string, remote = true): ProviderUrlValidation {
  return { ok: false, remote, reason };
}
