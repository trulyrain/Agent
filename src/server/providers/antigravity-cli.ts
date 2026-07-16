import { spawn } from "node:child_process";
import path from "node:path";

import { childProcessEnvironment, redactText } from "../security";
import type { ProviderEnvironment } from "./types";
import { ALL_ROLES, type CompleteRequest, type ModelProvider, type ProviderDescriptor, ProviderError, type ProviderReadiness } from "./types";
import { estimateMessageTokens, makeResponse, normalizedUsage } from "./utils";

export class AntigravityCliProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["antigravity"];
  private readonly workspaceRoot: string;

  constructor(config: ProviderEnvironment["antigravity"]) {
    this.config = config;
    this.workspaceRoot = path.resolve(config.workspaceRoot);
    this.descriptor = {
      id: "antigravity", label: "Antigravity CLI", model: config.model || "antigravity-default",
      remote: true, costClass: 1, maxSensitivity: "public", capabilities: new Set(["text", "workspace"]),
      roles: new Set(ALL_ROLES), qualityByRole: { main: 86, planner: 85, coder: 91, verifier: 88, analyst: 84, synthesizer: 85 },
    };
  }

  async readiness(options: { probe?: boolean } = {}): Promise<ProviderReadiness> {
    if (!this.config.enabled) return { id: "antigravity", configured: false, ready: false, reason: "ANTIGRAVITY_WORKER_ENABLED is false." };
    if (!options.probe) return { id: "antigravity", configured: true, ready: true, models: this.config.model ? [this.config.model] : undefined };
    try {
      const result = await run(this.config.executable, ["models"], this.workspaceRoot, 15_000);
      const models = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      return { id: "antigravity", configured: true, ready: result.code === 0 && models.length > 0, models, reason: result.code === 0 ? undefined : redactText(result.stderr).slice(0, 300) };
    } catch (error) { return { id: "antigravity", configured: true, ready: false, reason: redactText(error instanceof Error ? error.message : "Antigravity CLI diagnostics failed.").slice(0, 300) }; }
  }

  async complete(request: CompleteRequest) {
    const cwd = this.safeWorkspace(request.workspaceDir);
    const model = request.model && request.model !== "antigravity-default" ? request.model : this.config.model;
    if (!model) throw new ProviderError({ provider: "antigravity", code: "model_required", message: "Select an Antigravity model in Ari before starting a request." });
    const prompt = ["You are Ari's personal agent. This is a read-only task.", "Do not modify files, run side-effecting commands, or claim actions without evidence.", ...request.messages.map((message) => `[${message.role}]\n${message.content}`)].join("\n\n");
    const result = await run(this.config.executable, ["--print", "--mode", "plan", "--sandbox", "--model", model, "--add-dir", cwd, "--prompt", prompt], cwd, this.config.timeoutMs);
    if (result.code !== 0) throw new ProviderError({ provider: "antigravity", code: "agy_failed", message: redactText(result.stderr || "Antigravity CLI failed.").slice(0, 500), retryable: true });
    const text = result.stdout.trim();
    if (!text) throw new ProviderError({ provider: "antigravity", code: "empty_response", message: "Antigravity CLI returned no final response.", retryable: true });
    return makeResponse({ provider: "antigravity", model, text, finishReason: "stop", usage: normalizedUsage({ inputTokens: estimateMessageTokens(request.messages), outputTokens: Math.ceil(text.length / 4) }), usageSource: "estimated" });
  }

  private safeWorkspace(requested?: string) {
    const target = path.resolve(requested || this.workspaceRoot); const relative = path.relative(this.workspaceRoot, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new ProviderError({ provider: "antigravity", code: "workspace_escape", message: "Antigravity workspace must stay inside ANTIGRAVITY_WORKSPACE_ROOT." });
    return target;
  }
}

function run(executable: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: childProcessEnvironment(), windowsHide: true }); let stdout = ""; let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Antigravity CLI timed out.")); }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); }); child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); }); child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}
