import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { AgentHostError } from "../errors";
import {
  forgeWriteActionSchema,
  type ExecutableForgeWriteAction,
} from "./forge-write-contract";

export const GIT_PUSH_STAGE_ENDPOINT = "/internal/forge/git-push-stage";
export const GIT_PUSH_STAGE_CONTENT_TYPE =
  "application/vnd.ari.forge-git-push-stage+json";
export const GIT_PUSH_STAGE_MAX_BYTES = 64 * 1024;

export type ForgePushAction = Extract<
  ExecutableForgeWriteAction,
  { kind: "push" }
>;

const forgePushActionSchema =
  forgeWriteActionSchema.transform<ForgePushAction>((action, context) => {
    if (action.kind !== "push") {
      context.addIssue({
        code: "custom",
        message: "Only a Forge push action can be staged.",
      });
      return z.NEVER;
    }
    return action;
  });

export const gitPushStageParamsSchema = z
  .object({
    protocolVersion: z.literal(1),
    actionId: z.string().min(1).max(500),
    projectId: z.string().min(1).max(200),
    runId: z.string().min(1).max(200),
    connectionId: z.string().min(1).max(200),
    connectionRevision: z.number().int().positive().safe(),
    forgeKind: z.enum(["github", "gitlab"]),
    action: forgePushActionSchema,
    repositoryPath: z.string().min(3).max(32 * 1024),
  })
  .strict();

export const gitPushStageResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    actionId: z.string().min(1).max(500),
    canonicalRepositoryHash: z.string().regex(/^[a-f0-9]{64}$/u),
    canonicalRepositoryByteCount: z.number().int().positive().max(32 * 1024),
    replayed: z.boolean(),
    expiresAtMs: z.number().int().positive().safe(),
  })
  .strict();

export type GitPushStageParams = z.infer<
  typeof gitPushStageParamsSchema
>;
export type GitPushStageResult = z.infer<
  typeof gitPushStageResultSchema
>;

export interface GitPushStageIdentity {
  actionId: string;
  projectId: string;
  runId: string;
  connectionId: string;
  connectionRevision: number;
  forgeKind: "github" | "gitlab";
  action: ForgePushAction;
}

interface GitPushStageEntry extends GitPushStageIdentity {
  canonicalRepository?: string;
  canonicalRepositoryHash: string;
  canonicalRepositoryByteCount: number;
  expiresAtMs: number;
}

/**
 * Short-lived, process-memory-only bridge from an authenticated Web-side
 * canonical repository claim to one exact Host Forge push action.
 *
 * The absolute path is never written to SQLite or returned by the stage
 * endpoint. Restart clears every entry, forcing the caller to re-attest and
 * re-stage before retrying a push.
 */
export class GitPushStageRegistry {
  readonly #entries = new Map<string, GitPushStageEntry>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly ttlMs = 30_000,
  ) {
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1 ||
      ttlMs > 60_000
    ) {
      throw stageError("forge_git_push_stage_configuration_invalid", 500);
    }
  }

  async stage(input: unknown): Promise<z.infer<typeof gitPushStageResultSchema>> {
    const parsed = gitPushStageParamsSchema.parse(input);
    if (parsed.action.kind !== "push" || !path.isAbsolute(parsed.repositoryPath)) {
      throw stageError("forge_git_push_stage_invalid");
    }
    const canonicalRepository = await realpath(parsed.repositoryPath);
    const info = await stat(canonicalRepository);
    if (!info.isDirectory()) {
      throw stageError("forge_git_push_stage_invalid");
    }
    const pathBytes = Buffer.from(canonicalRepository, "utf8");
    const canonicalRepositoryHash = createHash("sha256")
      .update(pathBytes)
      .digest("hex");
    const canonicalRepositoryByteCount = pathBytes.byteLength;
    pathBytes.fill(0);
    const now = this.clock();
    this.prune(now);
    const identity: GitPushStageIdentity = {
      actionId: parsed.actionId,
      projectId: parsed.projectId,
      runId: parsed.runId,
      connectionId: parsed.connectionId,
      connectionRevision: parsed.connectionRevision,
      forgeKind: parsed.forgeKind,
      action: parsed.action,
    };
    const existing = this.#entries.get(parsed.actionId);
    if (existing) {
      if (
        !existing.canonicalRepository ||
        !samePath(existing.canonicalRepository, canonicalRepository) ||
        !sameIdentity(existing, identity) ||
        existing.canonicalRepositoryHash !== canonicalRepositoryHash
      ) {
        throw stageError("forge_git_push_stage_mismatch", 409);
      }
      return result(existing, true);
    }
    const entry: GitPushStageEntry = {
      ...identity,
      canonicalRepository,
      canonicalRepositoryHash,
      canonicalRepositoryByteCount,
      expiresAtMs: now + this.ttlMs,
    };
    this.#entries.set(entry.actionId, entry);
    return result(entry, false);
  }

  take(identity: GitPushStageIdentity): { canonicalRepository: string } {
    this.prune(this.clock());
    const entry = this.#entries.get(identity.actionId);
    if (
      !entry?.canonicalRepository ||
      !sameIdentity(entry, identity)
    ) {
      throw stageError("forge_git_push_stage_unavailable", 503);
    }
    this.#entries.delete(identity.actionId);
    const canonicalRepository = entry.canonicalRepository;
    entry.canonicalRepository = undefined;
    return { canonicalRepository };
  }

  clear(): void {
    for (const entry of this.#entries.values()) {
      entry.canonicalRepository = undefined;
    }
    this.#entries.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAtMs > now) continue;
      entry.canonicalRepository = undefined;
      this.#entries.delete(key);
    }
  }
}

function result(entry: GitPushStageEntry, replayed: boolean) {
  return gitPushStageResultSchema.parse({
    schemaVersion: 1,
    actionId: entry.actionId,
    canonicalRepositoryHash: entry.canonicalRepositoryHash,
    canonicalRepositoryByteCount: entry.canonicalRepositoryByteCount,
    replayed,
    expiresAtMs: entry.expiresAtMs,
  });
}

function sameIdentity(
  left: GitPushStageIdentity,
  right: GitPushStageIdentity,
): boolean {
  return (
    left.actionId === right.actionId &&
    left.projectId === right.projectId &&
    left.runId === right.runId &&
    left.connectionId === right.connectionId &&
    left.connectionRevision === right.connectionRevision &&
    left.forgeKind === right.forgeKind &&
    JSON.stringify(left.action) === JSON.stringify(right.action)
  );
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function stageError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The private Forge Git push stage was rejected.",
    status,
  );
}
