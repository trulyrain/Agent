import { spawn } from "node:child_process";
import path from "node:path";

import { childProcessEnvironment, redactText } from "../security";
import { reasoningEffortsForModels } from "./reasoning";
import type { ProviderEnvironment } from "./types";
import {
  type CompleteRequest,
  type ModelProvider,
  type ModelUsage,
  type ProviderDescriptor,
  ProviderError,
  type ProviderReadiness,
} from "./types";
import {
  estimateMessageTokens,
  makeResponse,
  normalizedUsage,
} from "./utils";

const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const SAFE_MODEL = /^[a-zA-Z0-9._:/-]+$/;

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CodexCliProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["codex"];
  private readonly workspaceRoot: string;

  constructor(config: ProviderEnvironment["codex"]) {
    this.config = config;
    this.workspaceRoot = path.resolve(config.workspaceRoot);
    this.descriptor = {
      id: "codex",
      label: "Codex CLI specialist",
      model: config.model || config.models[0] || "codex-default",
      remote: true,
      costClass: 1,
      maxSensitivity: config.maxSensitivity,
      capabilities: new Set(["text", "json", "workspace"]),
      roles: new Set(["main", "coder", "verifier"]),
      qualityByRole: {
        main: 88,
        coder: 100,
        verifier: 94,
      },
      reasoningEfforts: reasoningEffortsForModels("codex", config.models),
    };
  }

  async readiness(options: { probe?: boolean } = {}): Promise<ProviderReadiness> {
    if (!this.config.enabled) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: "CODEX_WORKER_ENABLED is false.",
      };
    }
    if (!this.config.executable || !this.config.workspaceRoot) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: "CODEX_EXECUTABLE and CODEX_WORKSPACE_ROOT are required.",
      };
    }
    if (!options.probe) {
      return {
        id: this.descriptor.id,
        configured: true,
        ready: true,
        models: this.config.models.length ? this.config.models : [this.descriptor.model],
      };
    }
    try {
      const result = await runProcess({
        executable: this.config.executable,
        args: ["--version"],
        cwd: this.workspaceRoot,
        timeoutMs: 10_000,
      });
      return {
        id: this.descriptor.id,
        configured: true,
        ready: result.code === 0,
        reason:
          result.code === 0
            ? undefined
            : `Codex exited with code ${result.code}: ${redactText(result.stderr).slice(0, 300)}`,
        models: this.config.models.length ? this.config.models : [this.descriptor.model],
      };
    } catch (error) {
      return {
        id: this.descriptor.id,
        configured: true,
        ready: false,
        reason: error instanceof Error ? error.message : "Codex probe failed.",
      };
    }
  }

  async complete(request: CompleteRequest) {
    if (request.role !== "main" && request.role !== "coder" && request.role !== "verifier") {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "unsupported_role",
        message: `Codex CLI supports Chat, coder, and verifier roles, not '${request.role}'.`,
      });
    }
    const cwd = this.safeWorkspace(request.workspaceDir);
    const model =
      request.model && request.model !== "codex-default"
        ? request.model
        : this.config.model;
    const reasoningEffort = request.reasoningEffort === "auto" ? undefined : request.reasoningEffort;
    if (model && !SAFE_MODEL.test(model)) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "invalid_model",
        message: "CODEX_WORKER_MODEL contains unsupported characters.",
      });
    }
    if (reasoningEffort && !reasoningEffortsForModels("codex", [model ?? this.descriptor.model])?.[model ?? this.descriptor.model]?.includes(reasoningEffort)) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "unsupported_reasoning_effort",
        message: "The selected reasoning level is not available for this Codex model.",
      });
    }

    const prompt = codexPrompt(request);
    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--color",
      "never",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-C",
      cwd,
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["-c", `model_reasoning_effort=${reasoningEffort}`] : []),
      prompt,
    ];
    let result: ProcessResult;
    try {
      result = await runProcess({
        executable: this.config.executable,
        args,
        cwd,
        timeoutMs: this.config.timeoutMs,
        signal: request.signal,
      });
    } catch (cause) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "process_error",
        message: "Codex CLI could not be started or was interrupted.",
        retryable: true,
        cause,
      });
    }
    if (result.code !== 0) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "codex_failed",
        message: `Codex CLI exited with code ${result.code}: ${redactText(result.stderr).slice(0, 500)}`,
        retryable: result.code !== 2,
      });
    }

    const parsed = parseCodexJsonLines(result.stdout);
    if (!parsed.text) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "empty_response",
        message: "Codex CLI completed without a final agent message.",
        retryable: true,
      });
    }
    const usage = parsed.usage ??
      normalizedUsage({
        inputTokens: estimateMessageTokens(request.messages),
        outputTokens: Math.ceil(parsed.text.length / 4),
      });
    return makeResponse({
      id: parsed.id,
      provider: this.descriptor.id,
      model: model || this.descriptor.model,
      text: parsed.text,
      finishReason: "stop",
      usage,
      usageSource: parsed.usage ? "cli_reported" : "estimated",
    });
  }

  private safeWorkspace(requested?: string): string {
    const target = path.resolve(requested || this.workspaceRoot);
    const relative = path.relative(this.workspaceRoot, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "workspace_escape",
        message: "Codex workspace must stay inside CODEX_WORKSPACE_ROOT.",
      });
    }
    if (/[\r\n\0]/.test(target)) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "invalid_workspace",
        message: "Codex workspace path contains invalid characters.",
      });
    }
    return target;
  }
}

