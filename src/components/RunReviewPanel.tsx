"use client";

import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileDiff,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import type { DeploymentProposal } from "@/server/deployment-proposal";
import type { DeploymentForgeHistoryAction } from "@/server/deployment-forge-history";
import type { DeploymentHealthHistory } from "@/server/deployment-health-history";

export type DeploymentHealthApproval = {
  runId: string;
  phase: "pre-deploy" | "post-deploy";
  expectedCommitSha: string;
  invocation: {
    invocationId: string;
    version: number;
    state: "awaiting-approval";
  };
  approval: {
    risk: "R2";
    required: true;
    payloadHash: string;
    confirmation: "approve-exact-r2-health";
  };
};

export type ReviewArtifact = {
  attemptId: string;
  taskTitle: string;
  path: string;
  byteCount: number;
  contentSha256: string;
  mediaType: string;
  commitSha: string;
  branchName: string;
};

export type ReviewAttempt = {
  attemptId: string;
  taskId: string;
  role: string;
  attemptNumber: number;
  provider: string;
  model: string;
  runtime?: string;
  reasoning: string;
  state: string;
  inputTokens?: number;
  outputTokens?: number;
  usageSource?: string;
};

export type RunReviewSummary = {
  id: string;
  objective: string;
  status: string;
  outcome?: string;
  result?: string;
  error?: string;
  verificationStatus?: string;
  verificationAgent?: string;
  verificationNotes: string[];
  deploymentProposal?: DeploymentProposal;
  forgeHistory?: {
    status: "loading" | "ready" | "unavailable";
    actions: DeploymentForgeHistoryAction[];
  };
  artifacts: ReviewArtifact[];
  attempts: ReviewAttempt[];
};

