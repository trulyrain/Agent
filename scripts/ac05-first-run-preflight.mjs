import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROLE_ORDER = ["main", "researcher", "coder", "verifier"];
const RESEARCH_PROVIDER_KINDS = new Set([
  "openai-compatible",
  "openai-api",
  "gemini-api",
]);

export function evaluateAc05FirstRun(store, options = {}) {
  const forgeKind = options.forgeKind ?? "gitlab";
  const registry = store?.registry ?? store;
  const checks = [];
  const selected = { agents: {}, forge: undefined };

  if (!registry || registry.version !== 4) {
    return report(forgeKind, [
      block(
        "registry_v4",
        "Ari Registry schema v4가 아니므로 first Run을 시작할 수 없습니다.",
      ),
    ], selected);
  }
  checks.push(pass("registry_v4", "Ari Registry schema v4를 확인했습니다."));

  const providers = list(registry.providerConnections);
  const models = list(registry.modelProfiles);
  const runtimes = list(registry.runtimeProfiles);
  const agents = list(registry.agentDefinitions);
  const forgeConnections = list(registry.forgeConnections);
  const workspaceBindings = list(registry.workspaceBindings);
  const modelById = new Map(models.map((item) => [item.id, item]));
  const runtimeById = new Map(runtimes.map((item) => [item.id, item]));
  const providerById = new Map(providers.map((item) => [item.id, item]));

  for (const role of ROLE_ORDER) {
    const agent = selectAgent(agents, role);
    if (!agent) {
      checks.push(
        block(
          `agent_${role}`,
          `${role} 역할의 current/enabled Agent가 없습니다.`,
        ),
      );
      continue;
    }

    const binding = resolveManualBinding(
      agent,
      modelById,
      runtimeById,
      providerById,
    );
    selected.agents[role] = publicAgentBinding(agent, binding);
    if (!binding.ok) {
      checks.push(block(`agent_${role}`, binding.message));
      continue;
    }

    if (role === "researcher") {
      if (
        !binding.provider ||
        !RESEARCH_PROVIDER_KINDS.has(binding.provider.kind) ||
        !isReady(binding.provider)
      ) {
        checks.push(
          block(
            "research_provider_binding",
            "Research Agent는 ready 외부 API/local-compatible Provider 모델에 수동 고정되어야 합니다.",
          ),
        );
      } else {
        checks.push(
          pass(
            "research_provider_binding",
            "Research Agent의 실제 Provider/model 고정을 확인했습니다.",
          ),
        );
      }
    } else if (role === "coder") {
      if (
        binding.runtime?.kind !== "codex-cli" ||
        !isReady(binding.runtime) ||
        !agentAllowsRuntime(agent, binding.runtime) ||
        agent.workspaceAccess !== "git-worktree"
      ) {
        checks.push(
          block(
            "coder_codex_binding",
            "Coder Agent는 ready Codex CLI runtime/model과 격리 git-worktree 권한에 수동 고정되어야 합니다.",
          ),
        );
      } else {
        checks.push(
          pass(
            "coder_codex_binding",
            "Coder Agent의 실제 Codex runtime/model 고정을 확인했습니다.",
          ),
        );
      }
    } else if (
      binding.runtime &&
      (!isReady(binding.runtime) ||
        !agentAllowsRuntime(agent, binding.runtime))
    ) {
      checks.push(
        block(
          `agent_${role}_runtime`,
          `${role} Agent의 runtime이 ready 상태가 아니거나 Agent 정책에 포함되지 않습니다.`,
        ),
      );
    } else {
      checks.push(
        pass(
          `agent_${role}`,
          `${role} Agent의 exact model/runtime 고정을 확인했습니다.`,
        ),
      );
    }

    if (binding.model?.usageSource === "unavailable") {
      checks.push(
        warning(
          `usage_${role}`,
          `${role} model은 token/cost telemetry를 제공하지 않아 usage가 unavailable로 기록됩니다.`,
        ),
      );
    } else {
      checks.push(
        pass(
          `usage_${role}`,
          `${role} model의 usage source를 확인했습니다.`,
        ),
      );
    }
  }

  const workspaceProject = selectWorkspaceProject(
    workspaceBindings,
    options.projectId,
  );
  if (!workspaceProject) {
    checks.push(
      block(
        "coder_workspace_bindings",
        "같은 프로젝트에 ready 서버 관리 workspace와 ready 소스 저장소 연결 폴더가 모두 필요합니다.",
      ),
    );
  } else {
    selected.workspace = workspaceProject;
    checks.push(
      pass(
        "coder_workspace_bindings",
        "Coder 전용 managed worktree와 source repository binding을 확인했습니다.",
      ),
    );
  }

  const forge = forgeConnections
    .filter(
      (item) =>
        item.kind === forgeKind &&
        isReady(item) &&
        item.secretConfigured === true,
    )
    .sort(compareRegistryRecord)[0];
  if (!forge) {
    checks.push(
      block(
        "forge_connection",
        `${forgeKind} ready ForgeConnection과 저장된 credential이 필요합니다.`,
      ),
    );
  } else {
    selected.forge = {
      id: forge.id,
      revision: forge.revision,
      kind: forge.kind,
    };
    checks.push(
      pass(
        "forge_connection",
        `${forgeKind} ForgeConnection의 ready revision을 확인했습니다.`,
      ),
    );
  }

  return report(forgeKind, checks, selected);
}

