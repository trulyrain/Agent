import { AgentHostError } from "../errors";
import { forgeWriteReceiptSchema } from "./forge-write-contract";
import type {
  ExecutableForgeWriteAction,
  ForgeWriteAdapter,
  ForgeWriteReceipt,
} from "./forge-write-contract";
import { SafeForgeHttp } from "./safe-forge-http";

export interface GitLabWriteAdapterOptions {
  connectionId: string;
  connectionRevision: number;
  baseUrl: string;
  resolveAccessToken: () => Promise<string>;
  pushBranch: (
    action: Extract<ExecutableForgeWriteAction, { kind: "push" }>,
    correlationKey: string,
  ) => Promise<{ externalObjectId: string; alreadyApplied: boolean }>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class GitLabWriteAdapter implements ForgeWriteAdapter {
  readonly connection;
  readonly #http: SafeForgeHttp;
  readonly #pushBranch: GitLabWriteAdapterOptions["pushBranch"];
  readonly #now: () => number;

  constructor(options: GitLabWriteAdapterOptions) {
    this.connection = Object.freeze({
      connectionId: options.connectionId,
      revision: options.connectionRevision,
      kind: "gitlab" as const,
    });
    this.#http = new SafeForgeHttp({
      baseUrl: options.baseUrl,
      apiPath: "/api/v4/",
      resolveAuthorization: async () =>
        `Bearer ${await options.resolveAccessToken()}`,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.#pushBranch = options.pushBranch;
    this.#now = options.now ?? Date.now;
  }

  async execute(
    action: ExecutableForgeWriteAction,
    correlationKey: string,
  ): Promise<ForgeWriteReceipt> {
    let externalObjectId: string;
    let alreadyApplied = false;
    const project = segment(action.repositoryExternalId);
    if (action.kind === "push") {
      const result = await this.#pushBranch(action, correlationKey);
      externalObjectId = result.externalObjectId;
      alreadyApplied = result.alreadyApplied;
    } else if (action.kind === "draft-change-request") {
      const result = await this.#http.json(
        "POST",
        `projects/${project}/merge_requests`,
        {
          source_branch: action.sourceBranch,
          target_branch: action.targetBranch,
          title: action.title.startsWith("Draft:")
            ? action.title
            : `Draft: ${action.title}`,
          description: marker(action.description, correlationKey),
        },
      );
      externalObjectId = externalId(result.iid);
    } else if (action.kind === "comment") {
      const subject =
        action.subjectKind === "issue" ? "issues" : "merge_requests";
      const result = await this.#http.json(
        "POST",
        `projects/${project}/${subject}/${action.subjectIid}/notes`,
        { body: marker(action.body, correlationKey) },
      );
      externalObjectId = externalId(result.id);
    } else if (action.kind === "pipeline-trigger") {
      const variables = Object.entries({
        ...action.variables,
        ARI_CORRELATION_KEY: correlationKey,
      }).map(([key, value]) => ({ key, value, variable_type: "env_var" }));
      const result = await this.#http.json(
        "POST",
        `projects/${project}/pipeline`,
        { ref: action.ref, variables },
      );
      externalObjectId = externalId(result.id);
    } else {
      const result = await this.#http.json(
        "POST",
        `projects/${project}/pipelines/${segment(action.pipelineExternalId)}/retry`,
      );
      externalObjectId = externalId(result.id);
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
    if (action.kind === "push") {
      const branch = await this.#http.json(
        "GET",
        `projects/${segment(action.repositoryExternalId)}/repository/branches/${encodeURIComponent(action.branch)}`,
      );
      if (branch?.commit?.id !== action.sourceSha) return undefined;
      return this.receipt(
        action,
        correlationKey,
        action.branch,
        true,
      );
    }
    const project = segment(action.repositoryExternalId);
    const path =
      action.kind === "draft-change-request"
        ? `projects/${project}/merge_requests?state=all&per_page=100`
        : action.kind === "comment"
          ? `projects/${project}/${
              action.subjectKind === "issue"
                ? "issues"
                : "merge_requests"
            }/${action.subjectIid}/notes?per_page=100`
          : `projects/${project}/pipelines?per_page=100`;
    const values = await this.#http.json("GET", path);
    if (!Array.isArray(values)) throw invalid();
    const found = values.find((value) =>
      JSON.stringify(value).includes(correlationKey),
    );
    if (!found) return undefined;
    return this.receipt(
      action,
      correlationKey,
      externalId(found.iid ?? found.id),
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
function externalId(value: unknown): string {
  const result = String(value ?? "");
  if (!result || result.length > 500) throw invalid();
  return result;
}
function segment(value: string): string {
  if (!value || value.length > 500) throw invalid();
  return encodeURIComponent(value);
}
function invalid(): AgentHostError {
  return new AgentHostError(
    "forge_response_invalid",
    "GitLab response invalid.",
    502,
  );
}