function codexPrompt(request: CompleteRequest): string {
  const transcript = request.messages
    .map((message) => `[${message.role}]\n${message.content}`)
    .join("\n\n");
  return [
    `You are Ari's ${request.role} specialist working inside the provided workspace.`,
    "Stay within the requested task. Never seek or reveal secrets.",
    "This run is read-only. Do not modify files, execute side-effecting actions, or claim that you did.",
    request.responseFormat === "json"
      ? "Return the final answer as valid JSON only."
      : "Return a concise final answer with completed work and verification.",
    "Conversation:",
    transcript,
  ].join("\n\n");
}

function parseCodexJsonLines(stdout: string): {
  id?: string;
  text: string;
  usage?: ModelUsage;
} {
  let id: string | undefined;
  let text = "";
  let usage: ModelUsage | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof event.thread_id === "string") id = event.thread_id;
    const item = isRecord(event.item) ? event.item : undefined;
    if (
      event.type === "item.completed" &&
      item?.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      text = item.text;
    }
    if (event.type === "turn.completed" && isRecord(event.usage)) {
      const rawUsage = event.usage;
      usage = normalizedUsage({
        inputTokens: numberValue(rawUsage.input_tokens),
        outputTokens: numberValue(rawUsage.output_tokens),
        totalTokens: numberValue(rawUsage.total_tokens),
      });
    }
  }
  return { id, text, usage };
}

function runProcess(options: {
  executable: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  input?: string;
  signal?: AbortSignal;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const windowsWrapper = process.platform === "win32";
    const command = windowsWrapper ? "powershell.exe" : options.executable;
    const args = windowsWrapper
      ? [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$a=ConvertFrom-Json $env:ARI_CODEX_ARGS; & $env:ARI_CODEX_EXE @a; exit $LASTEXITCODE",
        ]
      : options.args;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: windowsWrapper
        ? childProcessEnvironment(process.env, {
            ARI_CODEX_EXE: options.executable,
            ARI_CODEX_ARGS: JSON.stringify(options.args),
          })
        : childProcessEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => {
      child.kill();
      finish(() => reject(new Error("Codex process was aborted.")));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error("Codex process timed out.")));
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => finish(() => reject(error)));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > MAX_CAPTURE_BYTES) abort();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (Buffer.byteLength(stderr) > MAX_CAPTURE_BYTES) abort();
    });
    child.on("close", (code) =>
      finish(() => resolve({ code: code ?? -1, stdout, stderr })),
    );
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
