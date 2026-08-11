import { createHash, randomUUID } from "node:crypto";

import type {
  AgentDefinition,
  ModelProfile,
  ProviderConnection,
  ProviderConnectionRecord,
  RegistryAuditEvent,
  RegistryCollections,
  RuntimeProfile,
  RuntimeProfileRecord,
} from "@/core/registry";
import { providerAdapterManifest } from "@/core/provider-manifests";
import { readProviderEnvironment } from "../providers/env";
import { reasoningEffortsForModel } from "../providers/reasoning";

export interface RegistrySeed {
  providerConnections: ProviderConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
}

export function createRegistrySeed(
  env: Readonly<Record<string, string | undefined>> = process.env,
  now = new Date().toISOString(),
): RegistrySeed {
  const config = readProviderEnvironment(env);
  const providers: ProviderConnection[] = [
    providerConnection({
      id: "provider:env:local",
      displayName: "Local LLM",
      kind: "openai-compatible",
      enabled: config.local.enabled,
      baseUrl: validUrl(config.local.baseUrl),
      secretEnvironmentKey: config.local.apiKey ? "LOCAL_LLM_API_KEY" : undefined,
      discovery: config.local.modelsPath ? "endpoint" : "configured",
      networkPolicy: "fixed-origin",
      maxSensitivity: "confidential",
      now,
    }),
    providerConnection({
      id: "provider:system:demo",
      displayName: "Demo Provider",
      kind: "openai-compatible",
      managedBy: "system",
      enabled: config.demo.enabled,
      discovery: "configured",
      networkPolicy: "local-only",
      maxSensitivity: "confidential",
      now,
    }),
    providerConnection({
      id: "provider:env:openai",
      displayName: "OpenAI API",
      kind: "openai-api",
      enabled: Boolean(config.openai.apiKey),
      baseUrl: validUrl(config.openai.baseUrl),
      secretEnvironmentKey: config.openai.apiKey ? "OPENAI_API_KEY" : undefined,
      discovery: "configured",
      networkPolicy: "fixed-origin",
      maxSensitivity: config.openai.maxSensitivity,
      now,
    }),
    providerConnection({
      id: "provider:env:gemini",
      displayName: "Gemini API",
      kind: "gemini-api",
      enabled: Boolean(config.gemini.apiKey),
      baseUrl: validUrl(config.gemini.baseUrl),
      secretEnvironmentKey: config.gemini.apiKey ? "GEMINI_API_KEY" : undefined,
      discovery: "configured",
      networkPolicy: "fixed-origin",
      maxSensitivity: config.gemini.maxSensitivity,
      now,
    }),
  ];

  const runtimes: RuntimeProfile[] = [
    runtimeProfile({
      id: "runtime:system:direct-llm",
      displayName: "Direct LLM Gateway",
      managedBy: "system",
      enabled: true,
      kind: "direct-llm",
      supportedRoles: ["main", "planner", "researcher", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json", "tools", "vision", "streaming"],
      workspaceMode: "none",
      inputProtocol: "jsonl",
      outputProtocol: "json",
      availability: "ready",
      maxSensitivity: "confidential",
      now,
    }),
    runtimeProfile({
      id: "runtime:env:local-llm",
      displayName: "Local LLM Runtime",
      managedBy: "environment",
      enabled: config.local.enabled,
      kind: "local-llm",
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json"],
      workspaceMode: "none",
      inputProtocol: "jsonl",
      outputProtocol: "json",
      availability: "unknown",
      maxSensitivity: "confidential",
      now,
    }),
    runtimeProfile({
      id: "runtime:env:codex",
      displayName: "Codex CLI",
      managedBy: "environment",
      enabled: config.codex.enabled,
      kind: "codex-cli",
      commandRef: "server-command:codex",
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json", "tools", "workspace-read", "shell", "git"],
      workspaceMode: "scoped-folder",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
      availability: "unknown",
      maxSensitivity: config.codex.maxSensitivity,
      now,
    }),
    runtimeProfile({
      id: "runtime:env:antigravity",
      displayName: "Antigravity CLI",
      managedBy: "environment",
      enabled: config.antigravity.enabled,
      kind: "antigravity-cli",
      commandRef: "server-command:antigravity",
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "workspace-read", "shell"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
      availability: "unknown",
      maxSensitivity: "public",
      now,
    }),
    runtimeProfile({
      id: "runtime:env:gemini-cli",
      displayName: "Gemini CLI",
      managedBy: "environment",
      enabled: environmentFlag(env.GEMINI_CLI_ENABLED),
      kind: "gemini-cli",
      commandRef: "server-command:gemini-cli",
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json", "tools", "workspace-read", "shell"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
      availability: "unknown",
      maxSensitivity: "public",
      now,
    }),
    runtimeProfile({
      id: "runtime:env:claude-code",
      displayName: "Claude Code",
      managedBy: "environment",
      enabled: environmentFlag(env.CLAUDE_CODE_ENABLED),
      kind: "claude-code-cli",
      commandRef: "server-command:claude-code",
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json", "tools", "workspace-read", "shell", "git"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
      availability: "unknown",
      maxSensitivity: "public",
      now,
    }),
  ];

  const models: ModelProfile[] = [];
  addProviderModel(models, {
    providerConnectionId: "provider:env:local",
    modelId: config.local.model,
    enabled: config.local.enabled && Boolean(config.local.model),
    now,
  });
  addProviderModel(models, {
    providerConnectionId: "provider:system:demo",
    modelId: "ari-demo-v1",
    enabled: config.demo.enabled,
    managedBy: "system",
    now,
  });
  addProviderModel(models, {
    providerConnectionId: "provider:env:openai",
    modelId: config.openai.model,
    enabled: Boolean(config.openai.apiKey && config.openai.model),
    now,
  });
  addProviderModel(models, {
    providerConnectionId: "provider:env:gemini",
    modelId: config.gemini.model,
    enabled: Boolean(config.gemini.apiKey && config.gemini.model),
    now,
  });

  const codexModels = [...new Set([...(config.codex.models ?? []), config.codex.model].filter(isText))];
  for (const modelId of codexModels) {
    addRuntimeModel(models, {
      runtimeProfileId: "runtime:env:codex",
      modelId,
      enabled: config.codex.enabled,
      capabilities: ["chat", "json", "tools"],
      reasoningEfforts: [...reasoningEffortsForModel("codex", modelId)],
      now,
    });
  }
  if (config.antigravity.model) {
    addRuntimeModel(models, {
      runtimeProfileId: "runtime:env:antigravity",
      modelId: config.antigravity.model,
      enabled: config.antigravity.enabled,
      capabilities: ["chat", "tools"],
      reasoningEfforts: [],
      now,
    });
  }
  for (const modelId of environmentList(env.GEMINI_CLI_MODELS)) {
    addRuntimeModel(models, {
      runtimeProfileId: "runtime:env:gemini-cli",
      modelId,
      enabled: environmentFlag(env.GEMINI_CLI_ENABLED),
      capabilities: ["chat", "tools"],
      reasoningEfforts: [],
      now,
    });
  }
  for (const modelId of environmentList(env.CLAUDE_CODE_MODELS)) {
    addRuntimeModel(models, {
      runtimeProfileId: "runtime:env:claude-code",
      modelId,
      enabled: environmentFlag(env.CLAUDE_CODE_ENABLED),
      capabilities: ["chat", "tools"],
      reasoningEfforts: [],
      now,
    });
  }

  return {
    providerConnections: providers,
    modelProfiles: models,
    runtimeProfiles: runtimes,
    agentDefinitions: builtInAgentDefinitions(now),
  };
}

export function reconcileRegistryCollections(
  collections: RegistryCollections,
  seed: RegistrySeed,
  now = new Date().toISOString(),
): boolean {
  let changed = migrateSensitivityPolicies(collections, seed, now);
  changed = reconcileUserRuntimeManifests(collections, now) || changed;
  changed = reconcileCollection(collections.providerConnections, seed.providerConnections, now) || changed;
  changed = reconcileCollection(collections.runtimeProfiles, seed.runtimeProfiles, now) || changed;
  changed = reconcileCollection(collections.agentDefinitions, seed.agentDefinitions, now) || changed;
  changed = reconcileCollection(collections.modelProfiles, seed.modelProfiles, now) || changed;

  const seededEnvironmentModelIds = new Set(
    seed.modelProfiles.filter((item) => item.managedBy === "environment").map((item) => item.id),
  );
  for (const model of collections.modelProfiles) {
    if (
      model.managedBy === "environment" &&
      !seededEnvironmentModelIds.has(model.id) &&
      (model.enabled || model.availability !== "unavailable")
    ) {
      model.enabled = false;
      model.availability = "unavailable";
      model.revision += 1;
      model.updatedAt = now;
      changed = true;
    }
  }
  return changed;
}

function reconcileUserRuntimeManifests(
  collections: RegistryCollections,
  now: string,
): boolean {
  let changed = false;
  for (const runtime of collections.runtimeProfiles) {
    if (runtime.managedBy !== "user") continue;
    const manifest = providerAdapterManifest(runtime.kind);
    const preset = manifest?.runtimePreset;
    if (!manifest?.commandRef || !preset) continue;
    const next = {
      commandRef: manifest.commandRef,
      supportedRoles: [...new Set(preset.supportedRoles)],
      capabilities: [...new Set(preset.capabilities)],
      workspaceMode: preset.workspaceMode,
      inputProtocol: preset.inputProtocol,
      outputProtocol: preset.outputProtocol,
    };
    const current = {
      commandRef: runtime.commandRef,
      supportedRoles: runtime.supportedRoles,
      capabilities: runtime.capabilities,
      workspaceMode: runtime.workspaceMode,
      inputProtocol: runtime.inputProtocol,
      outputProtocol: runtime.outputProtocol,
    };
    if (JSON.stringify(current) === JSON.stringify(next)) continue;
    const previousRevision = runtime.revision;
    Object.assign(runtime, next, {
      revision: previousRevision + 1,
      updatedAt: now,
    });
    collections.registryEvents.push({
      schemaVersion: 1,
      id: `registry-event:${randomUUID()}`,
      entityType: "runtime",
      entityId: runtime.id,
      action: "versioned",
      fromRevision: previousRevision,
      toRevision: previousRevision + 1,
      changedFields: [
        "commandRef",
        "supportedRoles",
        "capabilities",
        "workspaceMode",
        "inputProtocol",
        "outputProtocol",
      ],
      createdAt: now,
    });
    changed = true;
  }
  return changed;
}

function migrateSensitivityPolicies(
  collections: RegistryCollections,
  seed: RegistrySeed,
  now: string,
): boolean {
  let changed = false;
  for (const provider of collections.providerConnections as ProviderConnectionRecord[]) {
    if (provider.schemaVersion !== 1) continue;
    const previousRevision = provider.revision;
    const seeded = seed.providerConnections.find((item) => item.id === provider.id);
    const maxSensitivity = provider.managedBy === "user"
      ? "internal"
      : seeded?.maxSensitivity ?? "public";
    Object.assign(provider, {
      schemaVersion: 2 as const,
      maxSensitivity,
      revision: previousRevision + 1,
      updatedAt: now,
    });
    appendMigrationAudit(
      collections,
      "provider",
      provider.id,
      previousRevision,
      previousRevision + 1,
      now,
    );
    changed = true;
  }
  for (const runtime of collections.runtimeProfiles as RuntimeProfileRecord[]) {
    if (runtime.schemaVersion !== 1) continue;
    const previousRevision = runtime.revision;
    const seeded = seed.runtimeProfiles.find((item) => item.id === runtime.id);
    const maxSensitivity = runtime.managedBy === "user"
      ? "internal"
      : seeded?.maxSensitivity ?? "public";
    Object.assign(runtime, {
      schemaVersion: 2 as const,
      maxSensitivity,
      revision: previousRevision + 1,
      updatedAt: now,
    });
    appendMigrationAudit(
      collections,
      "runtime",
      runtime.id,
      previousRevision,
      previousRevision + 1,
      now,
    );
    changed = true;
  }
  return changed;
}

function appendMigrationAudit(
  collections: RegistryCollections,
  entityType: Extract<RegistryAuditEvent["entityType"], "provider" | "runtime">,
  entityId: string,
  fromRevision: number,
  toRevision: number,
  createdAt: string,
): void {
  collections.registryEvents.push({
    schemaVersion: 1,
    id: `registry-event:${randomUUID()}`,
    entityType,
    entityId,
    action: "versioned",
    fromRevision,
    toRevision,
    changedFields: ["schemaVersion", "maxSensitivity"],
    createdAt,
  });
}

type RegistryRecord = {
  id: string;
  revision: number;
  enabled: boolean;
  userDisabled?: boolean;
  createdAt: string;
  updatedAt: string;
};

function reconcileCollection<T extends RegistryRecord>(target: T[], seeded: T[], now: string): boolean {
  let changed = false;
  for (const candidate of seeded) {
    const existing = target.find((item) => item.id === candidate.id);
    if (!existing) {
      target.push(candidate);
      changed = true;
      continue;
    }
    const effectiveCandidate = existing.userDisabled
      ? { ...candidate, enabled: false, userDisabled: true }
      : candidate;
    if (comparableRegistryValue(existing) === comparableRegistryValue(effectiveCandidate)) continue;
    const createdAt = existing.createdAt;
    const revision = existing.revision + 1;
    Object.assign(existing, effectiveCandidate, { createdAt, revision, updatedAt: now });
    changed = true;
  }
  return changed;
}

function comparableRegistryValue(value: RegistryRecord): string {
  const { createdAt: _createdAt, updatedAt: _updatedAt, revision: _revision, ...rest } = value;
  return JSON.stringify(canonicalRegistryValue(rest));
}

function canonicalRegistryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRegistryValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalRegistryValue(item)]),
  );
}

