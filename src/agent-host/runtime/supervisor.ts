import type {
  RuntimeReasoningEffort,
  RuntimeSessionRecord,
} from "../database";
import { AgentHostError } from "../errors";
import type { RuntimeStageCoordinator } from "./stage-coordinator";

export interface SafeRuntimeLaunchSpec {
  sessionId: string;
  generation: number;
  runtimeKind: "codex-cli";
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  toolGrant?: readonly "web-search"[];
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
}

export interface RuntimeCanonicalWorkspaceProof {
  /**
   * Runtime identity bound to the one-shot canonical workspace claim.
   */
  sessionId: string;
  generation: number;
  /**
   * Exact canonical path used both for redaction and as the child cwd.
   */
  canonicalWorkspace: string;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
}

export interface RuntimeOutputSensitiveInput {
  /**
   * The sink copies and clears this view synchronously. The supervisor and
   * staging broker retain ownership of the original prompt buffer.
   */
  promptBytes: Uint8Array;
  /**
   * Canonical workspace proof taken from the same one-shot launch claim that
   * supplies the child cwd.
   */
  workspace: RuntimeCanonicalWorkspaceProof;
}

export interface RuntimeOutputSink {
  /**
   * Establishes the exact output-redaction context before a process can emit
   * stdout or stderr. Implementations must reject duplicate or late calls.
   */
  registerSensitiveInput(input: RuntimeOutputSensitiveInput): void;
  stdout(chunk: Uint8Array | string): Promise<void>;
  stderr(chunk: Uint8Array | string): Promise<void>;
}

export interface RuntimeProcessExit {
  exitCode: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
}

export interface RuntimeProcessHandle {
  processId: number;
  /**
   * Present only when a child was created but startup could not complete and
   * the supervisor still owns an asynchronously terminating process tree.
   * The caller must retain the handle, must not publish `running`, and must
   * wait for `completion` before releasing ownership.
   */
  startupFailure?: RuntimeProcessExit;
  /**
   * Settles only after the complete owned process tree is proven empty. A
   * root-process exit alone is not completion.
   */
  completion: Promise<RuntimeProcessExit>;
  cancel(): Promise<void>;
  /**
   * Optional native-controller settlement boundary. It is invoked only after
   * the Runtime terminal commit has been durably sealed; implementations must
   * atomically persist an exact empty proof with the terminal session.
   */
  finalizeTerminalController?(input: {
    timestamp: string;
    nowMs: number;
  }): Promise<void>;
}

export interface RuntimeExecutionFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  nowMs: number;
}

/**
 * Process-local capability returned only after a trusted native supervisor
 * has authenticated the currently running Broker instance. When that Broker
 * started after a durable `starting` session with no controller or output,
 * its replacement boundary proves any prior Broker-owned Job handles closed.
 */
export interface RuntimeControllerRecoveryBarrier {
  readonly kind: "windows-runtime-broker-replacement-v1";
  readonly brokerStartedAtMs: number;
  readonly observedAtMs: number;
}

export interface RuntimeProcessSupervisor {
  readonly runtimeStaging?: RuntimeStageCoordinator;
  available(): boolean;
  /**
   * Optional native-controller restart barrier. Implementations must settle
   * every stale controller to an exact empty proof before RuntimeSession
   * recovery is allowed to normalize prior ownership.
   */
  recoverStaleControllers?(
    fence: RuntimeExecutionFence,
  ): Promise<RuntimeControllerRecoveryBarrier | undefined>;
  /**
   * Returning transfers an already tree-bound handle to the caller.
   * The only permitted rejection is RuntimePreSpawnError, which is an
   * authoritative assertion that process creation was never crossed. Plain
   * errors are treated as ownership-unknown and quarantine the Host. After
   * the spawn boundary, every startup problem must return a startupFailure
   * handle so `completion` retains ownership through process-tree and
   * output-producer closure.
   */
  start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
    fence: RuntimeExecutionFence,
  ): Promise<RuntimeProcessHandle>;
}

export class RuntimePreSpawnError extends AgentHostError {
  constructor(
    code: string,
    message: string,
    status = 503,
    options?: ErrorOptions,
  ) {
    super(code, message, status, options);
    this.name = "RuntimePreSpawnError";
  }
}

export class DisabledRuntimeProcessSupervisor
  implements RuntimeProcessSupervisor
{
  available(): boolean {
    return false;
  }

  async start(): Promise<RuntimeProcessHandle> {
    throw new AgentHostError(
      "runtime_unavailable",
      "The Agent Host runtime supervisor is not configured.",
      503,
    );
  }
}

export function safeRuntimeLaunchSpec(
  session: RuntimeSessionRecord,
  toolGrant: readonly "web-search"[] = [],
): SafeRuntimeLaunchSpec {
  return {
    sessionId: session.sessionId,
    generation: session.generation,
    runtimeKind: session.runtimeKind,
    runtimeProfileId: session.runtimeProfileId,
    runtimeProfileRevision: session.runtimeProfileRevision,
    modelProfileId: session.modelProfileId,
    modelProfileRevision: session.modelProfileRevision,
    workspaceBindingId: session.workspaceBindingId,
    permissionPolicyId: session.permissionPolicyId,
    permissionPolicyHash: session.permissionPolicyHash,
    ...(toolGrant.length ? { toolGrant: Object.freeze([...toolGrant]) } : {}),
    effectiveSandbox: session.effectiveSandbox,
    requestedModel: session.requestedModel,
    resolvedModel: session.resolvedModel,
    requestedReasoning: session.requestedReasoning,
    resolvedReasoning: session.resolvedReasoning,
    promptHash: session.promptHash,
    promptByteCount: session.promptByteCount,
  };
}
