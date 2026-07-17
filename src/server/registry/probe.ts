import type { CliConnectionKind } from "@/core/provider-manifests";
import type { ModelProfile, RegistryCollections, RuntimeProfile } from "@/core/registry";
import type { ProviderStatus } from "@/core/types";
import { spawnServerOwnedCli } from "../cli/server-owned-cli";
import { childProcessEnvironment, redactText } from "../security";
import type { AriJsonStore } from "../store";
import { readProviderEnvironment } from "../providers/env";
import { registryModelProfileId } from "./environment";

export type RuntimeProbeStatus = "ready" | "degraded" | "unavailable" | "disabled";

export interface RuntimeProbeResult {
  id: string;
  displayName: string;
  kind: RuntimeProfile["kind"];
  status: RuntimeProbeStatus;
  available: boolean;
  version?: string;
  detail: string;
  checkedAt: string;
  latencyMs: number;
}

export interface VersionProbeResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type VersionProbeRunner = (input: {
  kind: CliConnectionKind;
  executable: string;
  args: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}) => Promise<VersionProbeResult>;

export async function diagnoseRuntimeProfiles(options: {
  store: AriJsonStore;
  providerStatuses: readonly ProviderStatus[];
  environment?: Readonly<Record<string, string | undefined>>;
  runner?: VersionProbeRunner;
}): Promise<RuntimeProbeResult[]> {
  const environment = options.environment ?? process.env;
  const registry = await options.store.registrySnapshot();
  const runner = options.runner ?? runVersionProbe;
  const results = await Promise.all(
    registry.runtimeProfiles.map((runtime) =>
      probeRuntime(runtime, { environment, runner, providerStatuses: options.providerStatuses }),
    ),
  );

  await options.store.mutateRegistry((current) => {
    syncProviderHealth(current, options.providerStatuses);
    syncDiscoveredModels(current, options.providerStatuses, results);
    for (const result of results) {
      const runtime = current.runtimeProfiles.find((item) => item.id === result.id);
      if (!runtime) continue;
      runtime.availability = result.available
        ? "ready"
        : result.status === "disabled"
          ? "unavailable"
          : result.status;
      runtime.version = result.version;
      runtime.updatedAt = result.checkedAt;
    }
  });
  return results.sort((left, right) => left.displayName.localeCompare(right.displayName));
}

async function probeRuntime(
  runtime: RuntimeProfile,
  options: {
    environment: Readonly<Record<string, string | undefined>>;
    runner: VersionProbeRunner;
    providerStatuses: readonly ProviderStatus[];
  },
): Promise<RuntimeProbeResult> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const finish = (
    status: RuntimeProbeStatus,
    detail: string,
    version?: string,
  ): RuntimeProbeResult => ({
    id: runtime.id,
    displayName: runtime.displayName,
    kind: runtime.kind,
    status,
    available: status === "ready",
    ...(version ? { version } : {}),
    detail: safeDetail(detail),
    checkedAt,
    latencyMs: Math.max(0, Date.now() - startedAt),
  });

  if (!runtime.enabled) return finish("disabled", "Disabled in Ari Registry settings.");
  if (runtime.kind === "direct-llm") return finish("ready", "In-process model gateway is available.");
  if (runtime.kind === "local-llm") {
    const local = options.providerStatuses.find((provider) => provider.id === "local");
    return local?.status === "ready"
      ? finish("ready", "Local LLM provider diagnostics succeeded.")
      : finish("degraded", local?.detail ?? "Run Local LLM provider diagnostics.");
  }

  const executable = executableForRuntime(runtime, options.environment);
  const kind = serverCliKindForRuntime(runtime);
  if (!executable || !kind) {
    return finish("unavailable", "No server-side executable is configured for this Runtime.");
  }
  try {
    const result = await options.runner({
      kind,
      executable,
      args: ["--version"],
      timeoutMs: 10_000,
      env: childProcessEnvironment(options.environment),
    });
    const output = firstOutputLine(result.stdout || result.stderr);
    return result.code === 0
      ? finish("ready", "Server-side CLI version probe succeeded.", output)
      : finish("unavailable", `CLI version probe exited with code ${result.code}.`);
  } catch (error) {
    return finish(
      "unavailable",
      error instanceof Error ? error.message : "CLI version probe failed.",
    );
  }
}

function executableForRuntime(
  runtime: RuntimeProfile,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const config = readProviderEnvironment(env);
  if (runtime.commandRef === "server-command:codex") return config.codex.executable;
  if (runtime.commandRef === "server-command:antigravity") return config.antigravity.executable;
  if (runtime.commandRef === "server-command:gemini-cli") {
    return env.GEMINI_CLI_EXECUTABLE?.trim() || "gemini";
  }
  if (runtime.commandRef === "server-command:claude-code") {
    return env.CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
  }
  return undefined;
}

