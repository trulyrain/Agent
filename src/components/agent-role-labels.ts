import type { ModelProfile } from "@/core/registry";

const agentRoleLabels: Record<string, string> = {
  main: "지휘",
  planner: "기획",
  researcher: "리서치",
  coder: "코드 구현",
  tester: "테스트",
  architect: "아키텍처",
  deployer: "배포",
  "usage-monitor": "사용량 모니터링",
  analyst: "분석",
  verifier: "품질 점검",
  synthesizer: "결과 종합",
  custom: "사용자 정의",
};

const executableWorkRoles = new Set([
  "main",
  "planner",
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
  "verifier",
]);

export function agentRoleLabel(role?: string) {
  if (!role) return "미지정";
  return agentRoleLabels[role] ?? role;
}

export function taskAgentLabel(task: { agent?: string; role?: string }) {
  const role = task.role ? `역할 ${agentRoleLabel(task.role)}` : undefined;
  if (task.agent && role) return `${task.agent} · ${role}`;
  return task.agent ?? role ?? "Specialist Agent";
}

export function agentRoleExecutionSupport(role: string) {
  const executable = executableWorkRoles.has(role);
  return {
    executable,
    detail: executable
      ? "현재 Work 오케스트레이터가 이 역할을 실제 실행에 배정합니다."
      : "역할 정의는 보존되지만 현재 Work 실행에는 아직 연결되지 않았습니다.",
  };
}

export function agentRoleRequiredCapabilities(
  role: string,
  webSearch = false,
): ModelProfile["capabilities"] {
  const capabilities: ModelProfile["capabilities"] = ["chat"];
  if (role === "planner" || role === "verifier") capabilities.push("json");
  if (role === "researcher" && webSearch) capabilities.push("tools");
  return capabilities;
}
