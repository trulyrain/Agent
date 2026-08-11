import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";

export type ManagedToolProbeResult = {
  ok: boolean;
  code: "probe_succeeded" | "adapter_unavailable" | "authentication_required" | "policy_blocked" | "probe_failed";
};

export type ManagedToolInvocationResult = {
  mediaType: "application/json" | "text/plain";
  output: Uint8Array;
  usage?: { source: "provider_reported" | "estimated" | "unavailable"; requests?: number; toolCalls?: number };
};

export interface ManagedToolAdapter {
  probe(input: {
    runtime: ManagedToolRuntime;
    credentials: ReadonlyMap<string, Uint8Array>;
    signal: AbortSignal;
  }): Promise<ManagedToolProbeResult>;
  invoke(input: {
    runtime: ManagedToolRuntime;
    invocation: ManagedToolInvocation;
    operation: string;
    arguments: Readonly<Record<string, unknown>>;
    credentials: ReadonlyMap<string, Uint8Array>;
    signal: AbortSignal;
  }): Promise<ManagedToolInvocationResult>;
  sanitizeResult?(input: {
    runtime: ManagedToolRuntime;
    invocation: ManagedToolInvocation;
    operation: string;
    arguments: Readonly<Record<string, unknown>>;
    result: ManagedToolInvocationResult;
  }): Promise<ManagedToolInvocationResult> | ManagedToolInvocationResult;
}

export interface ManagedToolAdapterRegistry {
  resolve(runtime: ManagedToolRuntime): ManagedToolAdapter | undefined;
}

export interface ManagedToolCredentialResolver {
  get(reference: string): Promise<string | undefined>;
}
