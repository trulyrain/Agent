import { z } from "zod";

import type { CliConnectionKind } from "@/core/provider-manifests";
import type { ReasoningEffort } from "@/core/types";
import { spawnServerOwnedCli } from "../cli/server-owned-cli";
import { childProcessEnvironment, redactText } from "../security";
import { readProviderEnvironment } from "../providers/env";
import { isReasoningEffort, reasoningEffortsForModel } from "../providers/reasoning";
import {
  classifyNonChatModel,
  type NonChatModelCategory,
} from "./model-qualification";
import { validateProviderUrl } from "./service";

export { classifyNonChatModel, isLikelyChatModel } from "./model-qualification";

export const connectionDiscoverySchema = z.discriminatedUnion("surface", [
  z.object({
    surface: z.literal("api"),
    kind: z.enum(["openai-compatible", "openai-api", "gemini-api", "anthropic-api"]),
    baseUrl: z.string().trim().min(1).max(2_048),
    providerId: z.string().trim().min(1).max(200),
  }).strict(),
  z.object({
    surface: z.literal("cli"),
    kind: z.enum(["codex-cli", "gemini-cli", "claude-code-cli", "antigravity-cli"]),
  }).strict(),
]);

export interface DiscoveredConnectionModel {
  modelId: string;
  displayName: string;
  reasoningEfforts: ReasoningEffort[];
  capabilities: Array<"chat" | "json" | "tools" | "vision" | "streaming">;
  reasoningSource: "provider" | "verified-catalog" | "provider-default";
}

export interface ExcludedConnectionModel {
  modelId: string;
  category: NonChatModelCategory;
  detail: string;
}

export interface ConnectionDiscoveryResult {
  status: "ready" | "unavailable";
  detail: string;
  models: DiscoveredConnectionModel[];
  excludedModels: ExcludedConnectionModel[];
  version?: string;
  modelDiscovery: "provider" | "verified-catalog" | "unavailable";
  setup: {
    runtime: SetupCheck;
    authentication: SetupCheck;
    catalog: SetupCheck;
  };
}

export interface SetupCheck {
  status: "ready" | "action-required" | "not-applicable" | "not-verified";
  detail: string;
}

