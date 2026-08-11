import { timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

import { ZodError } from "zod";

import { AgentHostDatabase } from "./database";
import {
  acquireDatabaseLineageLease,
  releaseDatabaseLineageLease,
  type DatabaseLineageLease,
} from "./database-lineage-lease";
import { AgentHostError } from "./errors";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcRequestSchema,
  type RpcFailure,
  type RpcSuccess,
} from "./protocol";
import {
  decodeRuntimeStageEnvelope,
  MAX_RUNTIME_STAGE_ENVELOPE_BYTES,
  RUNTIME_STAGE_CONTENT_TYPE,
  RUNTIME_STAGE_ENDPOINT,
} from "./runtime/stage-envelope";
import {
  runtimeStageDiscardParamsSchema,
  runtimeStageDiscardResultSchema,
  runtimeStageResultSchema,
  type RuntimeStageCoordinator,
} from "./runtime/stage-coordinator";
import {
  AgentHostService,
  type GitWorkspaceRuntimeFactory,
  type TerminalRuntimeFactory,
  type TerminalRuntimePort,
} from "./service";
import type { RuntimeProcessSupervisor } from "./runtime/supervisor";
import {
  decodeTerminalStageEnvelope,
  TERMINAL_STAGE_CONTENT_TYPE,
  TERMINAL_STAGE_ENDPOINT,
  TERMINAL_STAGE_MAX_ENVELOPE_BYTES,
  terminalStageDiscardParamsSchema,
  terminalStageDiscardResultSchema,
  terminalStageResultSchema,
} from "./terminal/terminal-stage-envelope";
import type {
  TerminalWorkspaceClaimRegistry,
} from "./terminal/terminal-workspace-claim";
import {
  GIT_REPOSITORY_STAGE_CONTENT_TYPE,
  GIT_REPOSITORY_STAGE_ENDPOINT,
  GIT_REPOSITORY_STAGE_MAX_BYTES,
  gitRepositoryStageResultSchema,
} from "./workspace/git-repository-stage";
import type { GitWorkspaceRuntime } from "./workspace/git-workspace-runtime";
import {
  GIT_EDIT_STAGE_CONTENT_TYPE,
  GIT_EDIT_STAGE_ENDPOINT,
  GIT_EDIT_STAGE_MAX_BYTES,
  gitEditStageResultSchema,
} from "./workspace/git-edit-stage";
import type { ForgeHostRuntime } from "./forge/forge-host-runtime";
import type { ManagedToolAdapterRegistry, ManagedToolCredentialResolver } from "./tools/managed-tool-adapter";
import type { ManagedBrowserAdapter, ManagedBrowserCredentialResolver } from "./browser/managed-browser-adapter";
import {
  GIT_PUSH_STAGE_CONTENT_TYPE,
  GIT_PUSH_STAGE_ENDPOINT,
  GIT_PUSH_STAGE_MAX_BYTES,
  gitPushStageResultSchema,
} from "./forge/git-push-stage";
import {
  ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
  ASSISTANT_SCHEDULE_REQUEST_ENDPOINT,
  ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES,
  ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT,
  assistantScheduleExecutionRequestParamsSchema,
  assistantScheduleRequestStageResultSchema,
} from "./schedules/assistant-schedule-protocol";

const MAX_RPC_BODY_BYTES = 52 * 1024 * 1024;
const MAX_RUNTIME_STAGE_CONTROL_BODY_BYTES = 4 * 1024;
const MAX_TERMINAL_STAGE_CONTROL_BODY_BYTES = 8 * 1024;
const MAX_ASSISTANT_SCHEDULE_REQUEST_CONTROL_BYTES = 4 * 1024;
const ASSISTANT_SCHEDULE_REQUEST_STAGE_RECEIVE_TIMEOUT_MS = 10_000;
const RUNTIME_STAGE_RECEIVE_TIMEOUT_MS = 10_000;
const MAX_EPHEMERAL_PORT_ATTEMPTS = 32;
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53,
  69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117,
  119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514,
  515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989,
  990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export const AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT =
  "/internal/launcher/shutdown";

