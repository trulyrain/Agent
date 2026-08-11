export interface ResearchRuntimeReadinessInput {
  role: string;
  webSearch: boolean;
  selectionMode: "auto" | "manual";
  ownerReady: boolean;
  modelSelected: boolean;
  modelSupportsTools: boolean;
}

export interface ResearchRuntimeReadiness {
  tone: "ready" | "warning" | "neutral";
  title: string;
  detail: string;
}

/**
 * Describes only whether the saved Agent policy can be considered for live
 * Web Search. The Runtime still re-verifies the immutable Agent revision,
 * exact tool grant and evidence at dispatch/terminal time.
 */
export function evaluateResearchRuntimeReadiness(
  input: ResearchRuntimeReadinessInput,
): ResearchRuntimeReadiness {
  if (input.role !== "researcher") {
    return {
      tone: "neutral",
      title: "Research Agent 전용 권한",
      detail: "Web Search는 리서치 역할의 Agent에만 부여할 수 있습니다.",
    };
  }
  if (!input.webSearch) {
    return {
      tone: "neutral",
      title: "Web Search 권한 꺼짐",
      detail: "이 Agent는 모델 지식과 제공된 문맥만 사용하며 실제 검색을 주장할 수 없습니다.",
    };
  }
  if (input.selectionMode === "auto") {
    return {
      tone: "warning",
      title: "자동 라우팅 검색 후보",
      detail: "실행 시 tools capability와 Runtime 상태를 다시 확인합니다. 검증 가능한 출처가 없으면 Work를 완료로 판정하지 않습니다.",
    };
  }
  if (!input.ownerReady) {
    return {
      tone: "warning",
      title: "Runtime 연결 확인 필요",
      detail: "선택한 공급자 또는 Runtime이 실제 실행 가능한 ready 상태가 아닙니다.",
    };
  }
  if (!input.modelSelected) {
    return {
      tone: "warning",
      title: "검색 모델 선택 필요",
      detail: "Web Search를 실행할 검증된 모델을 선택하세요.",
    };
  }
  if (!input.modelSupportsTools) {
    return {
      tone: "warning",
      title: "검색 도구 미지원",
      detail: "선택한 모델 catalog에 검증된 tools capability가 없습니다.",
    };
  }
  return {
    tone: "ready",
    title: "실제 Web Search 실행 후보",
    detail: "Work 실행 시 exact Agent revision과 web-search grant를 다시 검증하고, 사용한 공개 출처를 evidence로 남깁니다. 출처가 없으면 완료로 판정하지 않습니다.",
  };
}
