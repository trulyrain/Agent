import { AgentHostError } from "../errors";
import {
  forgeWriteReceiptSchema,
  type ExecutableForgeWriteAction,
  type ForgeWriteAdapter,
  type ForgeWriteReceipt,
} from "./forge-write-contract";
import { SafeForgeHttp } from "./safe-forge-http";

export interface GitHubWriteAdapterOptions {
  connectionId: string;
  connectionRevision: number;
  apiBaseUrl?: string;
  apiPath?: string;
  resolveToken: () => Promise<string>;
  pushBranch: (
    action: Extract<ExecutableForgeWriteAction, { kind: "push" }>,
    correlationKey: string,
  ) => Promise<{ externalObjectId: string; alreadyApplied: boolean }>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class GitHubWriteAdapter implements ForgeWriteAdapter {
  readonly connection;
  readonly #http: SafeForgeHttp;
  readonly #pushBranch: GitHubWriteAdapterOptions["pushBranch"];
  readonly #now: () => number;

  constructor(options: GitHubWriteAdapterOptions) {
    this.connection = Object.freeze({
      connectionId: options.connectionId,
      revision: options.connectionRevision,
      kind: "github" as const,
    });
    this.#http = new SafeForgeHttp({
      baseUrl: options.apiBaseUrl ?? "https://api.github.com",
      apiPath: options.apiPath ?? "/",
      resolveAuthorization: async () =>
        `Bearer ${await options.resolveToken()}`,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.#pushBranch = options.pushBranch;
    this.#now = options.now ?? Date.now;
  }

  async execute(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
  ): Promise<ForgeWriteReceipt> {
    const repo = repoPath(action.repositoryExternalId);
    let externalObjectId: string;
    let alreadyApplied = false;
    if (action.kind === "push") {
      const result = await this.#pushBranch(action, correlationKey);
      externalObjectId = result.externalObjectId;
      alreadyApplied = result.alreadyApplied;
    } else if (action.kind === "draft-change-request") {
      const value = await this.#http.json("POST", `repos/${repo}/pulls`, {
        head: action.sourceBranch,
        base: action.targetBranch,
        title: action.title,
        body: marker(action.description, correlationKey),
        draft: true,
      });
      externalObjectId = externalId(value.number);
    } else if (action.kind === "comment") {
      const value = await this.#http.json(
        "POST",
        `repos/${repo}/issues/${action.subjectIid}/comments`,
        { body: marker(action.body, correlationKey) },
      );
      externalObjectId = externalId(value.id);
    } else if (action.kind === "pipeline-trigger") {
      await this.#http.json("POST", `repos/${repo}/dispatches`, {
        event_type: "ari-agent-work",
        client_payload: {
          ref: action.ref,
          variables: action.variables,
          ari_correlation_key: correlationKey,
        },
      });
      externalObjectId = correlationKey;
    } else {
      await this.#http.json(
        "POST",
        `repos/${repo}/actions/runs/${segment(action.pipelineExternalId)}/rerun`,
      );
      externalObjectId = action.pipelineExternalId;
    }
    return this.receipt(
      action,
      correlationKey,
      externalObjectId,
      alreadyApplied,
    );
  }

  async reconcile(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
  ): Promise<ForgeWriteReceipt | undefined> {
    const repo = repoPath(action.repositoryExternalId);
    if (action.kind === "push") {
      const value = await this.#http.json(
        "GET",
        `repos/${repo}/git/ref/heads/${encodeURIComponent(action.branch)}`,
      );
      if (value?.object?.sha !== action.sourceSha) return undefined;
      return this.receipt(action, correlationKey, action.branch, true);
    }
    const path =
      action.kind === "draft-change-request"
        ? `repos/${repo}/pulls?state=all&per_page=100`
        : action.kind === "comment"
          ? `repos/${repo}/issues/${action.subjectIid}/comments?per_page=100`
          : `repos/${repo}/actions/runs?per_page=100`;
    const raw = await this.#http.json("GET", path);
    const values = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.workflow_runs)
        ? raw.workflow_runs
        : [];
    const found = values.find((value: unknown) =>
      JSON.stringify(value).includes(correlationKey),
    );
    if (!found) return undefined;
    return this.receipt(
      action,
      correlationKey,
      externalId(found.number ?? found.id),
      true,
    );
  }

  private receipt(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
    externalObjectId: string,
    alreadyApplied: boolean,
  ) {
    return forgeWriteReceiptSchema.parse({
      connection: this.connection,
      actionKind: action.kind,
      repositoryExternalId: action.repositoryExternalId,
      correlationKey,
      externalObjectId,
      status: alreadyApplied ? "already-applied" : "applied",
      observedAt: new Date(this.#now()).toISOString(),
    });
  }
}

function marker(value: string, correlationKey: string): string {
  return `${value}\n\n<!-- ari-correlation:${correlationKey} -->`;
}
function repoPath(value: string): string {
  const parts = value.split("/");
  if (parts.length !== 2 || parts.some((part) => !part)) throw invalid();
  return parts.map(encodeURIComponent).join("/");
}
function segment(value: string): string {
  if (!value || value.includes("/") || value.includes("\\")) throw invalid();
  return encodeURIComponent(value);
}
function externalId(value: unknown): string {
  const result = String(value ?? "");
  if (!result || result.length > 500) throw invalid();
  return result;
}
function invalid(): AgentHostError {
  return new AgentHostError(
    "forge_response_invalid",
    "GitHub response invalid.",
    502,
  );
}
