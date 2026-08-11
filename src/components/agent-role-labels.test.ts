import { describe, expect, it } from "vitest";

import {
  agentRoleExecutionSupport,
  agentRoleLabel,
  agentRoleRequiredCapabilities,
  taskAgentLabel,
} from "./agent-role-labels";

describe("Agent role labels", () => {
  it("keeps the configured Agent identity distinct from its actual execution role", () => {
    expect(taskAgentLabel({ agent: "Research Agent", role: "analyst" }))
      .toBe("Research Agent · 역할 분석");
    expect(taskAgentLabel({ agent: "Research Agent", role: "researcher" }))
      .toBe("Research Agent · 역할 리서치");
  });

  it("provides safe fallbacks for system and future custom roles", () => {
    expect(taskAgentLabel({ role: "verifier" })).toBe("역할 품질 점검");
    expect(agentRoleLabel("domain-specialist")).toBe("domain-specialist");
    expect(taskAgentLabel({})).toBe("Specialist Agent");
  });

  it("distinguishes executable Work roles from future registry roles", () => {
    expect(agentRoleExecutionSupport("planner").executable).toBe(true);
    expect(agentRoleExecutionSupport("verifier").executable).toBe(true);
    expect(agentRoleExecutionSupport("tester").executable).toBe(true);
    expect(agentRoleExecutionSupport("architect").executable).toBe(true);
    expect(agentRoleExecutionSupport("usage-monitor").executable).toBe(true);
    expect(agentRoleExecutionSupport("deployer").executable).toBe(true);
  });

  it("requires structured output for planning and verification", () => {
    expect(agentRoleRequiredCapabilities("planner")).toEqual(["chat", "json"]);
    expect(agentRoleRequiredCapabilities("verifier")).toEqual(["chat", "json"]);
    expect(agentRoleRequiredCapabilities("researcher", true)).toEqual([
      "chat",
      "tools",
    ]);
  });
});
