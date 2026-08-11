import { describe, expect, it } from "vitest";

import { evaluateResearchRuntimeReadiness } from "./research-runtime-readiness";

describe("evaluateResearchRuntimeReadiness", () => {
  it("shows a ready candidate only for a ready tools-capable manual binding", () => {
    expect(evaluateResearchRuntimeReadiness({
      role: "researcher",
      webSearch: true,
      selectionMode: "manual",
      ownerReady: true,
      modelSelected: true,
      modelSupportsTools: true,
    })).toMatchObject({
      tone: "ready",
      title: "실제 Web Search 실행 후보",
    });
  });

  it("keeps missing Runtime and tools capability visibly blocked", () => {
    expect(evaluateResearchRuntimeReadiness({
      role: "researcher",
      webSearch: true,
      selectionMode: "manual",
      ownerReady: false,
      modelSelected: true,
      modelSupportsTools: true,
    }).tone).toBe("warning");
    expect(evaluateResearchRuntimeReadiness({
      role: "researcher",
      webSearch: true,
      selectionMode: "manual",
      ownerReady: true,
      modelSelected: true,
      modelSupportsTools: false,
    })).toMatchObject({
      tone: "warning",
      title: "검색 도구 미지원",
    });
  });

  it("explains that automatic routing is revalidated at execution time", () => {
    const result = evaluateResearchRuntimeReadiness({
      role: "researcher",
      webSearch: true,
      selectionMode: "auto",
      ownerReady: false,
      modelSelected: false,
      modelSupportsTools: false,
    });

    expect(result.tone).toBe("warning");
    expect(result.detail).toContain("Runtime 상태를 다시 확인");
    expect(result.detail).toContain("완료로 판정하지 않습니다");
  });

  it("does not advertise live search when the grant is off", () => {
    expect(evaluateResearchRuntimeReadiness({
      role: "researcher",
      webSearch: false,
      selectionMode: "manual",
      ownerReady: true,
      modelSelected: true,
      modelSupportsTools: true,
    })).toMatchObject({
      tone: "neutral",
      title: "Web Search 권한 꺼짐",
    });
  });
});