export interface AgentHostServerOptions {
  database: AgentHostDatabase;
  token: string;
  hostId: string;
  port?: number;
  leaseTtlMs?: number;
  now?: () => number;
  runtimeDirectory?: string;
  runtimeSupervisor?: RuntimeProcessSupervisor;
  runtimeStaging?: RuntimeStageCoordinator;
  terminalRuntime?: TerminalRuntimePort;
  terminalRuntimeFactory?: TerminalRuntimeFactory;
  terminalWorkspaceClaims?: TerminalWorkspaceClaimRegistry;
  gitWorkspaceRuntime?: GitWorkspaceRuntime;
  gitWorkspaceRuntimeFactory?: GitWorkspaceRuntimeFactory;
  forgeRuntime?: ForgeHostRuntime;
  managedToolCredentialResolver?: ManagedToolCredentialResolver;
  managedToolAdapters?: ManagedToolAdapterRegistry;
  managedToolArtifactDirectory?: string;
  managedBrowserAdapter?: ManagedBrowserAdapter;
  managedBrowserCredentialResolver?: ManagedBrowserCredentialResolver;
  managedBrowserArtifactDirectory?: string;
  assistantScheduleRequestDirectory?: string;
  databaseLineageLeaseDirectory?: string;
  requestLauncherShutdown?: () => Promise<void>;
}

export class AgentHostServer {
  readonly service: AgentHostService;
  private readonly server: http.Server;
  private readonly token: string;
  private readonly runtimeStaging?: RuntimeStageCoordinator;
  private readonly terminalWorkspaceClaims?: TerminalWorkspaceClaimRegistry;
  private readonly gitWorkspaceRuntime?: GitWorkspaceRuntime;
  private readonly forgeRuntime?: ForgeHostRuntime;
  private readonly requestLauncherShutdown?: () => Promise<void>;
  private readonly database: AgentHostDatabase;
  private readonly databaseLineageLeaseDirectory?: string;
  private databaseLineageLease?: DatabaseLineageLease;
  private requestedPort: number;
  private listeningPort?: number;
  private starting = false;
  private closing = false;
  private serviceNeedsStop = false;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private startAttempt?: Promise<void>;
  private closeAttempt?: Promise<void>;
  private admittedOrdinaryRequests = 0;
  private ordinaryRequestsDrained?: {
    promise: Promise<void>;
    resolve: () => void;
  };

  constructor(options: AgentHostServerOptions) {
    if (Buffer.byteLength(options.token, "utf8") < 32) {
      throw new AgentHostError(
        "invalid_configuration",
        "Agent Host RPC token must contain at least 32 bytes.",
        500,
      );
    }
    this.token = options.token;
    this.database = options.database;
    this.databaseLineageLeaseDirectory =
      options.databaseLineageLeaseDirectory;
    const supervisorStaging = options.runtimeSupervisor?.runtimeStaging;
    if (
      options.runtimeStaging &&
      supervisorStaging !== options.runtimeStaging
    ) {
      throw new AgentHostError(
        "invalid_configuration",
        "Agent Host Runtime staging must be owned by its process supervisor.",
        500,
      );
    }
    this.runtimeStaging =
      options.runtimeStaging ?? supervisorStaging;
    this.requestLauncherShutdown = options.requestLauncherShutdown;
    this.requestedPort = options.port ?? 3210;
    if (
      !Number.isSafeInteger(this.requestedPort) ||
      this.requestedPort < 0 ||
      this.requestedPort > 65_535 ||
      (this.requestedPort !== 0 && FETCH_BLOCKED_PORTS.has(this.requestedPort))
    ) {
      throw new AgentHostError(
        "invalid_configuration",
        "Agent Host RPC port is not browser-safe.",
        500,
      );
    }
    this.service = new AgentHostService(options.database, {
      hostId: options.hostId,
      schedulerLeaseTtlMs: options.leaseTtlMs,
      now: options.now,
      runtimeDirectory: options.runtimeDirectory,
      runtimeSupervisor: options.runtimeSupervisor,
      runtimeStaging: this.runtimeStaging,
      terminalRuntime: options.terminalRuntime,
      terminalRuntimeFactory: options.terminalRuntimeFactory,
      gitWorkspaceRuntime: options.gitWorkspaceRuntime,
      gitWorkspaceRuntimeFactory: options.gitWorkspaceRuntimeFactory,
      forgeRuntime: options.forgeRuntime,
      managedToolCredentialResolver: options.managedToolCredentialResolver,
      managedToolAdapters: options.managedToolAdapters,
      managedToolArtifactDirectory: options.managedToolArtifactDirectory,
      managedBrowserAdapter: options.managedBrowserAdapter,
      managedBrowserCredentialResolver: options.managedBrowserCredentialResolver,
      managedBrowserArtifactDirectory: options.managedBrowserArtifactDirectory,
      assistantScheduleRequestDirectory:
        options.assistantScheduleRequestDirectory,
    });
    this.terminalWorkspaceClaims =
      options.terminalWorkspaceClaims ??
      this.service.terminalWorkspaceClaims;
    this.gitWorkspaceRuntime = this.service.gitWorkspaceRuntime;
    this.forgeRuntime = options.forgeRuntime;
    this.server = http.createServer((request, response) => {
      void this.route(request, response);
    });
  }

