import type {
  AgentDefinition,
  ModelProfile,
  ProviderConnection,
  RuntimeProfile,
} from "@/core/registry";

export interface PublicProviderConnection {
  schemaVersion: 2;
  id: string;
  revision: number;
  displayName: string;
  enabled: boolean;
  userDisabled?: boolean;
  managedBy: ProviderConnection["managedBy"];
  createdAt: string;
  updatedAt: string;
  kind: ProviderConnection["kind"];
  secretConfigured: boolean;
  networkPolicy: ProviderConnection["networkPolicy"];
  discovery: ProviderConnection["discovery"];
  health: ProviderConnection["health"];
  maxSensitivity: ProviderConnection["maxSensitivity"];
  credentialKind?: NonNullable<ProviderConnection["secretRef"]>["kind"];
  originConfigured: boolean;
  origin?: string;
  editableBaseUrl?: string;
}

export interface PublicRegistrySnapshot {
  providerConnections: PublicProviderConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
}

export function toPublicProviderConnection(
  provider: ProviderConnection,
): PublicProviderConnection {
  return {
    schemaVersion: 2,
    id: provider.id,
    revision: provider.revision,
    displayName: provider.displayName,
    enabled: provider.enabled,
    ...(provider.userDisabled === undefined ? {} : { userDisabled: provider.userDisabled }),
    managedBy: provider.managedBy,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
    kind: provider.kind,
    secretConfigured: provider.secretConfigured,
    networkPolicy: provider.networkPolicy,
    discovery: provider.discovery,
    health: provider.health,
    maxSensitivity: provider.maxSensitivity,
    ...(provider.secretRef ? { credentialKind: provider.secretRef.kind } : {}),
    originConfigured: Boolean(provider.baseUrl),
    ...(provider.baseUrl ? { origin: safeOrigin(provider.baseUrl) } : {}),
    ...(provider.baseUrl && provider.managedBy === "user" ? { editableBaseUrl: provider.baseUrl } : {}),
  };
}

export function toPublicRegistrySnapshot(input: {
  providerConnections: ProviderConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
}): PublicRegistrySnapshot {
  return {
    providerConnections: input.providerConnections.map(toPublicProviderConnection),
    modelProfiles: structuredClone(input.modelProfiles),
    runtimeProfiles: structuredClone(input.runtimeProfiles),
    agentDefinitions: structuredClone(input.agentDefinitions),
  };
}

function safeOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}
