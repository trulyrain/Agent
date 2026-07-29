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
import { SafeForgeHttp } from "./safe-forge-http";

export interface GitHubReadAdapterOptions {
  connectionId: string;
  connectionRevision: number;
  apiBaseUrl?: string;
  apiPath?: string;
  webBaseUrl?: string;
  resolveToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class GitHubReadAdapter implements ForgeReadAdapter {
  readonly #connection;
  readonly #webOrigin: string;
  readonly #http: SafeForgeHttp;
  readonly #now: () => number;

  constructor(options: GitHubReadAdapterOptions) {
    const apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.#webOrigin = new URL(
      options.webBaseUrl ??
        (apiBaseUrl === "https://api.github.com"
          ? "https://github.com"
          : apiBaseUrl),
    ).origin;
    this.#connection = Object.freeze({
      connectionId: options.connectionId,
      revision: options.connectionRevision,
      kind: "github" as const,
    });
    this.#http = new SafeForgeHttp({
      baseUrl: apiBaseUrl,
      apiPath: options.apiPath ?? "/",
      resolveAuthorization: async () =>
        `Bearer ${await options.resolveToken()}`,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.#now = options.now ?? Date.now;
  }

  async probe() {
    try {
      const user = await this.#http.json("GET", "user");
      return forgeConnectionHealthSchema.parse({
        ...this.provenance(),
        status: "ready",
        authenticatedUserExternalId: externalId(user.id),
      });
    } catch (error) {
      if (
        error instanceof AgentHostError &&
        ["forge_unauthorized", "forge_unavailable", "forge_upstream_error"].includes(
          error.code,
        )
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
    const repository = repoPath(externalIdOrPath);
    const value = await this.#http.json("GET", `repos/${repository}`);
    return forgeRepositorySchema.parse({
      ...this.provenance(),
      externalId: bounded(value.full_name ?? externalIdOrPath, 500),
      pathWithNamespace: bounded(value.full_name, 500),
      defaultBranch: bounded(value.default_branch, 240),
      webUrl: this.webUrl(value.html_url),
    });
  }

  async branches(repositoryExternalId: string) {
    const values = await this.list(
      `repos/${repoPath(repositoryExternalId)}/branches?per_page=100`,
    );
    return values.map((value) =>
      forgeBranchSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        name: bounded(value.name, 240),
        headSha: bounded(record(value.commit).sha, 64),
        protected: value.protected === true,
      }),
    );
  }

  async issues(repositoryExternalId: string) {
    const values = await this.list(
      `repos/${repoPath(repositoryExternalId)}/issues?state=all&per_page=100`,
    );
    return values
      .filter((value) => !value.pull_request)
      .map((value) =>
        forgeIssueSchema.parse({
          ...this.provenance(),
          repositoryExternalId,
          iid: positive(value.number),
          title: bounded(value.title, 1_000),
          state: value.state,
          webUrl: this.webUrl(value.html_url),
        }),
      );
  }

  async changeRequests(repositoryExternalId: string) {
    const values = await this.list(
      `repos/${repoPath(repositoryExternalId)}/pulls?state=all&per_page=100`,
    );
    return values.map((value) =>
      forgeChangeRequestSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        iid: positive(value.number),
        title: bounded(value.title, 1_000),
        state: value.merged_at ? "merged" : value.state,
        draft: value.draft === true,
        sourceBranch: bounded(record(value.head).ref, 240),
        targetBranch: bounded(record(value.base).ref, 240),
        webUrl: this.webUrl(value.html_url),
      }),
    );
  }

  async approval(repositoryExternalId: string, changeRequestIid: number) {
    const values = await this.list(
      `repos/${repoPath(repositoryExternalId)}/pulls/${positive(changeRequestIid)}/reviews?per_page=100`,
    );
    const approved = values.some((value) => value.state === "APPROVED");
    return forgeApprovalSchema.parse({
      ...this.provenance(),
      repositoryExternalId,
      changeRequestIid,
      approved,
      approvalsRequired: 1,
      approvalsLeft: approved ? 0 : 1,
    });
  }

  async pipelines(repositoryExternalId: string) {
    const value = await this.#http.json(
      "GET",
      `repos/${repoPath(repositoryExternalId)}/actions/runs?per_page=100`,
    );
    const values = record(value).workflow_runs;
    if (!Array.isArray(values) || values.length > 100) throw invalid();
    return values.map((item) => {
      const run = record(item);
      return forgePipelineSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        externalId: externalId(run.id),
        status: bounded(run.conclusion ?? run.status, 100),
        sha: bounded(run.head_sha, 64),
        webUrl: this.webUrl(run.html_url),
      });
    });
  }

  async jobs(repositoryExternalId: string, pipelineExternalId: string) {
    const value = await this.#http.json(
      "GET",
      `repos/${repoPath(repositoryExternalId)}/actions/runs/${segment(pipelineExternalId)}/jobs?per_page=100`,
    );
    const values = record(value).jobs;
    if (!Array.isArray(values) || values.length > 100) throw invalid();
    return values.map((item) => {
      const job = record(item);
      return forgeJobSchema.parse({
        ...this.provenance(),
        repositoryExternalId,
        pipelineExternalId,
        externalId: externalId(job.id),
        name: bounded(job.name, 500),
        stage: "github-actions",
        status: bounded(job.conclusion ?? job.status, 100),
        ...(job.html_url ? { webUrl: this.webUrl(job.html_url) } : {}),
      });
    });
  }

  private provenance() {
    return {
      connection: this.#connection,
      observedAt: new Date(this.#now()).toISOString(),
    };
  }

  private async list(path: string): Promise<Record<string, any>[]> {
    const value = await this.#http.json("GET", path);
    if (!Array.isArray(value) || value.length > 100) throw invalid();
    return value.map(record);
  }

  private webUrl(value: unknown): string {
    const url = new URL(bounded(value, 2_048));
    if (url.protocol !== "https:" || url.origin !== this.#webOrigin) {
      throw invalid();
    }
    return url.toString();
  }
}

function repoPath(value: string): string {
  const parts = value.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw invalid();
  }
  return parts.map(encodeURIComponent).join("/");
}
function segment(value: string): string {
  if (!value || value.includes("/") || value.includes("\\")) throw invalid();
  return encodeURIComponent(value);
}
function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, any>;
}
function bounded(value: unknown, max: number): string {
  if (typeof value !== "string" || !value || value.length > max) throw invalid();
  return value;
}
function externalId(value: unknown): string {
  const result = String(value ?? "");
  if (!result || result.length > 500) throw invalid();
  return result;
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw invalid();
  return Number(value);
}
function invalid(): AgentHostError {
  return new AgentHostError(
    "forge_response_invalid",
    "GitHub response invalid.",
    502,
  );
}