  get url(): string {
    if (this.listeningPort === undefined) throw new Error("Agent Host is not listening.");
    return `http://127.0.0.1:${this.listeningPort}`;
  }

  async start(): Promise<void> {
    if (this.startAttempt) return this.startAttempt;
    if (this.closing) {
      throw new AgentHostError(
        "host_stopping",
        "The Agent Host cannot start after shutdown has been requested.",
        503,
      );
    }
    this.starting = true;
    const attempt = this.runLifecycle(() => this.startInOrder());
    this.startAttempt = attempt;
    try {
      await attempt;
    } catch (error) {
      this.starting = false;
      try {
        await this.close();
      } catch (shutdownError) {
        throw new AggregateError(
          [error, shutdownError],
          "Agent Host startup failed and its runtime could not be drained.",
        );
      }
      throw error;
    } finally {
      if (this.startAttempt === attempt) {
        this.startAttempt = undefined;
      }
    }
  }

  async close(): Promise<void> {
    // Admission closes synchronously. The serialized drain may need to wait
    // for startup or an already-admitted request, but no new ordinary request
    // may enter while it does so.
    this.starting = false;
    this.closing = true;
    if (this.closeAttempt) return this.closeAttempt;
    const attempt = this.runLifecycle(() => this.closeInOrder());
    this.closeAttempt = attempt;
    try {
      await attempt;
    } finally {
      if (this.closeAttempt === attempt) {
        this.closeAttempt = undefined;
      }
    }
  }

  private async startInOrder(): Promise<void> {
    this.assertStartupOpen();
    this.database.assertDatabaseLineageExecutionAllowed();
    this.listeningPort = await this.bindBrowserSafeLoopbackPort();
    this.assertStartupOpen();
    if (this.databaseLineageLeaseDirectory) {
      const binding = this.database.assistantScheduleRequestNamespaceBinding();
      this.databaseLineageLease = acquireDatabaseLineageLease(
        this.databaseLineageLeaseDirectory,
        binding.namespaceId,
      );
    }
    this.assertStartupOpen();
    // Bind the private listener before the service can register a Host or
    // acquire a durable lease. Every ordinary route remains 503-only until
    // those mutations and Runtime reconciliation complete successfully.
    this.serviceNeedsStop = true;
    await this.service.start();
    this.assertStartupOpen();
    this.starting = false;
  }