function resolveManualBinding(
  agent,
  modelById,
  runtimeById,
  providerById,
) {
  const selector = agent.modelSelector;
  if (
    selector?.mode !== "manual" ||
    !Array.isArray(selector.allowedModelIds) ||
    selector.allowedModelIds.length !== 1
  ) {
    return {
      ok: false,
      message:
        "first Run Agent는 재현 가능한 exact model 하나에 manual 고정되어야 합니다.",
    };
  }
  const model = modelById.get(selector.allowedModelIds[0]);
  if (!model || !isReady(model)) {
    return {
      ok: false,
      message: "Agent가 선택한 model이 verified/enabled 상태가 아닙니다.",
    };
  }
  const runtime = model.runtimeProfileId
    ? runtimeById.get(model.runtimeProfileId)
    : undefined;
  const provider = model.providerConnectionId
    ? providerById.get(model.providerConnectionId)
    : undefined;
  if (!runtime && !provider) {
    return {
      ok: false,
      message: "Agent model에 Provider 또는 Runtime binding이 없습니다.",
    };
  }
  if (provider && !isReady(provider)) {
    return {
      ok: false,
      message: "Agent model의 Provider가 ready/enabled 상태가 아닙니다.",
    };
  }
  return { ok: true, model, runtime, provider };
}

function publicAgentBinding(agent, binding) {
  return {
    id: agent.id,
    revision: agent.revision,
    role: agent.roles?.find((item) => ROLE_ORDER.includes(item)),
    modelId: binding.model?.modelId,
    modelProfileId: binding.model?.id,
    runtimeProfileId: binding.runtime?.id,
    runtimeKind: binding.runtime?.kind,
    providerConnectionId: binding.provider?.id,
    providerKind: binding.provider?.kind,
    usageSource: binding.model?.usageSource,
  };
}

function selectAgent(agents, role) {
  return agents
    .filter(
      (item) =>
        item.enabled === true &&
        item.isCurrent === true &&
        Array.isArray(item.roles) &&
        item.roles.includes(role),
    )
    .sort((left, right) => {
      const manual =
        Number(right.modelSelector?.mode === "manual") -
        Number(left.modelSelector?.mode === "manual");
      if (manual !== 0) return manual;
      const user =
        Number(right.managedBy === "user") -
        Number(left.managedBy === "user");
      if (user !== 0) return user;
      return compareRegistryRecord(left, right);
    })[0];
}

function agentAllowsRuntime(agent, runtime) {
  const selector = agent.runtimeSelector ?? {};
  return (
    list(selector.allowedRuntimeIds).includes(runtime.id) ||
    list(selector.allowedKinds).includes(runtime.kind)
  );
}

