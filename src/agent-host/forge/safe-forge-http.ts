import { AgentHostError } from "../errors";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class SafeForgeHttp {
  readonly #origin: string;
  readonly #apiRoot: URL;
  readonly #resolveAuthorization: () => Promise<string>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    apiPath: string;
    resolveAuthorization: () => Promise<string>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }) {
    const base = new URL(options.baseUrl);
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      (base.pathname !== "/" && base.pathname !== "")
    ) {
      throw forgeHttpError("forge_configuration_invalid", 500);
    }
    if (
      !options.apiPath.startsWith("/") ||
      !options.apiPath.endsWith("/") ||
      options.apiPath.includes("..")
    ) {
      throw forgeHttpError("forge_configuration_invalid", 500);
    }
    this.#origin = base.origin;
    this.#apiRoot = new URL(options.apiPath, base);
    this.#resolveAuthorization = options.resolveAuthorization;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    if (
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > 60_000
    ) {
      throw forgeHttpError("forge_configuration_invalid", 500);
    }
  }

  async json(
    method: "GET" | "POST",
    relativePath: string,
    body?: unknown,
  ): Promise<any> {
    const url = this.url(relativePath);
    const authorization = await this.#resolveAuthorization();
    if (!authorization || /[\r\n]/u.test(authorization)) {
      throw forgeHttpError("forge_credential_unavailable", 503);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(url, {
        method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          Authorization: authorization,
          ...(body === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status >= 300 && response.status < 400) {
        throw forgeHttpError("forge_redirect_rejected", 502);
      }
      if (response.status === 401 || response.status === 403) {
        throw forgeHttpError("forge_unauthorized", 401);
      }
      if (!response.ok) {
        throw forgeHttpError("forge_upstream_error", 502);
      }
      if (response.status === 204) return {};
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_RESPONSE_BYTES) {
        throw forgeHttpError("forge_response_too_large", 502);
      }
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw forgeHttpError("forge_response_invalid", 502);
      }
    } catch (error) {
      if (error instanceof AgentHostError) throw error;
      throw forgeHttpError("forge_unavailable", 503);
    } finally {
      clearTimeout(timeout);
    }
  }

  private url(relativePath: string): URL {
    if (
      !relativePath ||
      relativePath.startsWith("/") ||
      relativePath.includes("\\") ||
      relativePath.includes("\0")
    ) {
      throw forgeHttpError("forge_request_invalid");
    }
    const value = new URL(relativePath, this.#apiRoot);
    if (
      value.origin !== this.#origin ||
      !value.pathname.startsWith(this.#apiRoot.pathname)
    ) {
      throw forgeHttpError("forge_origin_invalid", 500);
    }
    return value;
  }
}

function forgeHttpError(code: string, status = 400): AgentHostError {
  return new AgentHostError(code, "Forge request failed.", status);
}
