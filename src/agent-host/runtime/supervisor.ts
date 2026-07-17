import type {
  RuntimeReasoningEffort,
  RuntimeSessionRecord,
} from "../database";
import { AgentHostError } from "../errors";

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
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
}

export interface RuntimeOutputSink {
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
  completion: Promise<RuntimeProcessExit>;
  cancel(): Promise<void>;
}

export interface RuntimeProcessSupervisor {
  available(): boolean;
  start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle>;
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
    effectiveSandbox: session.effectiveSandbox,
    requestedModel: session.requestedModel,
    resolvedModel: session.resolvedModel,
    requestedReasoning: session.requestedReasoning,
    resolvedReasoning: session.resolvedReasoning,
    promptHash: session.promptHash,
    promptByteCount: session.promptByteCount,
  };
}
