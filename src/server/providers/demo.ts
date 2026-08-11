import {
  ALL_ROLES,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
  type ProviderEnvironment,
  type ProviderReadiness,
  type StreamChunk,
} from "./types";
import {
  estimateMessageTokens,
  estimateTokens,
  makeResponse,
  normalizedUsage,
} from "./utils";

export class DemoProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor = {
    id: "demo",
    label: "Demo (no external model)",
    model: "ari-demo-v1",
    remote: false,
    costClass: 0,
    maxSensitivity: "confidential",
    capabilities: new Set(["text", "json", "streaming"]),
    roles: new Set(ALL_ROLES),
    qualityByRole: Object.fromEntries(ALL_ROLES.map((role) => [role, 10])),
  };

  constructor(private readonly config: ProviderEnvironment["demo"]) {}

  async readiness(): Promise<ProviderReadiness> {
    return {
      id: this.descriptor.id,
      configured: this.config.enabled,
      ready: this.config.enabled,
      reason: this.config.enabled
        ? "Demo mode is enabled; responses are synthetic."
        : "ARI_DEMO_MODE is false.",
      models: this.config.enabled ? [this.descriptor.model] : undefined,
    };
  }

  async complete(request: CompleteRequest) {
    const text = demoText(request);
    return makeResponse({
      provider: this.descriptor.id,
      model: this.descriptor.model,
      text,
      usage: normalizedUsage({
        inputTokens: estimateMessageTokens(request.messages),
        outputTokens: estimateTokens(text),
      }),
    });
  }

  async *stream(request: CompleteRequest): AsyncIterable<StreamChunk> {
    const response = await this.complete(request);
    for (const part of response.text.match(/.{1,24}/gs) ?? []) {
      yield { type: "text-delta", delta: part };
    }
    yield { type: "done", response };
  }
}

function demoText(request: CompleteRequest): string {
  const rawInput =
    [...request.messages].reverse().find((message) => message.role === "user")
      ?.content || "요청한 작업";
  const payload = demoPayload(rawInput);
  const objective =
    typeof payload?.objective === "string" ? payload.objective : rawInput;
  const task = isRecord(payload?.task) ? payload.task : undefined;
  const taskTitle = typeof task?.title === "string" ? task.title : "요청한 하위 업무";
  switch (request.role) {
    case "planner":
      return JSON.stringify({
        summary: `${objective.slice(0, 120)}에 대한 데모 실행 계획`,
        tasks: [
          {
            id: "research",
            title: "정보 정리",
            description: "요구사항과 필요한 근거를 정리한다.",
            role: "researcher",
            dependsOn: [],
          },
          {
            id: "analysis",
            title: "해결안 분석",
            description: "실행 가능한 해결안을 분석한다.",
            role: "analyst",
            dependsOn: [],
          },
        ],
      });
    case "synthesizer":
      return demoSynthesis(payload, objective);
    case "verifier":
      return JSON.stringify({ ok: true, notes: ["데모 결과 형식을 확인했습니다."] });
    case "researcher":
      return `데모 조사 결과: '${taskTitle}'에 필요한 요구사항과 근거 후보를 정리했습니다. 실제 공급자를 연결하면 출처 기반 결과가 여기에 표시됩니다.`;
    case "analyst":
      return `데모 분석 결과: '${taskTitle}'의 실행 선택지와 주요 위험을 검토했습니다. 실제 공급자를 연결하면 상세 분석이 여기에 표시됩니다.`;
    case "usage-monitor":
      return "데모 사용량 분석 결과입니다. 서버가 제공한 프로젝트별 측정·미측정 집계만 분석하며, 측정되지 않은 토큰이나 비용은 추정하지 않습니다.";
    case "deployer":
      return "데모 배포 준비도 결과입니다. 외부 배포는 실행하지 않았으며, 준비 조건·필수 승인·rollback 증거만 검토했습니다.";
    case "coder":
      return `데모 코딩 전문가는 실제 파일을 변경하지 않았습니다: ${objective.slice(0, 240)}`;
    default:
      return `데모 모드 응답입니다. 실제 모델은 호출되지 않았습니다.\n\n${objective}`;
  }
}

function demoSynthesis(payload: Record<string, unknown> | undefined, objective: string) {
  const results = Array.isArray(payload?.results)
    ? payload.results.filter(isRecord)
    : [];
  const completed = results.filter((result) => result.status === "completed").length;
  return [
    "데모 Work 실행을 완료했습니다.",
    "",
    `목표: ${objective.slice(0, 280)}`,
    "",
    `- 계획된 하위 업무 ${results.length || 2}개 중 ${completed || results.length || 2}개 완료`,
    "- 조사·분석 결과를 검증한 뒤 하나의 응답으로 종합",
    "- 실제 파일 변경이나 외부 전송은 수행하지 않음",
    "",
    "현재는 데모 모델의 합성 결과입니다. 로컬 LLM 또는 API 공급자를 연결하면 실제 업무 결과가 표시됩니다.",
  ].join("\n");
}

function demoPayload(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
