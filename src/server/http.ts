import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { NoEligibleProviderError } from "./router";
import { redactText } from "./security";
import { StoreConflictError, StoreNotFoundError, StoreValidationError } from "./store";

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
  if (error instanceof NoEligibleProviderError) {
    return NextResponse.json(
      {
        error: "사용 가능한 모델 경로가 없습니다. `.env.local` 공급자 설정을 확인하세요.",
        candidates: error.candidates.map((candidate) => ({
          provider: candidate.providerId,
          reason: candidate.reasons[0],
        })),
      },
      { status: 503 },
    );
  }
  const message = error instanceof Error ? error.message : "요청을 완료하지 못했습니다.";
  return NextResponse.json({ error: redactText(message).slice(0, 800) }, { status: 500 });
}

export function titleFromMessage(content: string) {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized.length > 48 ? `${normalized.slice(0, 47)}…` : normalized;
}
