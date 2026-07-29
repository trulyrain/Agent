import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { NoEligibleProviderError } from "./router";
import { ProviderError } from "./providers";
import { redactText } from "./security";
import { StoreConflictError, StoreNotFoundError, StoreValidationError } from "./store";
import { WorkspaceHttpError } from "./workspaces/backend";
import { AgentHostClientError } from "./agent-host/client";

export function apiError(error: unknown) {
  if (error instanceof ZodError) {
    return NextResponse.json(
      { error: error.issues[0]?.message ?? "요청 형식이 올바르지 않습니다." },
      { status: 400 },
    );
  }
  if (error instanceof StoreNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  if (error instanceof StoreConflictError) {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  if (error instanceof StoreValidationError) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof WorkspaceHttpError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof AgentHostClientError) {
    return NextResponse.json(
      {
        error: redactText(error.message).slice(0, 800),
        code: error.code,
      },
      { status: error.status ?? 503 },
    );
  }
  if (error instanceof NoEligibleProviderError) {
    return NextResponse.json(
      {
        error: "사용 가능한 등록 모델 경로가 없습니다. 설정에서 공급자 연결과 활성 모델을 확인하세요.",
        candidates: error.candidates.map((candidate) => ({
          provider: candidate.providerId,
          reason: candidate.reasons[0],
        })),
      },
      { status: 503 },
    );
  }
  if (error instanceof ProviderError) {
    const status = error.code === "aborted" ? 499 : error.retryable || error.code === "not_ready" || error.code === "circuit_open" ? 503 : 502;
    return NextResponse.json(
      { error: redactText(error.message).slice(0, 800), provider: error.provider, code: error.code },
      { status },
    );
  }
  if (error instanceof Error && error.name === "AbortError") {
    return NextResponse.json(
      { error: "응답 생성을 중지했습니다.", code: "aborted" },
      { status: 499 },
    );
  }
  const message = error instanceof Error ? error.message : "요청을 완료하지 못했습니다.";
  return NextResponse.json({ error: redactText(message).slice(0, 800) }, { status: 500 });
}

export function titleFromMessage(content: string) {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized.length > 48 ? `${normalized.slice(0, 47)}…` : normalized;
}