function selectWorkspaceProject(bindings, requestedProjectId) {
  const candidates = [...new Set(
    bindings
      .filter(
        (item) =>
          item?.enabled === true &&
          item?.userDisabled !== true &&
          item?.status === "ready" &&
          (!requestedProjectId || item.projectId === requestedProjectId),
      )
      .map((item) => item.projectId)
      .filter(Boolean),
  )].sort();
  for (const projectId of candidates) {
    const projectBindings = bindings.filter(
      (item) =>
        item.projectId === projectId &&
        item.enabled === true &&
        item.userDisabled !== true &&
        item.status === "ready",
    );
    const managed = projectBindings.find(
      (item) =>
        item.kind === "managed" &&
        item.managedBy === "system" &&
        item.access === "write",
    );
    const source = projectBindings.find(
      (item) =>
        (item.kind === "linked-folder" ||
          item.kind === "git-worktree") &&
        item.access === "read",
    );
    if (managed && source) {
      return {
        projectId,
        managedWorkspaceId: managed.id,
        managedWorkspaceRevision: managed.revision,
        sourceWorkspaceId: source.id,
        sourceWorkspaceRevision: source.revision,
      };
    }
  }
  return undefined;
}

function isReady(item) {
  return (
    item?.enabled === true &&
    item?.userDisabled !== true &&
    (item.health === "ready" ||
      item.availability === "ready" ||
      item.availability === "verified")
  );
}

function compareRegistryRecord(left, right) {
  const revision =
    Number(right?.revision ?? 0) - Number(left?.revision ?? 0);
  return revision || String(left?.id).localeCompare(String(right?.id));
}

function report(forgeKind, checks, selected) {
  return {
    schemaVersion: 1,
    acceptanceTarget: "AC05-06",
    forgeKind,
    ready: checks.every((item) => item.status !== "block"),
    checks,
    selected,
  };
}

function pass(code, summary) {
  return { code, status: "pass", summary };
}
function warning(code, summary) {
  return { code, status: "warn", summary };
}
function block(code, summary) {
  return { code, status: "block", summary };
}
function list(value) {
  return Array.isArray(value) ? value : [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const storePath = path.resolve(
    args.store ?? process.env.ARI_DATA_FILE ?? "data/ari.json",
  );
  let store;
  try {
    store = JSON.parse(await readFile(storePath, "utf8"));
  } catch {
    console.log(
      JSON.stringify(
        report(
          args.forgeKind,
          [
            block(
              "store_unavailable",
              "Ari Store를 읽거나 검증할 수 없습니다.",
            ),
          ],
          { agents: {}, forge: undefined },
        ),
      ),
    );
    process.exitCode = 2;
    return;
  }
  const output = evaluateAc05FirstRun(store, {
    forgeKind: args.forgeKind,
    projectId: args.projectId,
  });
  console.log(JSON.stringify(output, null, args.pretty ? 2 : 0));
  if (!output.ready) process.exitCode = 2;
}

function parseArgs(argv) {
  const result = { forgeKind: "gitlab", pretty: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--store") {
      result.store = argv[++index];
    } else if (value === "--forge-kind") {
      const kind = argv[++index];
      if (!["github", "gitlab"].includes(kind)) {
        throw new Error("--forge-kind must be github or gitlab.");
      }
      result.forgeKind = kind;
    } else if (value === "--pretty") {
      result.pretty = true;
    } else if (value === "--project-id") {
      result.projectId = argv[++index];
      if (!result.projectId) {
        throw new Error("--project-id requires a value.");
      }
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return result;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(() => {
    console.log(
      JSON.stringify(
        report(
          "gitlab",
          [
            block(
              "preflight_internal_error",
              "AC05 first Run preflight가 안전하게 중단되었습니다.",
            ),
          ],
          { agents: {}, forge: undefined },
        ),
      ),
    );
    process.exitCode = 2;
  });
}
