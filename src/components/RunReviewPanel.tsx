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
  artifacts: ReviewArtifact[];
  attempts: ReviewAttempt[];
};

export function RunReviewPanel({
  run,
  forgeAvailable,
  onOpenRun,
  onOpenArtifact,
  onPrepareForge,
  onClose,
}: {
  run?: RunReviewSummary;
  forgeAvailable: boolean;
  onOpenRun: () => void;
  onOpenArtifact: (artifact: ReviewArtifact) => void;
  onPrepareForge: () => void;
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
              disabled={!complete || !forgeAvailable}
              title={
                !complete
                  ? "완료된 Work만 Forge 검토를 준비할 수 있습니다."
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
