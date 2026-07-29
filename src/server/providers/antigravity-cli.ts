import path from "node:path";

import type { Sensitivity } from "@/core/types";
import { spawnServerOwnedCli } from "../cli/server-owned-cli";
import { childProcessEnvironment, redactText } from "../security";
import type { ProviderEnvironment } from "./types";
import { ALL_ROLES, type CompleteRequest, type ModelProvider, type ProviderDescriptor, ProviderError, type ProviderReadiness } from "./types";
import { estimateMessageTokens, makeResponse, normalizedUsage } from "./utils";

export class AntigravityCliProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["antigravity"];
  private readonly configuredModels: string[];
  private readonly workspaceRoot: string;

  constructor(config: ProviderEnvironment["antigravity"], identity: { id?: string; label?: string; models?: string[]; maxSensitivity?: Sensitivity } = {}) {
    this.config = config;
    this.configuredModels = [...new Set(
      (identity.models?.length ? identity.models : config.model ? [config.model] : [])
        .map((model) => model.trim())
        .filter(Boolean),
    )];
    this.workspaceRoot = path.resolve(config.workspaceRoot);
    this.descriptor = {
      id: identity.id ?? "antigravity", label: identity.label ?? "Antigravity CLI", model: config.model || this.configuredModels[0] || "antigravity-default",
      remote: true, costClass: 1, maxSensitivity: identity.maxSensitivity ?? "public", capabilities: new Set(["text", "workspace"]),
      roles: new Set(ALL_ROLES), qualityByRole: { main: 86, planner: 85, coder: 91, verifier: 88, analyst: 84, synthesizer: 85 },
    };
  }

  async readiness(options: { probe?: boolean } = {}): Promise<ProviderReadiness> {
    if (!this.config.enabled) return { id: this.descriptor.id, configured: false, ready: false, reason: "ANTIGRAVITY_WORKER_ENABLED is false." };
    if (!options.probe) return { id: this.descriptor.id, configured: true, ready: true, models: this.configuredModels.length ? this.configuredModels : undefined };
    try {
      const result = await run(this.config.executable, ["models"], this.workspaceRoot, 15_000);
      const models = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      return { id: this.descriptor.id, configured: true, ready: result.code === 0 && models.length > 0, models, reason: result.code === 0 ? undefined : redactText(result.stderr).slice(0, 300) };
    } catch (error) { return { id: this.descriptor.id, configured: true, ready: false, reason: redactText(error instanceof Error ? error.message : "Antigravity CLI diagnostics failed.").slice(0, 300) }; }
  }

  async complete(request: CompleteRequest) {
    const cwd = this.safeWorkspace(request.workspaceDir);
    const model = request.model && request.model !== "antigravity-default" ? request.model : this.config.model;
    if (!model) throw new ProviderError({ provider: this.descriptor.id, code: "model_required", message: "Select an Antigravity model in Ari before starting a request." });
    const prompt = ["You are Ari's personal agent. This is a read-only task.", "Do not modify files, run side-effecting commands, or claim actions without evidence.", ...request.messages.map((message) => `[${message.role}]\n${message.content}`)].join("\n\n");
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = await run(
        this.config.executable,
        ["--print", "--mode", "plan", "--sandbox", "--model", model, "--add-dir", cwd, "--prompt", prompt],
        cwd,
        this.config.timeoutMs,
        request.signal,
      );
    } catch (cause) {
      if (request.signal?.aborted) {
        throw new ProviderError({
          provider: this.descriptor.id,
          code: "aborted",
          message: "Antigravity CLI response generation was cancelled.",
          retryable: false,
          cause,
        });
      }
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "process_error",
        message: "Antigravity CLI could not be started or was interrupted.",
        retryable: true,
        cause,
      });
    }
    if (result.code !== 0) throw new ProviderError({ provider: this.descriptor.id, code: "agy_failed", message: redactText(result.stderr || "Antigravity CLI failed.").slice(0, 500), retryable: true });
    const text = result.stdout.trim();
    if (!text) throw new ProviderError({ provider: this.descriptor.id, code: "empty_response", message: "Antigravity CLI returned no final response.", retryable: true });
    return makeResponse({ provider: this.descriptor.id, model, text, finishReason: "stop", usage: normalizedUsage({ inputTokens: estimateMessageTokens(request.messages), outputTokens: Math.ceil(text.length / 4) }), usageSource: "estimated" });
  }

  private safeWorkspace(requested?: string) {
    const target = path.resolve(requested || this.workspaceRoot); const relative = path.relative(this.workspaceRoot, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new ProviderError({ provider: this.descriptor.id, code: "workspace_escape", message: "Antigravity workspace must stay inside ANTIGRAVITY_WORKSPACE_ROOT." });
    return target;
  }
}

function run(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnServerOwnedCli("antigravity-cli", executable, args, {
      cwd,
      env: childProcessEnvironment(),
      environment: process.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => {
      child.kill();
      const error = new Error("Antigravity CLI process was aborted.");
      error.name = "AbortError";
      finish(() => reject(error));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error("Antigravity CLI timed out.")));
    }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on("data", (chunk) => { stdout += String(chunk); }); child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => resolve({ code: code ?? 1, stdout, stderr })));
  });
}
