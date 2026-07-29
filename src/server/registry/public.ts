import type {
  AgentDefinition,
  ForgeConnection,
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

export interface PublicForgeConnection {
  schemaVersion: 1;
  id: string;
  revision: number;
  displayName: string;
  enabled: boolean;
  userDisabled?: boolean;
  managedBy: ForgeConnection["managedBy"];
  createdAt: string;
  updatedAt: string;
  kind: ForgeConnection["kind"];
  baseUrl: string;
  secretConfigured: boolean;
  credentialKind?: NonNullable<ForgeConnection["secretRef"]>["kind"];
  health: ForgeConnection["health"];
  authenticatedAccountId?: string;
}

export interface PublicRegistrySnapshot {
  providerConnections: PublicProviderConnection[];
  forgeConnections: PublicForgeConnection[];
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

export function toPublicForgeConnection(
  connection: ForgeConnection,
): PublicForgeConnection {
  return {
    schemaVersion: 1,
    id: connection.id,
    revision: connection.revision,
    displayName: connection.displayName,
    enabled: connection.enabled,
    ...(connection.userDisabled === undefined
      ? {}
      : { userDisabled: connection.userDisabled }),
    managedBy: connection.managedBy,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
    kind: connection.kind,
    baseUrl: connection.baseUrl,
    secretConfigured: connection.secretConfigured,
    ...(connection.secretRef
      ? { credentialKind: connection.secretRef.kind }
      : {}),
    health: connection.health,
    ...(connection.authenticatedAccountId
      ? { authenticatedAccountId: connection.authenticatedAccountId }
      : {}),
  };
}

export function toPublicRegistrySnapshot(input: {
  providerConnections: ProviderConnection[];
  forgeConnections: ForgeConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
}): PublicRegistrySnapshot {
  return {
    providerConnections: input.providerConnections.map(toPublicProviderConnection),
    forgeConnections: input.forgeConnections.map(toPublicForgeConnection),
    modelProfiles: input.modelProfiles.map(toPublicModelProfile),
    runtimeProfiles: input.runtimeProfiles.map(toPublicRuntimeProfile),
    agentDefinitions: input.agentDefinitions.map(toPublicAgentDefinition),
  };
}

export function toPublicModelProfile(model: ModelProfile): ModelProfile {
  return {
    schemaVersion: 1,
    id: model.id,
    revision: model.revision,
    displayName: model.displayName,
    enabled: model.enabled,
    ...(model.userDisabled === undefined
      ? {}
      : { userDisabled: model.userDisabled }),
    managedBy: model.managedBy,
    createdAt: model.createdAt,
    updatedAt: model.updatedAt,
    ...(model.providerConnectionId
      ? { providerConnectionId: model.providerConnectionId }
      : {}),
    ...(model.runtimeProfileId
      ? { runtimeProfileId: model.runtimeProfileId }
      : {}),
    modelId: model.modelId,
    capabilities: [...model.capabilities],
    reasoningEfforts: [...model.reasoningEfforts],
    ...(model.contextWindow === undefined
      ? {}
      : { contextWindow: model.contextWindow }),
    contextWindowSource: model.contextWindowSource,
    availability: model.availability,
    usageSource: model.usageSource,
  };
}

export function toPublicRuntimeProfile(
  profile: RuntimeProfile,
): RuntimeProfile {
  return {
    schemaVersion: 2,
    id: profile.id,
    revision: profile.revision,
    displayName: profile.displayName,
    enabled: profile.enabled,
    ...(profile.userDisabled === undefined
      ? {}
      : { userDisabled: profile.userDisabled }),
    managedBy: profile.managedBy,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    kind: profile.kind,
    ...(profile.version ? { version: profile.version } : {}),
    availability: profile.availability,
    supportedRoles: [...profile.supportedRoles],
    capabilities: [...profile.capabilities],
    workspaceMode: profile.workspaceMode,
    inputProtocol: profile.inputProtocol,
    outputProtocol: profile.outputProtocol,
    maxSensitivity: profile.maxSensitivity,
  };
}

export function toPublicAgentDefinition(
  agent: AgentDefinition,
): AgentDefinition {
  const common = {
    id: agent.id,
    revision: agent.revision,
    displayName: agent.displayName,
    enabled: agent.enabled,
    ...(agent.userDisabled === undefined
      ? {}
      : { userDisabled: agent.userDisabled }),
    managedBy: agent.managedBy,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    familyId: agent.familyId,
    isCurrent: agent.isCurrent,
    instructionsRef: "redacted",
    instructionsHash: "redacted",
    runtimeSelector: {
      allowedRuntimeIds: [...agent.runtimeSelector.allowedRuntimeIds],
      allowedKinds: [...agent.runtimeSelector.allowedKinds],
    },
    defaultReasoning: agent.defaultReasoning,
    toolAllowlist: [...agent.toolAllowlist],
    permissionPolicyId: agent.permissionPolicyId,
    workspaceAccess: agent.workspaceAccess,
    concurrency: agent.concurrency,
    timeoutMs: agent.timeoutMs,
    retryLimit: agent.retryLimit,
    ...(agent.budgetUsd === undefined ? {} : { budgetUsd: agent.budgetUsd }),
  };

  if (agent.schemaVersion === 1) {
    return {
      ...common,
      schemaVersion: 1,
      roles: [...agent.roles],
      modelSelector: {
        ...(agent.modelSelector.mode
          ? { mode: agent.modelSelector.mode }
          : {}),
        allowedModelIds: [...agent.modelSelector.allowedModelIds],
        requiredCapabilities: [
          ...agent.modelSelector.requiredCapabilities,
        ],
        fallbackPolicy: agent.modelSelector.fallbackPolicy,
      },
    };
  }

  return {
    ...common,
    schemaVersion: 2,
    roles: [...agent.roles],
    modelSelector: {
      mode: agent.modelSelector.mode,
      allowedModelIds: [...agent.modelSelector.allowedModelIds],
      requiredCapabilities: [...agent.modelSelector.requiredCapabilities],
      fallbackPolicy: agent.modelSelector.fallbackPolicy,
    },
  };
}

function safeOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}
