"use client";

import {
  Archive,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  GitPullRequest,
  Inbox,
  LoaderCircle,
  MessageSquareText,
  RotateCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import {
  assistantInboxAttentionCount,
  assistantInboxItemVisible,
  type NotificationLedgerState,
} from "./assistant-inbox-state";

export type AgentInboxItem = {
  id: string;
  runId: string;
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  detail: string;
  kind: "question" | "approval" | "review" | "error" | "completed";
  createdAt: string;
  busy?: boolean;
  notificationId?: string;
  notificationVersion?: number;
  notificationState?: "unread" | "read" | "archived";
  canApprove?: boolean;
};

const kindMeta = {
  question: {
    label: "답변 필요",
    icon: MessageSquareText,
    description: "Ari가 실행 계획을 완성할 수 있도록 범위를 알려주세요.",
  },
  approval: {
    label: "승인 필요",
    icon: ShieldCheck,
    description: "계획을 검토한 뒤 실행 여부를 결정하세요.",
  },
  review: {
    label: "검토 필요",
    icon: GitPullRequest,
    description: "검증 결과와 변경 산출물을 확인하세요.",
  },
  error: {
    label: "조치 필요",
    icon: AlertTriangle,
    description: "실패 원인을 확인하고 새 지시 또는 재시도를 결정하세요.",
  },
  completed: {
    label: "완료",
    icon: CheckCircle2,
    description: "완료 결과와 산출물을 확인할 수 있습니다.",
  },
} as const;

export function AgentInboxPanel({
  items,
  onOpen,
  onApprove,
  onArchive,
  filter,
  onFilterChange,
  onRefresh,
  onLoadMore,
  hasMore = false,
  loadingMore = false,
  ledgerError,
  locale = "ko-KR",
  timeZone,
  onClose,
}: {
  items: AgentInboxItem[];
  onOpen: (item: AgentInboxItem) => void;
  onApprove: (item: AgentInboxItem) => void;
  onArchive: (item: AgentInboxItem) => void;
  filter: NotificationLedgerState;
  onFilterChange: (filter: NotificationLedgerState) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  ledgerError?: string;
  locale?: string;
  timeZone?: string;
  onClose: () => void;
}) {
  const actionable = assistantInboxAttentionCount(items);
  const visibleItems = items.filter((item) =>
    assistantInboxItemVisible(item, filter)
  );
  return (
    <div className="inbox-panel">
      <div className="inspector-header">
        <div>
          <Inbox size={17} />
          <strong>Inbox</strong>
          {actionable > 0 && (
            <span className="inbox-count" aria-label={`${actionable}개 조치 필요`}>
              {actionable}
            </span>
          )}
        </div>
        <div className="inbox-header-actions">
          <button
            className="icon-button"
            type="button"
            onClick={onRefresh}
            aria-label="Inbox 새로고침"
          >
            <RotateCw size={15} />
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="Inbox 닫기"
          >
            <X size={17} />
          </button>
        </div>
      </div>
      <div className="inbox-summary">
        <div>
          <strong>{actionable}</strong>
          <span>조치 필요</span>
        </div>
        <p>
          질문·승인·오류·검토 항목을 우선 표시합니다. 항목을 열면 원래 프로젝트와
          대화의 Run으로 이동합니다.
        </p>
      </div>
      <div className="inbox-filters" role="group" aria-label="Inbox 상태 필터">
        {([
          ["unread", "새 알림·조치"],
          ["read", "완료·확인함"],
          ["archived", "보관"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            className={filter === value ? "selected" : ""}
            onClick={() => onFilterChange(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {ledgerError && (
        <div className="inbox-ledger-error" role="status">
          예약 업무 알림을 불러오지 못했습니다. 실시간 Run 항목은 계속 사용할 수 있습니다.
        </div>
      )}
      <div className="inbox-list" role="list" aria-label="Agent Inbox 항목">
        {visibleItems.map((item) => {
          const meta = kindMeta[item.kind];
          const Icon = meta.icon;
          return (
            <article
              className={`inbox-item ${item.kind}`}
              role="listitem"
              key={item.id}
            >
              <button
                className="inbox-item-main"
                type="button"
                onClick={() => onOpen(item)}
              >
                <span className="inbox-item-icon">
                  <Icon size={16} />
                </span>
                <span className="inbox-item-copy">
                  <span>
                    <strong>{meta.label}</strong>
                    <time dateTime={item.createdAt}>
                      <Clock3 size={11} />
                      {formatInboxTime(item.createdAt, locale, timeZone)}
                    </time>
                  </span>
                  <b>{item.title}</b>
                  <small>
                    {item.projectName} · {item.detail || meta.description}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
              {(item.canApprove || (item.notificationId && item.notificationState !== "archived")) && (
                <div className="inbox-quick-actions">
                  {item.canApprove && (
                    <>
                      <button
                        type="button"
                        onClick={() => onOpen(item)}
                        disabled={item.busy}
                      >
                        검토
                      </button>
                      <button
                        className="primary"
                        type="button"
                        onClick={() => onApprove(item)}
                        disabled={item.busy}
                      >
                        {item.busy ? (
                          <LoaderCircle className="spin" size={13} />
                        ) : (
                          <Check size={13} />
                        )}
                        승인하고 실행
                      </button>
                    </>
                  )}
                  {item.notificationId && item.notificationState !== "archived" && (
                    <button
                      type="button"
                      onClick={() => onArchive(item)}
                      disabled={item.busy}
                    >
                      <Archive size={13} /> 보관
                    </button>
                  )}
                </div>
              )}
            </article>
          );
        })}
        {visibleItems.length === 0 && (
          <div className="inbox-empty" role="status">
            <CheckCircle2 size={25} />
            <strong>확인할 항목이 없습니다</strong>
            <p>새 승인 요청, 오류 또는 검토 결과가 생기면 여기에 표시됩니다.</p>
          </div>
        )}
        {hasMore && (
          <button
            className="inbox-load-more"
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore ? <LoaderCircle className="spin" size={13} /> : null}
            {loadingMore ? "불러오는 중…" : "이전 알림 더 보기"}
          </button>
        )}
      </div>
      <footer className="inbox-legend" aria-label="Inbox 상태 설명">
        <span><MessageSquareText size={12} /> 질문</span>
        <span><ShieldCheck size={12} /> 승인</span>
        <span><GitPullRequest size={12} /> 검토</span>
        <span><XCircle size={12} /> 오류</span>
      </footer>
    </div>
  );
}

function formatInboxTime(value: string, locale: string, timeZone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "시간 정보 없음";
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("ko-KR", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }
}
