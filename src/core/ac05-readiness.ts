import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
} from "./registry";

export interface Ac05PublicRegistry {
  agentDefinitions: AgentDefinition[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  forgeConnections: Array<{
    id: string;
    kind: "github" | "gitlab";
    enabled: boolean;
    userDisabled?: boolean;
    health: "unknown" | "ready" | "degraded" | "unavailable";
    secretConfigured: boolean;
  }>;
}

export interface Ac05WorkspaceSummary {
  id: string;
  projectId: string;
  kind: "managed" | "linked-folder" | "git-worktree";
  access: "read" | "write";
  status: string;
  enabled: boolean;
  managedBy?: string;
}

export interface Ac05ReadinessCheck {
  code: "coder" | "workspace" | "forge";
  ready: boolean;
  title: string;
  detail: string;
  targetId?: string;
}

export interface Ac05Readiness {
  ready: boolean;
  readyCount: number;
  totalCount: 3;
  checks: Ac05ReadinessCheck[];
  workspaceProjectId?: string;
}

export function evaluateAc05Readiness(
  registry: Ac05PublicRegistry,
  workspaces: readonly Ac05WorkspaceSummary[],
  preferredProjectId?: string,
): Ac05Readiness {
  const agents = registry.agentDefinitions.filter(
    (item) =>
      item.isCurrent &&
      item.enabled &&
      !item.userDisabled,
  );
  const coder = agents.find((item) => item.roles.includes("coder"));
  const coderModel =
    coder?.modelSelector.mode === "manual" &&
    coder.modelSelector.allowedModelIds.length === 1
      ? registry.modelProfiles.find(
          (item) =>
            item.id === coder.modelSelector.allowedModelIds[0] &&
            item.enabled &&
            !item.userDisabled &&
            item.availability !== "unavailable",
        )
      : undefined;
  const coderRuntime = coderModel?.runtimeProfileId
    ? registry.runtimeProfiles.find(
        (item) =>
          item.id === coderModel.runtimeProfileId &&
          item.enabled &&
          !item.userDisabled &&
          item.availability === "ready" &&
          item.kind === "codex-cli",
      )
    : undefined;
  const coderReady = Boolean(
    coder &&
      coder.workspaceAccess === "git-worktree" &&
      coderRuntime &&
      (coder.runtimeSelector.allowedRuntimeIds.includes(coderRuntime.id) ||
        coder.runtimeSelector.allowedKinds.includes(coderRuntime.kind)),
  );

  const workspaceProjectId = selectWorkspaceProject(
    workspaces,
    preferredProjectId,
  );
  const forge = registry.forgeConnections.find(
    (item) =>
      item.kind === "github" &&
      item.enabled &&
      !item.userDisabled &&
      item.health === "ready" &&
      item.secretConfigured,
  ) ?? registry.forgeConnections.find(
    (item) =>
      item.enabled &&
      !item.userDisabled &&
      item.health === "ready" &&
      item.secretConfigured,
  );
  const checks: Ac05ReadinessCheck[] = [
    {
      code: "coder",
      ready: coderReady,
      title: "Coder 실행 정책",
      detail: coderReady
        ? "Codex 모델과 격리 worktree 권한이 고정되었습니다."
        : "Coder를 ready Codex 모델과 격리 worktree 권한에 고정하세요.",
      ...(coder ? { targetId: coder.id } : {}),
    },
    {
      code: "workspace",
      ready: Boolean(workspaceProjectId),
      title: "Project workspace",
      detail: workspaceProjectId
        ? "서버 관리 산출물 공간과 읽기 전용 소스가 함께 준비되었습니다."
        : "같은 Project에 관리 workspace와 읽기 전용 소스를 연결하세요.",
      ...(workspaceProjectId
        ? { targetId: workspaceProjectId }
        : {}),
    },
    {
      code: "forge",
      ready: Boolean(forge),
      title: "Forge 연결",
      detail: forge
        ? `인증 점검을 통과한 ${forge.kind === "github" ? "GitHub" : "GitLab"} 연결이 준비되었습니다.`
        : "GitHub 또는 HTTPS GitLab의 Token을 저장하고 연결 점검을 완료하세요.",
      ...(forge ? { targetId: forge.id } : {}),
    },
  ];
  const readyCount = checks.filter((item) => item.ready).length;
  return {
    ready: readyCount === checks.length,
    readyCount,
    totalCount: 3,
    checks,
    ...(workspaceProjectId ? { workspaceProjectId } : {}),
  };
}

function selectWorkspaceProject(
  workspaces: readonly Ac05WorkspaceSummary[],
  preferredProjectId?: string,
): string | undefined {
  const ready = workspaces.filter(
    (item) => item.enabled && item.status === "ready",
  );
  const projectIds = [
    ...(preferredProjectId ? [preferredProjectId] : []),
    ...ready.map((item) => item.projectId),
  ].filter(
    (projectId, index, all) =>
      all.indexOf(projectId) === index,
  );
  for (const projectId of projectIds) {
    const project = ready.filter(
      (item) => item.projectId === projectId,
    );
    const managed = project.some(
      (item) =>
        item.kind === "managed" &&
        item.managedBy === "system" &&
        item.access === "write",
    );
    const source = project.some(
      (item) =>
        (item.kind === "linked-folder" ||
          item.kind === "git-worktree") &&
        item.access === "read",
    );
    if (managed && source) return projectId;
  }
  return undefined;
}
