"use client";

import {
  Bot,
  CheckCircle2,
  CircleDashed,
  Coins,
  Gauge,
  GitBranch,
  GitPullRequest,
  HardDrive,
  Settings2,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";

export type FleetEntry = {
  id: string;
  name: string;
  role: string;
  revision: number;
  enabled: boolean;
  managedBy: string;
  selection: string;
  runtime: string;
  model: string;
  state: "running" | "ready" | "disabled" | "unavailable";
  attempts: number;
  totalTokens?: number;
  usageSource: string;
};

export function AgentFleetPanel({
  agents,
  onSettings,
  onClose,
}: {
  agents: FleetEntry[];
  onSettings: () => void;
  onClose: () => void;
}) {
  const running = agents.filter((agent) => agent.state === "running").length;
  const ready = agents.filter((agent) => agent.state === "ready").length;
  return (
    <div className="ide-data-panel">
      <IdeHeader icon={<Bot size={17} />} title="Agents" onClose={onClose} />
      <div className="ide-data-summary">
        <div><strong>{agents.length}</strong><span>구성</span></div>
        <div><strong>{ready}</strong><span>준비</span></div>
        <div><strong>{running}</strong><span>실행 중</span></div>
        <button type="button" onClick={onSettings}><Settings2 size={13} /> Agent 설정</button>
      </div>
      <div className="fleet-list" role="list" aria-label="Agent fleet" tabIndex={0}>
        {agents.map((agent) => (
          <article className={`fleet-card ${agent.state}`} role="listitem" key={agent.id}>
            <header>
              <span className="fleet-avatar"><Bot size={15} /></span>
              <div>
                <strong>{agent.name}</strong>
                <small>{agent.role} · rev {agent.revision}</small>
              </div>
              <span className={`fleet-state ${agent.state}`}>
                <FleetStateIcon state={agent.state} />
                {fleetStateLabel(agent.state)}
              </span>
            </header>
            <dl>
              <div><dt>출처</dt><dd>{agentOriginLabel(agent.managedBy)}</dd></div>
              <div><dt>정책</dt><dd>{agent.selection}</dd></div>
              <div><dt>Runtime</dt><dd>{agent.runtime}</dd></div>
              <div><dt>Model</dt><dd>{agent.model}</dd></div>
              <div><dt>Attempts</dt><dd>{agent.attempts}</dd></div>
              <div>
                <dt>Usage</dt>
                <dd>
                  {agent.totalTokens !== undefined
                    ? `${agent.totalTokens.toLocaleString()} tokens`
                    : "측정 불가"}
                  <small>{agent.usageSource}</small>
                </dd>
              </div>
            </dl>
          </article>
        ))}
        {agents.length === 0 && (
          <IdeEmpty
            icon={<Bot size={25} />}
            title="사용 가능한 Agent 구성이 없습니다"
            text="Settings에서 역할과 모델 정책을 가진 Agent를 등록하세요."
          />
        )}
      </div>
    </div>
  );
}

function agentOriginLabel(managedBy: string) {
  return managedBy === "user" ? "사용자 등록" : "Ari 기본 제공";
}

export type RepositoryEntry = {
  id: string;
  name: string;
  kind: string;
  status: string;
  enabled: boolean;
  secretConfigured: boolean;
};

export type RepositoryWorkspace = {
  id: string;
  name: string;
  kind: string;
  access: string;
  status: string;
};

export function RepositoriesPanel({
  repositories,
  workspaces,
  artifactCount,
  onReview,
  onSettings,
  onClose,
}: {
  repositories: RepositoryEntry[];
  workspaces: RepositoryWorkspace[];
  artifactCount: number;
  onReview: () => void;
  onSettings: () => void;
  onClose: () => void;
}) {
  return (
    <div className="ide-data-panel">
      <IdeHeader icon={<GitBranch size={17} />} title="Repositories" onClose={onClose} />
      <div className="ide-data-summary repository-summary">
        <div><strong>{repositories.length}</strong><span>Forge 연결</span></div>
        <div><strong>{workspaces.length}</strong><span>Workspace</span></div>
        <div><strong>{artifactCount}</strong><span>Run 산출물</span></div>
        <button type="button" onClick={onSettings}><Settings2 size={13} /> 저장소 설정</button>
      </div>
      <div className="ide-data-scroll">
        <section className="repository-section">
          <header><GitPullRequest size={14} /><strong>Forge 연결</strong></header>
          {repositories.map((repository) => (
            <div className="repository-row" key={repository.id}>
              <span className={`repository-mark ${repository.kind}`}><GitBranch size={15} /></span>
              <div><strong>{repository.name}</strong><small>{repository.kind} · {repository.status}</small></div>
              <span>{repository.enabled && repository.secretConfigured ? "쓰기 승인 가능" : "설정 필요"}</span>
            </div>
          ))}
          {repositories.length === 0 && <p>GitHub 또는 GitLab 연결이 없습니다.</p>}
        </section>
        <section className="repository-section">
          <header><HardDrive size={14} /><strong>Project Workspace</strong></header>
          {workspaces.map((workspace) => (
            <div className="repository-row" key={workspace.id}>
              <span className="repository-mark"><HardDrive size={15} /></span>
              <div><strong>{workspace.name}</strong><small>{workspace.kind} · {workspace.access}</small></div>
              <span>{workspace.status}</span>
            </div>
          ))}
          {workspaces.length === 0 && <p>현재 Project에 연결된 workspace가 없습니다.</p>}
        </section>
        <button className="repository-review-action" type="button" onClick={onReview}>
          <GitPullRequest size={15} />
          현재 Run의 검증·산출물·Draft PR/MR 검토
        </button>
      </div>
    </div>
  );
}

export type UsagePanelData = {
  requests: number;
  measuredRequests: number;
  costMeasuredRequests: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  tokenSources: string[];
  costSources: string[];
  byProvider: Array<{
    provider: string;
    requests: number;
    measuredRequests: number;
    totalTokens?: number;
    costMeasuredRequests: number;
    estimatedCostUsd?: number;
  }>;
};

export function UsageWorkbenchPanel({
  usage,
  onClose,
}: {
  usage: UsagePanelData;
  onClose: () => void;
}) {
  const tokensMeasured = usage.measuredRequests > 0;
  const costMeasured = usage.costMeasuredRequests > 0;
  return (
    <div className="ide-data-panel">
      <IdeHeader icon={<Gauge size={17} />} title="Usage" onClose={onClose} />
      <div className="usage-metrics">
        <div><span><Gauge size={13} /> 요청</span><strong>{usage.requests.toLocaleString()}</strong></div>
        <div><span><Coins size={13} /> 전체 토큰</span><strong>{tokensMeasured ? (usage.totalTokens ?? 0).toLocaleString() : "측정 불가"}</strong><small>{usage.measuredRequests}/{usage.requests}회 측정</small></div>
        <div><span>입력 / 출력</span><strong>{tokensMeasured ? `${(usage.inputTokens ?? 0).toLocaleString()} / ${(usage.outputTokens ?? 0).toLocaleString()}` : "측정 불가"}</strong></div>
        <div><span>API 비용</span><strong>{costMeasured ? `$${(usage.estimatedCostUsd ?? 0).toFixed(4)}` : "측정 불가"}</strong><small>{usage.costMeasuredRequests}/{usage.requests}회 측정</small></div>
      </div>
      <div className="usage-source-note">
        <ShieldCheck size={15} />
        <p>
          토큰 출처: {usage.tokenSources.join(", ") || "unavailable"}<br />
          비용 출처: {usage.costSources.join(", ") || "unavailable"}
        </p>
      </div>
      <div className="usage-provider-table" role="table" aria-label="Provider별 사용량">
        <div role="row">
          <span role="columnheader">Provider</span>
          <span role="columnheader">요청 / 측정</span>
          <span role="columnheader">Tokens</span>
          <span role="columnheader">Cost</span>
        </div>
        {usage.byProvider.map((provider) => (
          <div role="row" key={provider.provider}>
            <strong role="cell">{provider.provider}</strong>
            <span role="cell">{provider.requests} / {provider.measuredRequests}</span>
            <span role="cell">{provider.measuredRequests > 0 ? (provider.totalTokens ?? 0).toLocaleString() : "측정 불가"}</span>
            <span role="cell">{provider.costMeasuredRequests > 0 ? `$${(provider.estimatedCostUsd ?? 0).toFixed(4)}` : "측정 불가"}</span>
          </div>
        ))}
        {usage.byProvider.length === 0 && (
          <IdeEmpty
            icon={<Gauge size={24} />}
            title="아직 사용량이 없습니다"
            text="실제 Provider 또는 Runtime이 보고한 값만 표시합니다."
          />
        )}
      </div>
    </div>
  );
}

function IdeHeader({
  icon,
  title,
  onClose,
}: {
  icon: React.ReactNode;
  title: string;
  onClose: () => void;
}) {
  return (
    <div className="inspector-header">
      <div>{icon}<strong>{title}</strong></div>
      <button className="icon-button" type="button" onClick={onClose} aria-label={`${title} 닫기`}><X size={17} /></button>
    </div>
  );
}

function IdeEmpty({
  icon,
  title,
  text,
}: {
  icon: React.ReactNode;
  title: string;
  text: string;
}) {
  return <div className="ide-panel-empty">{icon}<strong>{title}</strong><p>{text}</p></div>;
}

function FleetStateIcon({ state }: { state: FleetEntry["state"] }) {
  if (state === "running") return <CircleDashed className="spin" size={12} />;
  if (state === "ready") return <CheckCircle2 size={12} />;
  if (state === "unavailable") return <XCircle size={12} />;
  return <CircleDashed size={12} />;
}

function fleetStateLabel(state: FleetEntry["state"]) {
  return {
    running: "실행 중",
    ready: "준비",
    disabled: "꺼짐",
    unavailable: "사용 불가",
  }[state];
}
