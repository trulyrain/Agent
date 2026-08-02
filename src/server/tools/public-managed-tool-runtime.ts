import type { ManagedToolCredentialRegistry, ManagedToolRuntimeRegistry } from "@/agent-host/protocol";

export function publicManagedToolRuntimeRegistry(
  registry: ManagedToolRuntimeRegistry | undefined,
  credentials?: ManagedToolCredentialRegistry,
) {
  if (!registry) return undefined;
  return {
    schemaVersion: registry.schemaVersion,
    revision: registry.revision,
    credentialRegistryRevision: credentials?.revision ?? 0,
    updatedAt: registry.updatedAt,
    runtimes: registry.runtimes.map((runtime) => ({
      toolId: runtime.toolId,
      capabilityRegistryRevision: runtime.capabilityRegistryRevision,
      configurationRevision: runtime.configurationRevision,
      runtimeRevision: runtime.runtimeRevision,
      adapterKind: runtime.adapterKind,
      credentialSlotCount: runtime.credentialSlotIds.length,
      configuredCredentialSlotCount: runtime.credentialSlotIds.filter((slotId) =>
        credentials?.slots.some((slot) =>
          slot.toolId === runtime.toolId && slot.slotId === slotId &&
          slot.configurationRevision === runtime.configurationRevision && slot.configured,
        ),
      ).length,
      operationAllowlist: [...(runtime.operationAllowlist ?? [])],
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