export function RunReviewPanel({
  run,
  forgeAvailable,
  onOpenRun,
  onOpenArtifact,
  onPrepareForge,
  deploymentHealth,
  deploymentHealthApproval,
  deploymentHealthBusy,
  deploymentHealthError,
  onPrepareDeploymentHealth,
  onExecuteDeploymentHealth,
  onClose,
}: {
  run?: RunReviewSummary;
  forgeAvailable: boolean;
  onOpenRun: () => void;
  onOpenArtifact: (artifact: ReviewArtifact) => void;
  onPrepareForge: () => void;
  deploymentHealth?: {
    status: "loading" | "ready" | "unavailable";
    history?: DeploymentHealthHistory;
  };
  deploymentHealthApproval?: DeploymentHealthApproval;
  deploymentHealthBusy: boolean;
  deploymentHealthError?: string;
  onPrepareDeploymentHealth: (
    phase: "pre-deploy" | "post-deploy",
  ) => void;
  onExecuteDeploymentHealth: () => void;
  onClose: () => void;
}) {
  if (!run) {
    return (
      <div className="review-panel">
        <ReviewHeader onClose={onClose} />
        <div className="review-empty" role="status">
          <FileDiff size={26} />
          <strong>검토할 Work 실행이 없습니다</strong>
          <p>Work를 실행하면 검증 근거, 산출물과 Git provenance가 표시됩니다.</p>
        </div>
      </div>
    );
  }

  const complete = run.status === "completed";
  const needsReview = run.outcome === "needs_review";
  const deploymentBlocked = run.deploymentProposal?.state === "blocked";
  return (
    <div className="review-panel">
      <ReviewHeader onClose={onClose} />
      <div className="review-scroll">
        <section className="review-hero">
          <div className={`review-state ${needsReview ? "needs-review" : run.status}`}>
            {complete && !needsReview ? (
              <CheckCircle2 size={17} />
            ) : needsReview ? (
              <AlertTriangle size={17} />
            ) : run.status === "failed" ? (
              <XCircle size={17} />
            ) : (
              <CircleDashed size={17} />
            )}
            <span>
              {needsReview
                ? "검토 필요"
                : complete
                  ? "검증 완료"
                  : reviewStatusLabel(run.status)}
            </span>
          </div>
          <h3>{run.objective}</h3>
          <p>
            Run <code>{shortId(run.id)}</code> · 산출물 {run.artifacts.length}개
            · 실행 시도 {run.attempts.length}개
          </p>
          <div className="review-hero-actions">
            <button type="button" onClick={onOpenRun}>
              <Bot size={14} /> Run 상세
            </button>
            <button
              className="primary"
              type="button"
              onClick={onPrepareForge}
              disabled={!complete || !forgeAvailable || deploymentBlocked}
              title={
                !complete
                  ? "완료된 Work만 Forge 검토를 준비할 수 있습니다."
                  : deploymentBlocked
                    ? "Deployment Readiness 조건을 먼저 충족하세요."
                  : !forgeAvailable
                    ? "Settings에서 GitHub 또는 GitLab 연결이 필요합니다."
                    : "승인할 exact payload를 먼저 검토합니다."
              }
            >
              <GitPullRequest size={14} />
              {forgeAvailable ? "Draft PR/MR 준비" : "Forge 연결 필요"}
            </button>
          </div>
        </section>

        {run.deploymentProposal && (
          <section className="review-section" aria-labelledby="review-deployment-readiness">
            <header>
              <span id="review-deployment-readiness">
                <ShieldCheck size={14} /> Deployment Readiness
              </span>
              <b className={`deployment-proposal-state ${run.deploymentProposal.state}`}>
                {run.deploymentProposal.state === "ready-for-review"
                  ? "검토 준비"
                  : "조건 미충족"}
              </b>
            </header>
            <div className="deployment-proposal-summary">
              <p>
                외부 변경은 아직 승인되지 않았습니다. 이 제안은 검증 증거와 필수 확인 항목만
                보여주며 deploy·merge·delete를 실행하지 않습니다.
              </p>
              <dl>
                <div><dt>Deployer</dt><dd>{run.deploymentProposal.evidence.deployerTaskStatus}</dd></div>
                <div><dt>검증</dt><dd>{verificationLabel(run.deploymentProposal.evidence.verificationStatus)}</dd></div>
                <div><dt>현재 산출물</dt><dd>{run.deploymentProposal.evidence.currentRunArtifacts}</dd></div>
                <div><dt>검증 완료 Run</dt><dd>{run.deploymentProposal.evidence.verifiedCompletedRuns}</dd></div>
                <div><dt>파일 무결성</dt><dd>{run.deploymentProposal.evidence.artifactIntegrityStatus === "verified" ? "검증됨" : "검증 필요"}</dd></div>
                <div><dt>증거 봉인</dt><dd>{run.deploymentProposal.evidence.artifactEvidenceCommitment?.slice(0, 12) ?? "없음"}</dd></div>
              </dl>
              <div className="deployment-required-checks">
                {run.deploymentProposal.requiredChecks.map((check) => (
                  <span className={check.status} key={check.id}>
                    {check.status === "verified" ? <CheckCircle2 size={13} /> : <CircleDashed size={13} />}
                    {deploymentCheckLabel(check.id)} · {deploymentCheckStatusLabel(check)}
                  </span>
                ))}
              </div>
              <details className="deployment-evidence-contract">
                <summary>검증 가능한 증거 파일 형식</summary>
                <div>
                  <p><code>ops/rollback-plan.json</code> · owner, triggers[], steps[], verification[]</p>
                  <p><code>ops/pre-deploy-health.json</code> · status=passed, checkedAt, checks[] 전부 passed</p>
                  <p><code>ops/post-deploy-health.json</code> · 실제 배포 뒤 같은 health 계약으로 생성</p>
                  <small>모두 schemaVersion 1의 strict JSON이어야 합니다. Markdown이나 이름만 맞는 파일은 승인 근거가 아닙니다.</small>
                </div>
              </details>
              {run.deploymentProposal.readiness.blockers.length > 0 && (
                <ul className="deployment-blockers">
                  {run.deploymentProposal.readiness.blockers.map((blocker) => (
                    <li key={blocker}>{deploymentProposalBlockerLabel(blocker)}</li>
                  ))}
                </ul>
              )}
              <small>
                {run.deploymentProposal.source.agent ?? "Deployment Readiness Agent"}
                {run.deploymentProposal.source.provider
                  ? ` · ${run.deploymentProposal.source.provider}/${run.deploymentProposal.source.model ?? "model"}`
                  : ""}
              </small>
            </div>
          </section>
        )}

        {run.deploymentProposal && (
          <section className="review-section" aria-labelledby="review-deployment-health">
            <header>
              <span id="review-deployment-health">
                <ShieldCheck size={14} /> Trusted Health Runner
              </span>
              <b>R2 · 매번 승인</b>
            </header>
            <div className="deployment-health-controls">
              <p>
                서버가 Ari 배포 commit과 loopback Web·Agent Host 상태를 직접 확인합니다.
                경로와 원문 응답은 브라우저에 공개하지 않습니다.
              </p>
              <div className="deployment-health-actions">
                <button
                  type="button"
                  disabled={!complete || deploymentHealthBusy}
                  onClick={() => onPrepareDeploymentHealth("pre-deploy")}
                >
                  배포 전 검사 준비
                </button>
                <button
                  type="button"
                  disabled={!complete || deploymentHealthBusy}
                  onClick={() => onPrepareDeploymentHealth("post-deploy")}
                >
                  배포 후 검사 준비
                </button>
              </div>
              {deploymentHealthApproval && (
                <div className="deployment-health-approval" role="group" aria-label="Exact R2 health 승인">
                  <strong>
                    {deploymentHealthApproval.phase === "pre-deploy"
                      ? "배포 전 검사"
                      : "배포 후 검사"} 승인 대기
                  </strong>
                  <dl>
                    <div><dt>Commit</dt><dd><code title={deploymentHealthApproval.expectedCommitSha}>{deploymentHealthApproval.expectedCommitSha.slice(0, 12)}</code></dd></div>
                    <div><dt>Payload</dt><dd><code title={deploymentHealthApproval.approval.payloadHash}>{deploymentHealthApproval.approval.payloadHash.slice(0, 12)}</code></dd></div>
                  </dl>
                  <button
                    className="primary"
                    type="button"
                    disabled={deploymentHealthBusy}
                    onClick={onExecuteDeploymentHealth}
                  >
                    <ShieldCheck size={14} /> 승인 후 실행
                  </button>
                </div>
              )}
              {deploymentHealthError && (
                <p className="error" role="alert">{deploymentHealthError}</p>
              )}
              <div className="deployment-health-history">
                {deploymentHealth?.history?.executions.map((execution) => (
                  <article key={execution.invocationId}>
                    <div>
                      <strong>
                        {execution.phase === "pre-deploy"
                          ? "배포 전"
                          : execution.phase === "post-deploy"
                            ? "배포 후"
                            : "Health 검사"}
                      </strong>
                      <b className={`attempt-state ${execution.status ?? execution.state}`}>
                        {execution.status === "passed"
                          ? "통과"
                          : execution.status === "invalid"
                            ? "증거 오류"
                            : reviewStatusLabel(execution.status ?? execution.state)}
                      </b>
                    </div>
                    <p>
                      {execution.commitSha
                        ? `commit ${execution.commitSha.slice(0, 12)}`
                        : "결과 attestation 대기"}
                      {execution.bundleId ? ` · ${execution.bundleId}` : ""}
                    </p>
                    {execution.commitment && (
                      <code title={execution.commitment}>
                        attestation {execution.commitment.slice(0, 12)}
                      </code>
                    )}
                  </article>
                ))}
                {deploymentHealth?.status === "loading" && (
                  <div className="review-inline-empty" role="status">Health 이력을 불러오는 중입니다.</div>
                )}
                {deploymentHealth?.status === "unavailable" && (
                  <div className="review-inline-empty error" role="status">Health 이력을 불러올 수 없습니다.</div>
                )}
                {deploymentHealth?.status === "ready" &&
                  deploymentHealth.history?.executions.length === 0 && (
                    <div className="review-inline-empty">이 Run의 health 실행 이력이 없습니다.</div>
                  )}
              </div>
            </div>
          </section>
        )}

        {run.deploymentProposal && (
          <section className="review-section" aria-labelledby="review-forge-history">
            <header>
              <span id="review-forge-history">
                <GitPullRequest size={14} /> Forge 승인 이력
              </span>
              <b>{run.forgeHistory?.actions.length ?? 0}</b>
            </header>
            <div className="deployment-forge-history">
              {run.forgeHistory?.actions.map((action) => (
                <article key={action.actionId}>
                  <div>
                    <strong>{forgeActionLabel(action.actionKind)}</strong>
                    <b className={`attempt-state ${action.state}`}>
                      {reviewStatusLabel(action.state)}
                    </b>
                  </div>
                  <p>
                    {action.forge.displayName} · {action.riskLevel} · rev {action.version}
                    <time dateTime={action.createdAt}>{formatTimestamp(action.createdAt)}</time>
                  </p>
                  <dl>
                    <div>
                      <dt>승인 payload</dt>
                      <dd><code title={action.approval.payloadHash}>{action.approval.payloadHash.slice(0, 12)}</code></dd>
                    </div>
                    <div>
                      <dt>외부 receipt</dt>
                      <dd>
                        {action.receipt
                          ? <code title={action.receipt.hash}>{action.receipt.hash.slice(0, 12)}</code>
                          : "미생성"}
                      </dd>
                    </div>
                  </dl>
                  {action.receipt?.externalObjectId && (
                    <small>외부 객체 {action.receipt.externalObjectId}</small>
                  )}
                  {action.failureCode && <small className="error">실패 코드 {action.failureCode}</small>}
                </article>
              ))}
              {run.forgeHistory?.status === "loading" && (
                <div className="review-inline-empty" role="status">승인 이력을 불러오는 중입니다.</div>
              )}
              {run.forgeHistory?.status === "unavailable" && (
                <div className="review-inline-empty error" role="status">Host 승인 이력을 불러올 수 없습니다.</div>
              )}
              {run.forgeHistory?.status === "ready" && run.forgeHistory.actions.length === 0 && (
                <div className="review-inline-empty">이 Run에서 실행된 Forge 승인이 없습니다.</div>
              )}
              {!run.forgeHistory && (
                <div className="review-inline-empty">승인 이력을 준비하고 있습니다.</div>
              )}
            </div>
          </section>
        )}

        <section className="review-section" aria-labelledby="review-verification">
          <header>
            <span id="review-verification">
              <ShieldCheck size={14} /> 품질 검증
            </span>
            <b>{verificationLabel(run.verificationStatus)}</b>
          </header>
          <div className="review-verification">
            <strong>{run.verificationAgent ?? "Verification Agent"}</strong>
            {run.verificationNotes.length ? (
              <ul>
                {run.verificationNotes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : (
              <p>검증 메모가 기록되지 않았습니다.</p>
            )}
          </div>
        </section>

        <section className="review-section" aria-labelledby="review-artifacts">
          <header>
            <span id="review-artifacts">
              <FileText size={14} /> 변경 산출물
            </span>
            <b>{run.artifacts.length}</b>
          </header>
          <div className="review-artifact-list">
            {run.artifacts.map((artifact) => (
              <button
                type="button"
                key={`${artifact.attemptId}:${artifact.path}`}
                onClick={() => onOpenArtifact(artifact)}
              >
                <FileText size={15} />
                <span>
                  <strong>{artifact.path}</strong>
                  <small>
                    {artifact.taskTitle} · {formatBytes(artifact.byteCount)} ·{" "}
                    {artifact.mediaType}
                  </small>
                  <code title={artifact.contentSha256}>
                    sha256 {artifact.contentSha256.slice(0, 12)}
                  </code>
                </span>
                <ChevronRight size={14} />
              </button>
            ))}
            {run.artifacts.length === 0 && (
              <div className="review-inline-empty">
                이 Run에는 Host가 검증한 파일 산출물이 없습니다.
              </div>
            )}
          </div>
        </section>

        {run.artifacts.length > 0 && (
          <section className="review-section" aria-labelledby="review-git">
            <header>
              <span id="review-git">
                <GitCommitHorizontal size={14} /> Git provenance
              </span>
            </header>
            <div className="review-git-list">
              {uniqueCommits(run.artifacts).map((artifact) => (
                <div key={artifact.commitSha}>
                  <code title={artifact.commitSha}>
                    {artifact.commitSha.slice(0, 12)}
                  </code>
                  <span title={artifact.branchName}>{artifact.branchName}</span>
                  <small>attempt {shortId(artifact.attemptId)}</small>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="review-section" aria-labelledby="review-attempts">
          <header>
            <span id="review-attempts">
              <FileDiff size={14} /> Agent 실행 비교
            </span>
            <b>{run.attempts.length}</b>
          </header>
          <div className="review-attempt-table" role="table">
            <div role="row" className="review-attempt-head">
              <span role="columnheader">Agent</span>
              <span role="columnheader">Model / Runtime</span>
              <span role="columnheader">상태</span>
              <span role="columnheader">Usage</span>
            </div>
            {run.attempts.map((attempt) => (
              <div role="row" key={attempt.attemptId}>
                <span role="cell">
                  <strong>{attempt.role}</strong>
                  <small>#{attempt.attemptNumber} · {shortId(attempt.attemptId)}</small>
                </span>
                <span role="cell">
                  <strong>{attempt.provider} / {attempt.model}</strong>
                  <small>{attempt.runtime ?? "runtime 미기록"} · 추론 {attempt.reasoning}</small>
                </span>
                <span role="cell">
                  <b className={`attempt-state ${attempt.state}`}>
                    {reviewStatusLabel(attempt.state)}
                  </b>
                </span>
                <span role="cell">
                  <strong>
                    {attempt.inputTokens !== undefined ||
                    attempt.outputTokens !== undefined
                      ? `${(attempt.inputTokens ?? 0).toLocaleString()} / ${(attempt.outputTokens ?? 0).toLocaleString()}`
                      : "측정 불가"}
                  </strong>
                  <small>{attempt.usageSource ?? "unavailable"}</small>
                </span>
              </div>
            ))}
            {run.attempts.length === 0 && (
              <div className="review-inline-empty">
                Host orchestration attempt가 아직 생성되지 않았습니다.
              </div>
            )}
          </div>
        </section>

        {(run.result || run.error) && (
          <section className="review-section" aria-labelledby="review-result">
            <header>
              <span id="review-result">최종 결과</span>
            </header>
            <pre className={run.error ? "error" : undefined}>
              {run.error ?? run.result}
            </pre>
          </section>
        )}
      </div>
    </div>
  );
}

function ReviewHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="inspector-header">
      <div>
        <FileDiff size={17} />
        <strong>Review</strong>
      </div>
      <button
        className="icon-button"
        type="button"
        onClick={onClose}
        aria-label="Review 닫기"
      >
        <X size={17} />
      </button>
    </div>
  );
}

function reviewStatusLabel(status?: string) {
  return (
    {
      planning: "계획 중",
      awaiting_approval: "승인 대기",
      queued: "대기",
      running: "실행 중",
      verifying: "검증 중",
      synthesizing: "정리 중",
      completed: "완료",
      failed: "실패",
      cancelled: "취소",
      interrupted: "중단",
      reserved: "예약",
      settled: "정산",
    }[status ?? ""] ?? status ?? "미기록"
  );
}

function verificationLabel(status?: string) {
  return (
    {
      passed: "통과",
      failed: "실패",
      invalid: "계약 오류",
      skipped: "생략",
    }[status ?? ""] ?? "대기"
  );
}

function deploymentCheckLabel(id: string) {
  return ({
    "rollback-plan": "Rollback 계획",
    "pre-deploy-health": "배포 전 Health check",
    "post-deploy-health": "배포 후 Health check",
    "exact-payload-approval": "Exact payload 승인",
  } as Record<string, string>)[id] ?? id;
}

function deploymentCheckStatusLabel(
  check: DeploymentProposal["requiredChecks"][number],
) {
  if (check.status === "verified") return `검증 근거 ${check.evidenceCount}`;
  if (check.status === "unverified") return "형식 또는 무결성 검증 필요";
  if (check.status === "missing") {
    return check.id === "post-deploy-health" ? "배포 후 확인" : "근거 필요";
  }
  return "사용자 승인 필요";
}

function forgeActionLabel(kind: DeploymentForgeHistoryAction["actionKind"]) {
  return ({
    push: "Branch push",
    "draft-change-request": "Draft PR/MR",
    comment: "Comment",
    "pipeline-trigger": "Pipeline 실행",
    "pipeline-retry": "Pipeline 재시도",
    merge: "Merge",
    deploy: "Deploy",
    delete: "Delete",
  } as Record<DeploymentForgeHistoryAction["actionKind"], string>)[kind];
}

function formatTimestamp(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export function deploymentProposalBlockerLabel(id: string) {
  return ({
    deployer_task_unavailable: "Deployment Readiness task가 없습니다.",
    deployer_task_not_completed: "Deployment Readiness task가 완료되지 않았습니다.",
    current_run_not_completed: "현재 Work가 완료되지 않았습니다.",
    current_run_not_verified: "현재 Work 품질 검증이 통과되지 않았습니다.",
    current_run_artifact_unavailable: "현재 Work에 검증된 파일 산출물이 없습니다.",
    project_not_active: "프로젝트가 활성 상태가 아닙니다.",
    workspace_not_ready: "사용 가능한 프로젝트 workspace가 없습니다.",
    forge_connection_not_ready: "사용 가능한 Forge 연결이 없습니다.",
    completed_work_unavailable: "검증 완료된 Work 증거가 없습니다.",
    deployment_evidence_incomplete: "R2 Forge 검토에는 구조 검증된 rollback 및 배포 전 Health 증거가 필요합니다.",
  } as Record<string, string>)[id] ?? id;
}

function shortId(value: string) {
  const suffix = value.split(":").at(-1) ?? value;
  return suffix.slice(0, 8);
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function uniqueCommits(artifacts: ReviewArtifact[]) {
  return [
    ...new Map(
      artifacts.map((artifact) => [artifact.commitSha, artifact]),
    ).values(),
  ];
}