  private async bindBrowserSafeLoopbackPort(): Promise<number> {
    const attempts = this.requestedPort === 0
      ? MAX_EPHEMERAL_PORT_ATTEMPTS
      : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(this.requestedPort, "127.0.0.1");
      });
      const address = this.server.address();
      if (!address || typeof address === "string") {
        throw new Error("Agent Host did not receive a TCP address.");
      }
      if (!FETCH_BLOCKED_PORTS.has(address.port)) return address.port;
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) => error ? reject(error) : resolve());
      });
    }
    throw new AgentHostError(
      "host_unavailable",
      "Agent Host could not bind a browser-safe loopback port.",
      503,
    );
  }

  private async closeInOrder(): Promise<void> {
    await this.waitForOrdinaryRequestsToDrain();
    if (this.serviceNeedsStop) {
      // Keep the listener bound in its 503-only state until the Runtime has
      // proved that every owned process is drained. A failed stop remains
      // retryable and must not advance to listener or database teardown.
      await this.service.stop();
      this.serviceNeedsStop = false;
    }
    if (this.server.listening) {
      if (this.databaseLineageLease) {
        releaseDatabaseLineageLease(this.databaseLineageLease);
        this.databaseLineageLease = undefined;
      }
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) =>
          error ? reject(error) : resolve(),
        );
        this.server.closeIdleConnections();
      });
    } else if (this.databaseLineageLease) {
      releaseDatabaseLineageLease(this.databaseLineageLease);
      this.databaseLineageLease = undefined;
    }
    this.runtimeStaging?.clear();
    this.terminalWorkspaceClaims?.clear();
    this.gitWorkspaceRuntime?.staging.clear();
    this.gitWorkspaceRuntime?.editStaging.clear();
    this.forgeRuntime?.gitPushStaging?.clear();
    this.listeningPort = undefined;
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    applySecurityHeaders(response);
    // A failed Runtime drain deliberately leaves the listener in its closing
    // state, and startup may itself be waiting on recovery. The authenticated
    // launcher must always be able to request or retry the exact same shutdown
    // controller without reopening any ordinary RPC surface.
    if (request.url === AGENT_HOST_LAUNCHER_SHUTDOWN_ENDPOINT) {
      return this.launcherShutdown(request, response);
    }
    if (this.starting) {
      closeAfterResponse(request, response);
      return json(response, 503, { error: "Agent Host is starting." });
    }
    if (this.closing) {
      response.setHeader("Connection", "close");
      return json(response, 503, { error: "Agent Host is stopping." });
    }

    this.admittedOrdinaryRequests += 1;
    try {
      await this.routeOrdinary(request, response);
    } finally {
      this.releaseOrdinaryRequest();
    }
  }

  private async routeOrdinary(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method === "GET" && request.url === "/health") {
      return json(response, 200, this.service.health());
    }
    if (
      (request.method === "POST" || request.method === "DELETE") &&
      request.url === RUNTIME_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The Runtime stage request is not authorized.",
            401,
          ),
        );
      }
      return request.method === "POST"
        ? this.stageRuntime(request, response)
        : this.discardRuntimeStage(request, response);
    }
    if (
      (request.method === "POST" || request.method === "DELETE") &&
      request.url === TERMINAL_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The terminal stage request is not authorized.",
            401,
          ),
        );
      }
      return request.method === "POST"
        ? this.stageTerminal(request, response)
        : this.discardTerminalStage(request, response);
    }
    if (
      request.method === "POST" &&
      request.url === GIT_REPOSITORY_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The Git repository stage request is not authorized.",
            401,
          ),
        );
      }
      return this.stageGitRepository(request, response);
    }
    if (
      request.method === "POST" &&
      request.url === GIT_EDIT_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The Git edit stage request is not authorized.",
            401,
          ),
        );
      }
      return this.stageGitEdit(request, response);
    }
    if (
      request.method === "POST" &&
      request.url === GIT_PUSH_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The Forge Git push stage request is not authorized.",
            401,
          ),
        );
      }
      return this.stageForgeGitPush(request, response);
    }
    if (
      request.method === "POST" &&
      request.url === ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The scheduled request stage is not authorized.",
            401,
          ),
        );
      }
      return this.stageAssistantScheduleRequest(request, response);
    }
    if (
      request.method === "POST" &&
      request.url === ASSISTANT_SCHEDULE_REQUEST_ENDPOINT
    ) {
      if (!authorized(request.headers.authorization, this.token)) {
        closeAfterResponse(request, response);
        return internalFailure(
          response,
          new AgentHostError(
            "unauthorized",
            "The scheduled request read is not authorized.",
            401,
          ),
        );
      }
      return this.readAssistantScheduleRequest(request, response);
    }
    if (request.method !== "POST" || request.url !== "/rpc") {
      closeAfterResponse(request, response);
      return json(response, 404, { error: "Not found." });
    }
    if (!authorized(request.headers.authorization, this.token)) {
      closeAfterResponse(request, response);
      return json(response, 401, { error: "Unauthorized." });
    }

    let requestId = "invalid-request";
    try {
      const body = await readJsonBody(
        request,
        GIT_REPOSITORY_STAGE_MAX_BYTES,
      );
      const rpcRequest = rpcRequestSchema.parse(body);
      requestId = rpcRequest.requestId;
      const result = await this.service.handle(rpcRequest);
      const payload: RpcSuccess = {
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        ok: true,
        result,
      };
      return json(response, 200, payload);
    } catch (error) {
      const normalized = normalizeError(error);
      const payload: RpcFailure = {
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        ok: false,
        error: { code: normalized.code, message: normalized.message },
      };
      return json(response, normalized.status, payload);
    }
  }

  private runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const attempt = this.lifecycleTail.then(operation);
    // Only the private queue tail is normalized. Every caller still receives
    // the original attempt and therefore its exact success or failure.
    this.lifecycleTail = attempt.then(
      () => undefined,
      () => undefined,
    );
    return attempt;
  }

  private async stageGitRepository(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.gitWorkspaceRuntime) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "git_stage_unavailable",
          "The Agent Host Git repository stage is not configured.",
          503,
        ),
      );
    }
    if (
      request.headers["content-type"] !==
      GIT_REPOSITORY_STAGE_CONTENT_TYPE
    ) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "git_stage_content_type_invalid",
          "The Git repository stage content type is invalid.",
          415,
        ),
      );
    }
    try {
      const body = await readJsonBody(request);
      const staged = gitRepositoryStageResultSchema.parse(
        await this.gitWorkspaceRuntime.staging.stage(body),
      );
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: staged,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }

  private async stageGitEdit(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.gitWorkspaceRuntime) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "git_edit_stage_unavailable",
          "The Agent Host Git edit stage is not configured.",
          503,
        ),
      );
    }
    if (
      request.headers["content-type"] !==
      GIT_EDIT_STAGE_CONTENT_TYPE
    ) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "git_edit_stage_content_type_invalid",
          "The Git edit stage content type is invalid.",
          415,
        ),
      );
    }
    try {
      const body = await readJsonBody(
        request,
        GIT_EDIT_STAGE_MAX_BYTES,
      );
      const staged = gitEditStageResultSchema.parse(
        this.gitWorkspaceRuntime.editStaging.stage(body),
      );
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: staged,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }

  private async stageForgeGitPush(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const staging = this.forgeRuntime?.gitPushStaging;
    if (!staging) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "forge_git_push_stage_unavailable",
          "The Agent Host Forge Git push stage is not configured.",
          503,
        ),
      );
    }
    if (request.headers["content-type"] !== GIT_PUSH_STAGE_CONTENT_TYPE) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "forge_git_push_stage_content_type_invalid",
          "The Forge Git push stage content type is invalid.",
          415,
        ),
      );
    }
    try {
      const body = await readJsonBody(
        request,
        GIT_PUSH_STAGE_MAX_BYTES,
      );
      const staged = gitPushStageResultSchema.parse(
        await staging.stage(body),
      );
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: staged,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }

  private async readAssistantScheduleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.headers["content-type"] !== "application/json") {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "schedule_request_content_type_invalid",
          "The scheduled request control content type is invalid.",
          415,
        ),
      );
    }
    let bytes: Buffer | undefined;
    try {
      const input = assistantScheduleExecutionRequestParamsSchema.parse(
        await readJsonBody(
          request,
          MAX_ASSISTANT_SCHEDULE_REQUEST_CONTROL_BYTES,
        ),
      );
      bytes = await this.service.readScheduledExecutionRequest(input);
      response.statusCode = 200;
      response.setHeader("Content-Type", ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE);
      response.setHeader("Content-Length", String(bytes.byteLength));
      response.setHeader("Cache-Control", "no-store");
      const owned = bytes;
      await new Promise<void>((resolve, reject) => {
        const clear = () => owned.fill(0);
        response.once("close", clear);
        response.end(owned, () => {
          response.off("close", clear);
          clear();
          resolve();
        });
        response.once("error", reject);
      });
      bytes = undefined;
    } catch (error) {
      bytes?.fill(0);
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }

  private async stageAssistantScheduleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.headers["content-type"] !== ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "schedule_request_content_type_invalid",
          "The scheduled request stage content type is invalid.",
          415,
        ),
      );
    }
    let bytes: Buffer | undefined;
    try {
      bytes = await readAssistantScheduleRequestBody(
        request,
        ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES,
        ASSISTANT_SCHEDULE_REQUEST_STAGE_RECEIVE_TIMEOUT_MS,
      );
      const result = assistantScheduleRequestStageResultSchema.parse(
        await this.service.stageAssistantScheduleRequest(bytes),
      );
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    } finally {
      bytes?.fill(0);
    }
  }

  private assertStartupOpen(): void {
    if (!this.closing) return;
    throw new AgentHostError(
      "host_stopping",
      "The Agent Host shutdown request interrupted startup.",
      503,
    );
  }

  private waitForOrdinaryRequestsToDrain(): Promise<void> {
    if (this.admittedOrdinaryRequests === 0) {
      return Promise.resolve();
    }
    if (!this.ordinaryRequestsDrained) {
      let resolve!: () => void;
      const promise = new Promise<void>((settled) => {
        resolve = settled;
      });
      this.ordinaryRequestsDrained = { promise, resolve };
    }
    return this.ordinaryRequestsDrained.promise;
  }

  private releaseOrdinaryRequest(): void {
    this.admittedOrdinaryRequests -= 1;
    if (this.admittedOrdinaryRequests < 0) {
      this.admittedOrdinaryRequests = 0;
      throw new Error("Agent Host ordinary request accounting underflowed.");
    }
    if (this.admittedOrdinaryRequests !== 0) return;
    const drained = this.ordinaryRequestsDrained;
    this.ordinaryRequestsDrained = undefined;
    drained?.resolve();
  }

  private launcherShutdown(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    if (
      request.method !== "POST" ||
      !isLoopbackPeer(request.socket.remoteAddress)
    ) {
      closeAfterResponse(request, response);
      return json(response, 404, { error: "Not found." });
    }
    if (!authorized(request.headers.authorization, this.token)) {
      closeAfterResponse(request, response);
      return json(response, 401, { error: "Unauthorized." });
    }
    if (!hasStrictlyEmptyBody(request)) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "launcher_shutdown_body_invalid",
          "The launcher shutdown request body must be empty.",
          400,
        ),
      );
    }
    const shutdown = this.requestLauncherShutdown;
    if (!shutdown) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "launcher_shutdown_unavailable",
          "The launcher shutdown controller is unavailable.",
          503,
        ),
      );
    }

    response.shouldKeepAlive = false;
    response.setHeader("Connection", "close");
    response.once("finish", () => {
      setImmediate(() => {
        // The launcher observes process exit and retries this same endpoint
        // when a bounded drain attempt fails. Never leak an internal failure
        // or turn it into an unhandled rejection after the response is sent.
        void shutdown().catch(() => undefined);
      });
    });
    return json(response, 202, {
      schemaVersion: 1,
      accepted: true,
    });
  }

  private async stageRuntime(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.runtimeStaging) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "runtime_stage_unavailable",
          "The Agent Host Runtime stage is not configured.",
          503,
        ),
      );
    }
    if (request.headers["content-type"] !== RUNTIME_STAGE_CONTENT_TYPE) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "runtime_stage_content_type_invalid",
          "The Runtime stage content type is invalid.",
          415,
        ),
      );
    }

    let wire: Buffer | undefined;
    let envelope: ReturnType<typeof decodeRuntimeStageEnvelope> | undefined;
    try {
      wire = await readBoundedBinaryBody(
        request,
        MAX_RUNTIME_STAGE_ENVELOPE_BYTES,
        RUNTIME_STAGE_RECEIVE_TIMEOUT_MS,
      );
      envelope = decodeRuntimeStageEnvelope(wire);
      wire.fill(0);
      wire = undefined;
      const staged = runtimeStageResultSchema.safeParse(
        await this.runtimeStaging.stage(
          envelope.metadata,
          envelope.promptBytes,
        ),
      );
      if (!staged.success) {
        throw new AgentHostError(
          "runtime_stage_integrity_error",
          "The Runtime stage result is inconsistent.",
          500,
        );
      }
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: staged.data,
      });
    } catch (error) {
      // Any failure may occur before the declared body has been drained
      // (for example an oversized Content-Length). Retire the connection so
      // unread private payload bytes cannot remain on a keep-alive socket.
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    } finally {
      wire?.fill(0);
      envelope?.zeroize();
    }
  }

  private async discardRuntimeStage(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.runtimeStaging) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "runtime_stage_unavailable",
          "The Agent Host Runtime stage is not configured.",
          503,
        ),
      );
    }
    if (request.headers["content-type"] !== "application/json") {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "runtime_stage_content_type_invalid",
          "The Runtime stage content type is invalid.",
          415,
        ),
      );
    }
    try {
      const input = runtimeStageDiscardParamsSchema.parse(
        await readJsonBody(
          request,
          MAX_RUNTIME_STAGE_CONTROL_BODY_BYTES,
        ),
      );
      const discarded = runtimeStageDiscardResultSchema.safeParse(
        await this.runtimeStaging.discardByReceipt(input),
      );
      if (!discarded.success) {
        throw new AgentHostError(
          "runtime_stage_integrity_error",
          "The Runtime stage result is inconsistent.",
          500,
        );
      }
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: discarded.data,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }

  private async stageTerminal(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.terminalWorkspaceClaims) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "terminal_stage_unavailable",
          "The Agent Host terminal stage is not configured.",
          503,
        ),
      );
    }
    if (request.headers["content-type"] !== TERMINAL_STAGE_CONTENT_TYPE) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "terminal_stage_content_type_invalid",
          "The terminal stage content type is invalid.",
          415,
        ),
      );
    }
    let wire: Buffer | undefined;
    let envelope:
      | ReturnType<typeof decodeTerminalStageEnvelope>
      | undefined;
    try {
      wire = await readBoundedBinaryBody(
        request,
        TERMINAL_STAGE_MAX_ENVELOPE_BYTES,
        RUNTIME_STAGE_RECEIVE_TIMEOUT_MS,
      );
      envelope = decodeTerminalStageEnvelope(wire);
      wire.fill(0);
      wire = undefined;
      const staged = terminalStageResultSchema.safeParse(
        await this.terminalWorkspaceClaims.issueWithResult({
          launch: envelope.metadata.launch,
          workspacePath: envelope.workspacePath,
        }),
      );
      if (!staged.success) {
        throw new AgentHostError(
          "terminal_stage_integrity_error",
          "The terminal stage result is inconsistent.",
          500,
        );
      }
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result: staged.data,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    } finally {
      wire?.fill(0);
      envelope?.zeroize();
    }
  }

  private async discardTerminalStage(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.terminalWorkspaceClaims) {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "terminal_stage_unavailable",
          "The Agent Host terminal stage is not configured.",
          503,
        ),
      );
    }
    if (request.headers["content-type"] !== "application/json") {
      closeAfterResponse(request, response);
      return internalFailure(
        response,
        new AgentHostError(
          "terminal_stage_content_type_invalid",
          "The terminal stage content type is invalid.",
          415,
        ),
      );
    }
    try {
      const input = terminalStageDiscardParamsSchema.parse(
        await readJsonBody(
          request,
          MAX_TERMINAL_STAGE_CONTROL_BODY_BYTES,
        ),
      );
      const result = terminalStageDiscardResultSchema.parse({
        discarded: this.terminalWorkspaceClaims.discard(
          input.launch,
        ),
      });
      return json(response, 200, {
        schemaVersion: 1,
        ok: true,
        result,
      });
    } catch (error) {
      closeAfterResponse(request, response);
      return internalFailure(response, error);
    }
  }
}

