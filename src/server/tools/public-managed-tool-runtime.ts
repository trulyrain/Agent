import type { ManagedToolRuntimeRegistry } from "@/agent-host/protocol";

export function publicManagedToolRuntimeRegistry(registry: ManagedToolRuntimeRegistry | undefined) {
  if (!registry) return undefined;
  return {
    schemaVersion: registry.schemaVersion,
    revision: registry.revision,
    updatedAt: registry.updatedAt,
    runtimes: registry.runtimes.map((runtime) => ({
      toolId: runtime.toolId,
      capabilityRegistryRevision: runtime.capabilityRegistryRevision,
      runtimeRevision: runtime.runtimeRevision,
      adapterKind: runtime.adapterKind,
      credentialSlotCount: runtime.credentialSlotIds.length,
      workspaceAccess: runtime.workspaceAccess,
      approvalPolicy: runtime.approvalPolicy,
      enabled: runtime.enabled,
      state: runtime.state,
      stateCode: runtime.stateCode,
      dispatchReady: runtime.dispatchReady,
      lastProbedAt: runtime.lastProbedAt,
      createdAt: runtime.createdAt,
      updatedAt: runtime.updatedAt,
    })),
  };
}