function providerConnection(input: {
  id: string;
  displayName: string;
  kind: ProviderConnection["kind"];
  enabled: boolean;
  baseUrl?: string;
  secretEnvironmentKey?: string;
  managedBy?: ProviderConnection["managedBy"];
  discovery: ProviderConnection["discovery"];
  networkPolicy: ProviderConnection["networkPolicy"];
  maxSensitivity: ProviderConnection["maxSensitivity"];
  now: string;
}): ProviderConnection {
  return {
    schemaVersion: 2,
    id: input.id,
    revision: 1,
    displayName: input.displayName,
    enabled: input.enabled,
    managedBy: input.managedBy ?? "environment",
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.secretEnvironmentKey
      ? { secretRef: { kind: "environment" as const, reference: input.secretEnvironmentKey } }
      : {}),
    secretConfigured: Boolean(input.secretEnvironmentKey),
    kind: input.kind,
    networkPolicy: input.networkPolicy,
    maxSensitivity: input.maxSensitivity,
    discovery: input.discovery,
    health: "unknown",
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function runtimeProfile(input: {
  id: string;
  displayName: string;
  managedBy: RuntimeProfile["managedBy"];
  enabled: boolean;
  kind: RuntimeProfile["kind"];
  commandRef?: string;
  availability: RuntimeProfile["availability"];
  supportedRoles: RuntimeProfile["supportedRoles"];
  capabilities: RuntimeProfile["capabilities"];
  workspaceMode: RuntimeProfile["workspaceMode"];
  inputProtocol: RuntimeProfile["inputProtocol"];
  outputProtocol: RuntimeProfile["outputProtocol"];
  maxSensitivity: RuntimeProfile["maxSensitivity"];
  now: string;
}): RuntimeProfile {
  const { now, ...profile } = input;
  return {
    schemaVersion: 2,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    ...profile,
  };
}

function addProviderModel(
  target: ModelProfile[],
  input: {
    providerConnectionId: string;
    modelId: string;
    enabled: boolean;
    managedBy?: ModelProfile["managedBy"];
    now: string;
  },
): void {
  if (!input.modelId.trim()) return;
  target.push(
    modelProfile({
      ownerId: input.providerConnectionId,
      ownerKind: "provider",
      modelId: input.modelId,
      enabled: input.enabled,
      capabilities: ["chat", "json"],
      reasoningEfforts: [],
      managedBy: input.managedBy,
      now: input.now,
    }),
  );
}

function addRuntimeModel(
  target: ModelProfile[],
  input: {
    runtimeProfileId: string;
    modelId: string;
    enabled: boolean;
    capabilities: ModelProfile["capabilities"];
    reasoningEfforts: ModelProfile["reasoningEfforts"];
    now: string;
  },
): void {
  target.push(
    modelProfile({
      ownerId: input.runtimeProfileId,
      ownerKind: "runtime",
      modelId: input.modelId,
      enabled: input.enabled,
      capabilities: input.capabilities,
      reasoningEfforts: input.reasoningEfforts,
      now: input.now,
    }),
  );
}

function modelProfile(input: {
  ownerId: string;
  ownerKind: "provider" | "runtime";
  modelId: string;
  enabled: boolean;
  capabilities: ModelProfile["capabilities"];
  reasoningEfforts: ModelProfile["reasoningEfforts"];
  managedBy?: ModelProfile["managedBy"];
  now: string;
}): ModelProfile {
  return {
    schemaVersion: 1,
    id: registryModelProfileId(input.ownerKind, input.ownerId, input.modelId),
    revision: 1,
    displayName: input.modelId,
    enabled: input.enabled,
    managedBy: input.managedBy ?? "environment",
    ...(input.ownerKind === "provider"
      ? { providerConnectionId: input.ownerId }
      : { runtimeProfileId: input.ownerId }),
    modelId: input.modelId,
    capabilities: input.capabilities,
    reasoningEfforts: input.reasoningEfforts,
    contextWindowSource: "unknown",
    availability: "configured",
    usageSource: "unavailable",
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function builtInAgentDefinitions(now: string): AgentDefinition[] {
  return [
    agentDefinition("agent:system:main:v1", "agent:system:main", "Ari Main", ["main", "planner", "synthesizer"], now),
    agentDefinition("agent:system:planner:v1", "agent:system:planner", "Planning Agent", ["planner"], now),
    agentDefinition("agent:system:research:v1", "agent:system:research", "Research Agent", ["researcher", "analyst"], now),
    agentDefinition("agent:system:coder:v1", "agent:system:coder", "Coding Agent", ["coder"], now),
    agentDefinition("agent:system:tester:v1", "agent:system:tester", "Test Agent", ["tester"], now),
    agentDefinition("agent:system:architect:v1", "agent:system:architect", "Architecture Agent", ["architect"], now),
    agentDefinition("agent:system:usage-monitor:v1", "agent:system:usage-monitor", "Usage Monitoring Agent", ["usage-monitor"], now),
    agentDefinition("agent:system:deployer:v1", "agent:system:deployer", "Deployment Readiness Agent", ["deployer"], now),
    agentDefinition("agent:system:verifier:v1", "agent:system:verifier", "Verification Agent", ["verifier"], now),
  ];
}

function agentDefinition(
  id: string,
  familyId: string,
  displayName: string,
  roles: AgentDefinition["roles"],
  now: string,
): AgentDefinition {
  return {
    schemaVersion: 2,
    id,
    revision: 1,
    displayName,
    enabled: true,
    managedBy: "system",
    familyId,
    isCurrent: true,
    roles,
    instructionsRef: `${id}:instructions:v1`,
    instructionsHash: shortHash(`${id}:instructions:v1`),
    runtimeSelector: {
      allowedRuntimeIds: [],
      allowedKinds: ["direct-llm", "local-llm", "codex-cli", "antigravity-cli"],
    },
    modelSelector: {
      mode: "auto",
      allowedModelIds: [],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "policy-routed",
    },
    defaultReasoning: "auto",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: "read",
    concurrency: 1,
    timeoutMs: 600_000,
    retryLimit: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function validUrl(value: string): string | undefined {
  if (!value.trim()) return undefined;
  try {
    return new URL(value).toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

export function registryModelProfileId(
  ownerKind: "provider" | "runtime",
  ownerId: string,
  modelId: string,
): string {
  return `model:${shortHash(`${ownerKind}:${ownerId}:${modelId}`)}`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function isText(value: string | undefined): value is string {
  return Boolean(value?.trim());
}

function environmentFlag(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function environmentList(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((item) => item.trim()).filter(Boolean))];
}