function authorized(value: string | undefined, expectedToken: string): boolean {
  if (!value?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(value.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  try {
    return (
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected)
    );
  } finally {
    supplied.fill(0);
    expected.fill(0);
  }
}

function isLoopbackPeer(address: string | undefined): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function hasStrictlyEmptyBody(request: IncomingMessage): boolean {
  const contentLength = request.headers["content-length"];
  return (
    request.headers["transfer-encoding"] === undefined &&
    !Array.isArray(contentLength) &&
    (contentLength === undefined || contentLength === "0")
  );
}

async function readJsonBody(
  request: IncomingMessage,
  maximumBytes = MAX_RPC_BODY_BYTES,
): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maximumBytes) {
      throw new AgentHostError(
        "payload_too_large",
        "The request payload exceeds the size limit.",
        413,
      );
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AgentHostError("invalid_json", "RPC payload is not valid JSON.", 400, { cause: error });
  }
}

async function readBoundedBinaryBody(
  request: IncomingMessage,
  maximumBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  const contentLength = request.headers["content-length"];
  if (
    Array.isArray(contentLength) ||
    typeof contentLength !== "string" ||
    !/^[1-9][0-9]*$/.test(contentLength)
  ) {
    throw new AgentHostError(
      "runtime_stage_length_invalid",
      "The Runtime stage content length is invalid.",
      411,
    );
  }
  const expectedBytes = Number(contentLength);
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 1 ||
    expectedBytes > maximumBytes
  ) {
    throw new AgentHostError(
      "runtime_stage_payload_too_large",
      "The Runtime stage payload exceeds the allowed size.",
      413,
    );
  }

  const body = Buffer.allocUnsafe(expectedBytes);
  let offset = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    request.destroy();
  }, timeoutMs);
  timeout.unref();
  try {
    for await (const chunk of request) {
      const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try {
        if (offset + source.byteLength > expectedBytes) {
          throw new AgentHostError(
            "runtime_stage_length_mismatch",
            "The Runtime stage body length does not match.",
            400,
          );
        }
        source.copy(body, offset);
        offset += source.byteLength;
      } finally {
        source.fill(0);
      }
    }
    if (timedOut) {
      throw new AgentHostError(
        "runtime_stage_receive_timeout",
        "The Runtime stage body was not received in time.",
        408,
      );
    }
    if (offset !== expectedBytes) {
      throw new AgentHostError(
        "runtime_stage_length_mismatch",
        "The Runtime stage body length does not match.",
        400,
      );
    }
    return body;
  } catch (error) {
    body.fill(0);
    if (timedOut) {
      throw new AgentHostError(
        "runtime_stage_receive_timeout",
        "The Runtime stage body was not received in time.",
        408,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function readAssistantScheduleRequestBody(
  request: IncomingMessage,
  maximumBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  if (
    request.headers["content-encoding"] !== undefined ||
    request.headers["transfer-encoding"] !== undefined
  ) {
    throw new AgentHostError(
      "schedule_request_encoding_invalid",
      "The scheduled request must use an unencoded fixed-length body.",
      415,
    );
  }
  const contentLength = request.headers["content-length"];
  if (
    Array.isArray(contentLength) ||
    typeof contentLength !== "string" ||
    !/^[1-9][0-9]*$/.test(contentLength)
  ) {
    throw new AgentHostError(
      "schedule_request_length_invalid",
      "The scheduled request content length is invalid.",
      411,
    );
  }
  const expectedBytes = Number(contentLength);
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 1 ||
    expectedBytes > maximumBytes
  ) {
    throw new AgentHostError(
      "schedule_request_payload_too_large",
      "The scheduled request exceeds the allowed size.",
      413,
    );
  }
  const body = Buffer.allocUnsafe(expectedBytes);
  let offset = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    request.destroy();
  }, timeoutMs);
  timeout.unref();
  try {
    for await (const chunk of request) {
      const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try {
        if (offset + source.byteLength > expectedBytes) {
          throw new AgentHostError(
            "schedule_request_length_mismatch",
            "The scheduled request body length does not match.",
            400,
          );
        }
        source.copy(body, offset);
        offset += source.byteLength;
      } finally {
        source.fill(0);
      }
    }
    if (timedOut) {
      throw new AgentHostError(
        "schedule_request_receive_timeout",
        "The scheduled request body was not received in time.",
        408,
      );
    }
    if (offset !== expectedBytes) {
      throw new AgentHostError(
        "schedule_request_length_mismatch",
        "The scheduled request body length does not match.",
        400,
      );
    }
    return body;
  } catch (error) {
    body.fill(0);
    if (timedOut) {
      throw new AgentHostError(
        "schedule_request_receive_timeout",
        "The scheduled request body was not received in time.",
        408,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof AgentHostError) {
    return { code: error.code, message: error.message, status: error.status };
  }
  if (error instanceof ZodError) {
    return {
      code: "invalid_request",
      message: error.issues[0]?.message ?? "RPC request validation failed.",
      status: 400,
    };
  }
  return { code: "internal_error", message: "Agent Host could not complete the request.", status: 500 };
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'none'");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

function closeAfterResponse(
  request: IncomingMessage,
  response: ServerResponse,
): void {
  response.shouldKeepAlive = false;
  response.setHeader("Connection", "close");
  response.once("finish", () => request.destroy());
}

function internalFailure(
  response: ServerResponse,
  error: unknown,
): void {
  const normalized = normalizeError(error);
  return json(response, normalized.status, {
    schemaVersion: 1,
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
    },
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
