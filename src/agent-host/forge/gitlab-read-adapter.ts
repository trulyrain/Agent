import { AgentHostError } from "../errors";
import {
  forgeApprovalSchema,
  forgeBranchSchema,
  forgeChangeRequestSchema,
  forgeConnectionHealthSchema,
  forgeIssueSchema,
  forgeJobSchema,
  forgePipelineSchema,
  forgeRepositorySchema,
  type ForgeReadAdapter,
} from "./forge-read-contract";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ITEMS = 100;

export interface GitLabReadAdapterOptions {
  connectionId: string;
  connectionRevision: number;
  baseUrl: string;
  resolveAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export class GitLabReadAdapter implements ForgeReadAdapter {
  readonly #connection;
  readonly #origin: URL;
  readonly #apiRoot: URL;
  readonly #resolveAccessToken: () => Promise<string>;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;

  constructor(options: GitLabReadAdapterOptions) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(
        options.connectionId,
      ) ||
      !Number.isSafeInteger(options.connectionRevision) ||
      options.connectionRevision < 1
    ) {
      throw forgeError("forge_configuration_invalid", 500);
    }
    const base = new URL(options.baseUrl);
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      (base.pathname !== "/" && base.pathname !== "")
    ) {
      throw forgeError("forge_configuration_invalid", 500);
    }
    this.#connection = Object.freeze({
      connectionId: options.connectionId,
      revision: options.connectionRevision,
      kind: "gitlab" as const,
    });
    this.#origin = base;
    this.#apiRoot = new URL("/api/v4/", base);
    this.#resolveAccessToken = options.resolveAccessToken;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    if (
      typeof options.resolveAccessToken !== "function" ||
      !Number.isSafeInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > 60_000
    ) {
      throw forgeError("forge_configuration_invalid", 500);
    }
  }

  async probe() {
    try {
      const [version, user] = await Promise.all([
        this.request("version"),
        this.request("user"),
      ]);
      return forgeConnectionHealthSchema.parse({
        ...this.provenance(),
        status: "ready",
        authenticatedUserExternalId: externalId(user.id),
        serviceVersion: boundedText(version.version, 200),
      });
    } catch (error) {
      if (
        error instanceof AgentHostError &&
        (error.code === "forge_unauthorized" ||
          error.code === "forge_unavailable" ||
          error.code === "forge_upstream_error")
      ) {
        return forgeConnectionHealthSchema.parse({
          ...this.provenance(),
          status:
            error.code === "forge_unauthorized"
              ? "unauthorized"
              : "unavailable",
        });
      }
      throw error;
    }
  }

  async repository(externalIdOrPath: string) {
    const value = await this.request(
      `projects/${encodeURIComponent(externalIdOrPath)}`,
    );
    const externalIdValue = externalId(value.id);
    return forgeRepositorySchema.parse({
      ...this.provenance(),
      externalId: externalIdValue,
      pathWithNamespace: boundedText(value.path_with_namespace, 500),
      defaultBranch: boundedText(value.default_branch, 240),
      webUrl: this.webUrl(value.web_url),
    });
  }

  async branches(repositoryExternalId: string) {
    const values = await this.list(
      `projects/${segment(repositoryExternalId)}/repository/branches`,
    );
    return values.map((value) =>
      forgeBranchSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        name: boundedText(value.name, 240),
        headSha: boundedText(record(value.commit).id, 64),
        protected: value.protected === true,
      }),
    );
  }

  async issues(repositoryExternalId: string) {
    const values = await this.list(
      `projects/${segment(repositoryExternalId)}/issues?state=all&per_page=100`,
    );
    return values.map((value) =>
      forgeIssueSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        iid: positiveInteger(value.iid),
        title: boundedText(value.title, 1_000),
        state: value.state,
        webUrl: this.webUrl(value.web_url),
      }),
    );
  }

  async changeRequests(repositoryExternalId: string) {
    const values = await this.list(
      `projects/${segment(repositoryExternalId)}/merge_requests?state=all&per_page=100`,
    );
    return values.map((value) =>
      forgeChangeRequestSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        iid: positiveInteger(value.iid),
        title: boundedText(value.title, 1_000),
        state: value.state,
        draft:
          value.draft === true ||
          boundedText(value.title, 1_000).startsWith("Draft:"),
        sourceBranch: boundedText(value.source_branch, 240),
        targetBranch: boundedText(value.target_branch, 240),
        webUrl: this.webUrl(value.web_url),
      }),
    );
  }

  async approval(
    repositoryExternalId: string,
    changeRequestIid: number,
  ) {
    const value = await this.request(
      `projects/${segment(repositoryExternalId)}/merge_requests/${positiveInteger(changeRequestIid)}/approvals`,
    );
    const approvalsRequired = nonnegativeInteger(
      value.approvals_required,
    );
    const approvalsLeft = nonnegativeInteger(value.approvals_left);
    return forgeApprovalSchema.parse({
      ...this.provenance(),
      repositoryExternalId,
      changeRequestIid,
      approved: approvalsLeft === 0,
      approvalsRequired,
      approvalsLeft,
    });
  }

  async pipelines(repositoryExternalId: string) {
    const values = await this.list(
      `projects/${segment(repositoryExternalId)}/pipelines?per_page=100`,
    );
    return values.map((value) =>
      forgePipelineSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        externalId: externalId(value.id),
        status: boundedText(value.status, 100),
        sha: boundedText(value.sha, 64),
        webUrl: this.webUrl(value.web_url),
      }),
    );
  }

  async jobs(
    repositoryExternalId: string,
    pipelineExternalId: string,
  ) {
    const values = await this.list(
      `projects/${segment(repositoryExternalId)}/pipelines/${segment(pipelineExternalId)}/jobs?per_page=100`,
    );
    return values.map((value) =>
      forgeJobSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        pipelineExternalId,
        externalId: externalId(value.id),
        name: boundedText(value.name, 500),
        stage: boundedText(value.stage, 200),
        status: boundedText(value.status, 100),
        ...(value.web_url
          ? { webUrl: this.webUrl(value.web_url) }
          : {}),
      }),
    );
  }

  private async list(path: string): Promise<Record<string, unknown>[]> {
    const value = await this.request(path);
    if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) {
      throw forgeError("forge_response_invalid", 502);
    }
    return value.map(record);
  }

  private async request(pathAndQuery: string): Promise<any> {
    if (
      pathAndQuery.startsWith("/") ||
      pathAndQuery.includes("\\") ||
      pathAndQuery.includes("\0")
    ) {
      throw forgeError("forge_request_invalid");
    }
    const url = new URL(pathAndQuery, this.#apiRoot);
    if (
      url.origin !== this.#origin.origin ||
      !url.pathname.startsWith("/api/v4/")
    ) {
      throw forgeError("forge_origin_invalid", 500);
    }
    const token = await this.#resolveAccessToken();
    if (
      typeof token !== "string" ||
      token.length < 8 ||
      token.length > 8_192 ||
      /[\0\r\n]/u.test(token)
    ) {
      throw forgeError("forge_credential_invalid", 503);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
      });
    } catch (error) {
      throw forgeError("forge_unavailable", 503, error);
    } finally {
      clearTimeout(timeout);
    }
    if (response.status >= 300 && response.status < 400) {
      throw forgeError("forge_redirect_rejected", 502);
    }
    if (response.status === 401 || response.status === 403) {
      throw forgeError("forge_unauthorized", 401);
    }
    if (!response.ok) throw forgeError("forge_upstream_error", 502);
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/json(?:;|$)/iu.test(contentType)) {
      throw forgeError("forge_response_invalid", 502);
    }
    const bytes = await boundedBody(response);
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      throw forgeError("forge_response_invalid", 502, error);
    } finally {
      bytes.fill(0);
    }
  }

  private provenance() {
    return {
      connection: this.#connection,
      observedAt: new Date(this.#now()).toISOString(),
    };
  }

  private webUrl(value: unknown): string {
    const url = new URL(boundedText(value, 2_048));
    if (url.origin !== this.#origin.origin) {
      throw forgeError("forge_response_invalid", 502);
    }
    return url.toString();
  }
}

async function boundedBody(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw forgeError("forge_response_too_large", 502);
      }
      chunks.push(item.value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
  } finally {
    reader.releaseLock();
  }
}

function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw forgeError("forge_response_invalid", 502);
  }
  return value as Record<string, any>;
}

function boundedText(value: unknown, maximum: number): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maximum ||
    value.includes("\0")
  ) {
    throw forgeError("forge_response_invalid", 502);
  }
  return value;
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw forgeError("forge_response_invalid", 502);
  }
  return Number(value);
}

function nonnegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw forgeError("forge_response_invalid", 502);
  }
  return Number(value);
}

function externalId(value: unknown): string {
  const result =
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? String(value)
      : boundedText(value, 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(result)) {
    throw forgeError("forge_response_invalid", 502);
  }
  return result;
}

function segment(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value)) {
    throw forgeError("forge_request_invalid");
  }
  return encodeURIComponent(value);
}

function forgeError(
  code: string,
  status = 400,
  cause?: unknown,
): AgentHostError {
  return new AgentHostError(
    code,
    "The Forge read operation could not be completed.",
    status,
    cause ? { cause } : undefined,
  );
}
