import { createHash, randomUUID } from "node:crypto";

import type { JsonValue, WorkPlan, WorkRun } from "../core/types";

const HASH = /^[a-f0-9]{64}$/u;

export interface PendingWorkClarification {
  schemaVersion: 1;
  gateId: string;
  requestHash: string;
  question: string;
  state: "open" | "answering";
  version: number;
  createdAt: string;
  reservedAt?: string;
  answerHash?: string;
}

export type WorkPlanningDecision =
  | { kind: "plan"; plan: WorkPlan }
  | { kind: "clarify"; question: string };

export const WORK_PLANNING_DECISION_SCHEMA: Record<string, unknown> = {
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["summary", "tasks"],
      properties: planProperties(),
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "question"],
      properties: {
        kind: { const: "clarify" },
        question: { type: "string", minLength: 1, maxLength: 4_000 },
      },
    },
  ],
};

export function parseWorkPlanningDecision(
  value: unknown,
  validatePlan: (value: unknown) => WorkPlan,
): WorkPlanningDecision {
  if (isRecord(value) && value.kind === "clarify") {
    if (
      Object.keys(value).some((key) => key !== "kind" && key !== "question") ||
      typeof value.question !== "string"
    ) {
      throw new Error("The clarification response is invalid.");
    }
    const question = value.question.trim();
    if (!question || question.length > 4_000) {
      throw new Error("The clarification question is invalid.");
    }
    return { kind: "clarify", question };
  }
  return { kind: "plan", plan: validatePlan(value) };
}

export function createPendingWorkClarification(input: {
  run: WorkRun;
  question: string;
  createdAt?: string;
}): PendingWorkClarification {
  const gateId = `gate-${randomUUID()}`;
  return {
    schemaVersion: 1,
    gateId,
    requestHash: sha256(
      JSON.stringify({
        runId: input.run.id,
        objective: input.run.objective,
        question: input.question,
      }),
    ),
    question: input.question,
    state: "open",
    version: 1,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function answerCommitment(input: {
  runId: string;
  gateId: string;
  requestHash: string;
  answer: string;
}): string {
  return sha256(
    JSON.stringify({
      runId: input.runId,
      gateId: input.gateId,
      requestHash: input.requestHash,
      answer: input.answer,
    }),
  );
}

export function pendingWorkClarification(
  metadata: Record<string, JsonValue> | undefined,
): PendingWorkClarification | undefined {
  const value = metadata?.pendingClarification;
  if (value === undefined) return undefined;
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new Error("Run clarification metadata is invalid.");
  }
  const keys = new Set([
    "schemaVersion",
    "gateId",
    "requestHash",
    "question",
    "state",
    "version",
    "createdAt",
    "reservedAt",
    "answerHash",
  ]);
  if (Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error("Run clarification metadata has unknown fields.");
  }
  if (
    typeof value.gateId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value.gateId) ||
    typeof value.requestHash !== "string" ||
    !HASH.test(value.requestHash) ||
    typeof value.question !== "string" ||
    !value.question.trim() ||
    value.question.length > 4_000 ||
    (value.state !== "open" && value.state !== "answering") ||
    !Number.isSafeInteger(value.version) ||
    (value.version as number) < 1 ||
    typeof value.createdAt !== "string" ||
    (value.reservedAt !== undefined && typeof value.reservedAt !== "string") ||
    (value.answerHash !== undefined &&
      (typeof value.answerHash !== "string" || !HASH.test(value.answerHash))) ||
    (value.state === "answering" && !value.answerHash) ||
    (value.state === "open" && value.answerHash !== undefined)
  ) {
    throw new Error("Run clarification metadata is invalid.");
  }
  return value as unknown as PendingWorkClarification;
}

export function withPendingWorkClarification(
  metadata: Record<string, JsonValue> | undefined,
  clarification: PendingWorkClarification,
): Record<string, JsonValue> {
  return {
    ...(metadata ?? {}),
    pendingClarification: clarification as unknown as JsonValue,
  };
}

export function withoutPendingWorkClarification(
  metadata: Record<string, JsonValue> | undefined,
): Record<string, JsonValue> | undefined {
  if (!metadata) return undefined;
  const next = { ...metadata };
  delete next.pendingClarification;
  return Object.keys(next).length ? next : undefined;
}

function planProperties() {
  return {
    summary: { type: "string" },
    tasks: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "description", "role", "dependsOn"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          role: {
            type: "string",
            enum: ["researcher", "coder", "analyst", "verifier"],
          },
          dependsOn: { type: "array", items: { type: "string" } },
        },
      },
    },
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