function serverCliKindForRuntime(runtime: RuntimeProfile): CliConnectionKind | undefined {
  if (runtime.commandRef === "server-command:codex") return "codex-cli";
  if (runtime.commandRef === "server-command:antigravity") return "antigravity-cli";
  if (runtime.commandRef === "server-command:gemini-cli") return "gemini-cli";
  if (runtime.commandRef === "server-command:claude-code") return "claude-code-cli";
  return undefined;
}

function syncProviderHealth(
  registry: RegistryCollections,
  statuses: readonly ProviderStatus[],
): void {
  const providerIdMap: Record<string, string> = {
    local: "provider:env:local",
    openai: "provider:env:openai",
    gemini: "provider:env:gemini",
    demo: "provider:system:demo",
  };
  for (const status of statuses) {
    const provider = registry.providerConnections.find((item) => item.id === providerIdMap[status.id]);
    if (!provider) continue;
    provider.health = status.status === "disabled" ? "unavailable" : status.status;
    provider.updatedAt = status.checkedAt ?? new Date().toISOString();
  }
}

function syncDiscoveredModels(
  registry: RegistryCollections,
  statuses: readonly ProviderStatus[],
  runtimeResults: readonly RuntimeProbeResult[],
): void {
  const now = new Date().toISOString();
  for (const status of statuses) {
    const owner = modelOwner(status.id);
    if (!owner) continue;
    const models = [...new Set([...(status.models ?? []), status.model].filter(isText))];
    for (const modelId of models) {
      const id = registryModelProfileId(owner.kind, owner.id, modelId);
      const existing = registry.modelProfiles.find(
        (item) =>
          item.modelId === modelId &&
          (owner.kind === "provider"
            ? item.providerConnectionId === owner.id
            : item.runtimeProfileId === owner.id),
      );
      const enabled = status.status === "ready" && status.available;
      if (existing) {
        existing.enabled = existing.userDisabled ? false : enabled;
        existing.availability = enabled ? "verified" : "configured";
        existing.reasoningEfforts = status.reasoningEfforts?.[modelId] ?? existing.reasoningEfforts;
        existing.updatedAt = status.checkedAt ?? now;
        continue;
      }
      const model: ModelProfile = {
        schemaVersion: 1,
        id,
        revision: 1,
        displayName: modelId,
        enabled,
        managedBy: "environment",
        ...(owner.kind === "provider"
          ? { providerConnectionId: owner.id }
          : { runtimeProfileId: owner.id }),
        modelId,
        capabilities: ["chat"],
        reasoningEfforts: status.reasoningEfforts?.[modelId] ?? [],
        contextWindowSource: "unknown",
        availability: enabled ? "verified" : "configured",
        usageSource: "unavailable",
        createdAt: now,
        updatedAt: now,
      };
      registry.modelProfiles.push(model);
    }
  }
  for (const result of runtimeResults) {
    if (result.status !== "ready") continue;
    const runtime = registry.runtimeProfiles.find((item) => item.id === result.id);
    if (runtime) runtime.version = result.version;
  }
}

function modelOwner(providerId: string): { kind: "provider" | "runtime"; id: string } | undefined {
  if (providerId === "codex") return { kind: "runtime", id: "runtime:env:codex" };
  if (providerId === "antigravity") return { kind: "runtime", id: "runtime:env:antigravity" };
  if (providerId === "demo") return { kind: "provider", id: "provider:system:demo" };
  if (providerId === "local" || providerId === "openai" || providerId === "gemini") {
    return { kind: "provider", id: `provider:env:${providerId}` };
  }
  return undefined;
}

async function runVersionProbe(input: {
  kind: CliConnectionKind;
  executable: string;
  args: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<VersionProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawnServerOwnedCli(input.kind, input.executable, input.args, {
      env: input.env,
      environment: input.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI version probe timed out."));
    }, input.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function firstOutputLine(value: string): string | undefined {
  const line = value.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  return line ? safeDetail(line).slice(0, 160) : undefined;
}

function safeDetail(value: string): string {
  return redactText(value)
    .replace(/\b(?:ARI|LOCAL_LLM|OPENAI|GEMINI|CODEX|ANTIGRAVITY|CLAUDE)_[A-Z0-9_]+\b/g, "server setting")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function isText(value: string | undefined): value is string {
  return Boolean(value?.trim());
}