export async function discoverApiConnection(input: {
  kind: "openai-compatible" | "openai-api" | "gemini-api" | "anthropic-api";
  baseUrl: string;
  credential?: string;
  fetchImpl?: typeof fetch;
}): Promise<ConnectionDiscoveryResult> {
  const baseUrl = validateProviderUrl(input.kind, input.baseUrl);
  if (input.kind !== "openai-compatible" && !input.credential) {
    return unavailable("인증 정보가 필요합니다.", apiSetup("action-required", "not-verified"));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const url = new URL(modelPath(input.kind, baseUrl), ensureTrailingSlash(baseUrl));
    const response = await (input.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers: headers(input.kind, input.credential),
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      const authentication = response.status === 401 || response.status === 403
        ? "action-required"
        : "not-verified";
      return unavailable(
        `인증 또는 모델 조회가 HTTP ${response.status}로 실패했습니다.`,
        apiSetup(authentication, "not-verified"),
      );
    }
    const body = await readJsonBody(response) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const ids = input.kind === "gemini-api"
      ? (body.models ?? [])
        .filter((item) => !item.supportedGenerationMethods || item.supportedGenerationMethods.includes("generateContent"))
        .map((item) => item.name?.replace(/^models\//, ""))
      : (body.data ?? []).map((item) => item.id);
    const catalogIds = [...new Set(ids.filter((item): item is string => Boolean(item?.trim())))].slice(0, 500);
    const classified = catalogIds.map((modelId) => ({
      modelId,
      exclusion: classifyNonChatModel(input.kind, modelId),
    }));
    const uniqueIds = classified.filter((item) => !item.exclusion).map((item) => item.modelId);
    const excludedModels = classified.flatMap((item) => item.exclusion
      ? [{ modelId: item.modelId, ...item.exclusion }]
      : []);
    const source = input.kind === "openai-api" ? "openai" : input.kind;
    return {
      status: "ready",
      detail: discoveryDetail(uniqueIds.length, excludedModels.length),
      models: uniqueIds.map((modelId) => ({
        modelId,
        displayName: modelId,
        reasoningEfforts: [...reasoningEffortsForModel(source, modelId)],
        capabilities: input.kind === "openai-compatible" ? ["chat"] : ["chat", "json"],
        reasoningSource: input.kind === "openai-api" ? "verified-catalog" : "provider-default",
      })),
      excludedModels,
      modelDiscovery: "provider",
      setup: apiSetup("ready", uniqueIds.length ? "ready" : "not-verified"),
    };
  } catch (error) {
    return unavailable(
      error instanceof Error && error.name === "AbortError"
        ? "연결 점검 시간이 초과되었습니다."
        : "인증 또는 모델 조회에 실패했습니다.",
      apiSetup("not-verified", "not-verified"),
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverCliConnection(
  kind: "codex-cli" | "gemini-cli" | "claude-code-cli" | "antigravity-cli",
  environment: Readonly<Record<string, string | undefined>> = process.env,
  runner: CommandRunner = runCommand,
): Promise<ConnectionDiscoveryResult> {
  try {
    return await discoverCliConnectionInternal(kind, environment, runner);
  } catch (error) {
    const missing = isMissingExecutable(error);
    return unavailable(
      missing
        ? "서버 PC에서 CLI 실행 파일을 찾지 못했습니다. 공식 설치 방법으로 설치한 뒤 다시 확인하세요."
        : redactText(error instanceof Error ? error.message : "CLI 연결 점검에 실패했습니다.").slice(0, 300),
      cliSetup(missing ? "action-required" : "not-verified", "not-verified", "not-verified"),
    );
  }
}

async function discoverCliConnectionInternal(
  kind: "codex-cli" | "gemini-cli" | "claude-code-cli" | "antigravity-cli",
  environment: Readonly<Record<string, string | undefined>>,
  runner: CommandRunner,
): Promise<ConnectionDiscoveryResult> {
  const config = readProviderEnvironment(environment);
  const executable = kind === "codex-cli"
    ? config.codex.executable
    : kind === "antigravity-cli"
      ? config.antigravity.executable
      : kind === "gemini-cli"
        ? environment.GEMINI_CLI_EXECUTABLE?.trim() || "gemini"
        : environment.CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
  const versionResult = await runner(kind, executable, ["--version"], 10_000, environment);
  if (versionResult.code !== 0) {
    return unavailable(
      safeFailure(versionResult.stderr, "서버 PC에서 CLI 설치 상태를 확인하지 못했습니다."),
      cliSetup("action-required", "not-verified", "not-verified"),
    );
  }
  const version = firstLine(versionResult.stdout || versionResult.stderr);

  if (kind === "codex-cli") {
    const auth = await runner(kind, executable, ["login", "status"], 10_000, environment);
    if (auth.code !== 0) {
      return unavailable(
        "Codex CLI 로그인이 필요합니다. 서버 터미널에서 codex login을 실행하세요.",
        cliSetup("ready", "action-required", "not-verified"),
        version,
      );
    }
    const result = await runner(kind, executable, ["debug", "models"], 20_000, environment);
    if (result.code !== 0) {
      return unavailable(
        safeFailure(result.stderr, "Codex 모델 catalog 조회에 실패했습니다."),
        cliSetup("ready", "ready", "not-verified"),
        version,
      );
    }
    try {
      const body = JSON.parse(result.stdout) as { models?: Array<{ slug?: string; display_name?: string; supported_reasoning_levels?: Array<{ effort?: string }> }> };
      const models = (body.models ?? []).flatMap((item) => {
        if (!item.slug?.trim()) return [];
        return [{
          modelId: item.slug,
          displayName: item.display_name?.trim() || item.slug,
          reasoningEfforts: (item.supported_reasoning_levels ?? []).map((level) => level.effort).filter((effort): effort is ReasoningEffort => Boolean(effort && isReasoningEffort(effort))),
          capabilities: ["chat", "json", "tools"] as Array<"chat" | "json" | "tools">,
          reasoningSource: "provider" as const,
        }];
      });
      return {
        status: "ready",
        detail: `${models.length}개 Codex 모델과 추론 강도를 조회했습니다.`,
        models,
        excludedModels: [],
        version,
        modelDiscovery: "provider",
        setup: cliSetup("ready", "ready", models.length ? "ready" : "not-verified"),
      };
    } catch {
      return unavailable(
        "Codex 모델 catalog 응답을 해석하지 못했습니다.",
        cliSetup("ready", "ready", "not-verified"),
        version,
      );
    }
  }

  if (kind === "antigravity-cli") {
    const result = await runner(kind, executable, ["models"], 15_000, environment);
    if (result.code !== 0) {
      return unavailable(
        safeFailure(result.stderr, "Antigravity 로그인 또는 모델 조회에 실패했습니다."),
        cliSetup("ready", "action-required", "not-verified"),
        version,
      );
    }
    const models = result.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).map((modelId) => ({ modelId, displayName: modelId, reasoningEfforts: [], capabilities: ["chat", "tools"] as Array<"chat" | "tools">, reasoningSource: "provider-default" as const }));
    return {
      status: "ready",
      detail: `${models.length}개 Antigravity 모델을 조회했습니다.`,
      models,
      excludedModels: [],
      version,
      modelDiscovery: "provider",
      setup: cliSetup("ready", "ready", models.length ? "ready" : "not-verified"),
    };
  }

  if (kind === "claude-code-cli") {
    const auth = await runner(kind, executable, ["auth", "status"], 10_000, environment);
    if (auth.code !== 0) {
      return unavailable(
        "Claude Code 로그인이 필요합니다. 서버 터미널에서 claude auth login을 실행하세요.",
        cliSetup("ready", "action-required", "not-verified"),
        version,
      );
    }
  }
  const configured = (kind === "gemini-cli" ? environment.GEMINI_CLI_MODELS : environment.CLAUDE_CODE_MODELS)
    ?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  return {
    status: "ready",
    version,
    detail: configured.length
      ? "CLI 연결을 확인했고 서버의 검증된 모델 catalog를 불러왔습니다."
      : "CLI 연결을 확인했습니다. 이 CLI는 비대화형 모델 catalog 명령을 제공하지 않아 모델을 자동 조회할 수 없습니다.",
    models: configured.map((modelId) => ({ modelId, displayName: modelId, reasoningEfforts: [], capabilities: ["chat", "tools"], reasoningSource: "provider-default" })),
    excludedModels: [],
    modelDiscovery: configured.length ? "verified-catalog" : "unavailable",
    setup: cliSetup(
      "ready",
      kind === "claude-code-cli" ? "ready" : "not-verified",
      configured.length ? "ready" : "not-verified",
    ),
  };
}

export interface CommandResult { code: number; stdout: string; stderr: string }
export type CommandRunner = (kind: CliConnectionKind, executable: string, args: string[], timeoutMs: number, environment: Readonly<Record<string, string | undefined>>) => Promise<CommandResult>;

function runCommand(kind: CliConnectionKind, executable: string, args: string[], timeoutMs: number, environment: Readonly<Record<string, string | undefined>>): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawnServerOwnedCli(kind, executable, args, {
      env: childProcessEnvironment(environment),
      environment,
    });
    let stdout = ""; let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("CLI 연결 점검 시간이 초과되었습니다.")); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < 2_000_000) stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 32_768) stderr += chunk.toString("utf8"); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

function modelPath(kind: "openai-compatible" | "openai-api" | "gemini-api" | "anthropic-api", baseUrl: string) {
  if (kind === "openai-compatible" && !/\/v\d+(?:beta)?\/?$/i.test(new URL(baseUrl).pathname)) return "v1/models";
  return "models";
}
function ensureTrailingSlash(value: string) { return value.endsWith("/") ? value : `${value}/`; }
function headers(kind: string, credential?: string): Record<string, string> {
  if (kind === "gemini-api") return { "x-goog-api-key": credential ?? "" };
  if (kind === "anthropic-api") return { "x-api-key": credential ?? "", "anthropic-version": "2023-06-01" };
  return credential ? { authorization: `Bearer ${credential}` } : {};
}
function unavailable(
  detail: string,
  setup: ConnectionDiscoveryResult["setup"] = cliSetup("not-verified", "not-verified", "not-verified"),
  version?: string,
): ConnectionDiscoveryResult {
  return {
    status: "unavailable",
    detail,
    models: [],
    excludedModels: [],
    modelDiscovery: "unavailable",
    setup,
    ...(version ? { version } : {}),
  };
}
function apiSetup(
  authentication: SetupCheck["status"],
  catalog: SetupCheck["status"],
): ConnectionDiscoveryResult["setup"] {
  return {
    runtime: { status: "not-applicable", detail: "별도 CLI 패키지가 필요하지 않습니다." },
    authentication: { status: authentication, detail: setupDetail("authentication", authentication) },
    catalog: { status: catalog, detail: setupDetail("catalog", catalog) },
  };
}
function cliSetup(
  runtime: SetupCheck["status"],
  authentication: SetupCheck["status"],
  catalog: SetupCheck["status"],
): ConnectionDiscoveryResult["setup"] {
  return {
    runtime: { status: runtime, detail: setupDetail("runtime", runtime) },
    authentication: { status: authentication, detail: setupDetail("authentication", authentication) },
    catalog: { status: catalog, detail: setupDetail("catalog", catalog) },
  };
}
function setupDetail(
  stage: "runtime" | "authentication" | "catalog",
  status: SetupCheck["status"],
): string {
  if (status === "ready") return stage === "runtime" ? "서버 PC에서 실행 파일을 확인했습니다." : stage === "authentication" ? "공급자 인증 상태를 확인했습니다." : "모델 catalog를 확인했습니다.";
  if (status === "action-required") return stage === "runtime" ? "서버 PC에 설치가 필요합니다." : "사용자 작업이 필요합니다.";
  if (status === "not-applicable") return "이 연결에는 해당 단계가 없습니다.";
  return "아직 확인되지 않았습니다.";
}
function isMissingExecutable(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT");
}
function safeFailure(value: string, fallback: string) { return redactText(firstLine(value) || fallback).slice(0, 300); }
function firstLine(value: string) { return value.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? ""; }
function discoveryDetail(chatModels: number, excludedModels: number) {
  if (!chatModels && !excludedModels) {
    return "인증은 성공했지만 공급자가 모델 목록을 반환하지 않았습니다.";
  }
  if (!chatModels) {
    return `모델 ${excludedModels}개를 조회했지만 현재 Chat에 사용할 수 있는 모델이 없습니다.`;
  }
  return excludedModels
    ? `Chat 후보 ${chatModels}개를 조회했고 비대화형 모델 ${excludedModels}개를 제외했습니다.`
    : `${chatModels}개 Chat 후보 모델을 조회했습니다.`;
}
async function readJsonBody(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 2_000_000) throw new Error("모델 catalog 응답이 허용 크기를 초과했습니다.");
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 2_000_000) throw new Error("모델 catalog 응답이 허용 크기를 초과했습니다.");
  return JSON.parse(text);
}
