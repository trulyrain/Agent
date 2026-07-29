import { createHash } from "node:crypto";
import path from "node:path";
import { realpath } from "node:fs/promises";

import { z } from "zod";

import { AgentHostError } from "../errors";
import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  repositoryRegisterParamsSchema,
} from "./git-protocol";

export const GIT_REPOSITORY_STAGE_ENDPOINT =
  "/internal/git/repository-stage";
export const GIT_REPOSITORY_STAGE_CONTENT_TYPE =
  "application/vnd.ari.git-repository-stage+json";
export const GIT_REPOSITORY_STAGE_MAX_BYTES = 64 * 1024;

export const gitRepositoryStageParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    registration: repositoryRegisterParamsSchema,
    repositoryPath: z.string().min(3).max(32 * 1024),
  })
  .strict();

export const gitRepositoryStageResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    repositoryId: z.string().min(1).max(200),
    revision: z.number().int().positive().safe(),
    canonicalRepositoryHash: z.string().regex(/^[a-f0-9]{64}$/u),
    canonicalRepositoryByteCount: z.number().int().positive().max(32 * 1024),
    replayed: z.boolean(),
    expiresAtMs: z.number().int().positive().safe(),
  })
  .strict();

export type GitRepositoryStageParams = z.infer<
  typeof gitRepositoryStageParamsSchema
>;
export type GitRepositoryStageResult = z.infer<
  typeof gitRepositoryStageResultSchema
>;

interface Entry {
  registration: GitRepositoryStageParams["registration"];
  revision: number;
  canonicalPath?: string;
  canonicalRepositoryHash: string;
  canonicalRepositoryByteCount: number;
  expiresAtMs: number;
}

export class GitRepositoryStageRegistry {
  readonly #entries = new Map<string, Entry>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly ttlMs = 30_000,
  ) {
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1 ||
      ttlMs > 60_000
    ) {
      throw stageError("git_stage_configuration_invalid", 500);
    }
  }

  async stage(input: unknown): Promise<GitRepositoryStageResult> {
    const parsed = gitRepositoryStageParamsSchema.parse(input);
    if (!path.isAbsolute(parsed.repositoryPath)) {
      throw stageError("git_stage_path_invalid");
    }
    const canonicalPath = await realpath(parsed.repositoryPath);
    const bytes = Buffer.from(canonicalPath, "utf8");
    const canonicalRepositoryHash = createHash("sha256")
      .update(bytes)
      .digest("hex");
    const canonicalRepositoryByteCount = bytes.byteLength;
    bytes.fill(0);
    const now = this.clock();
    this.prune(now);
    const key = stageKey(
      parsed.registration.repositoryId,
      parsed.registration.repositoryRevision,
    );
    const existing = this.#entries.get(key);
    if (existing) {
      if (
        !existing.canonicalPath ||
        !samePath(existing.canonicalPath, canonicalPath) ||
        JSON.stringify(existing.registration) !==
          JSON.stringify(parsed.registration) ||
        existing.canonicalRepositoryHash !== canonicalRepositoryHash
      ) {
        throw stageError("git_stage_mismatch", 409);
      }
      return result(existing, true);
    }
    const entry: Entry = {
      registration: parsed.registration,
      revision: parsed.registration.repositoryRevision,
      canonicalPath,
      canonicalRepositoryHash,
      canonicalRepositoryByteCount,
      expiresAtMs: now + this.ttlMs,
    };
    this.#entries.set(key, entry);
    return result(entry, false);
  }

  take(repositoryId: string, revision: number): {
    registration: GitRepositoryStageParams["registration"];
    canonicalPath: string;
  } {
    this.prune(this.clock());
    const key = stageKey(repositoryId, revision);
    const entry = this.#entries.get(key);
    if (!entry?.canonicalPath) {
      throw stageError("git_stage_unavailable", 503);
    }
    this.#entries.delete(key);
    const canonicalPath = entry.canonicalPath;
    entry.canonicalPath = undefined;
    return { registration: entry.registration, canonicalPath };
  }

  clear(): void {
    for (const entry of this.#entries.values()) {
      entry.canonicalPath = undefined;
    }
    this.#entries.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAtMs > now) continue;
      entry.canonicalPath = undefined;
      this.#entries.delete(key);
    }
  }
}

function result(
  entry: Entry,
  replayed: boolean,
): GitRepositoryStageResult {
  return gitRepositoryStageResultSchema.parse({
    schemaVersion: 1,
    repositoryId: entry.registration.repositoryId,
    revision: entry.revision,
    canonicalRepositoryHash: entry.canonicalRepositoryHash,
    canonicalRepositoryByteCount: entry.canonicalRepositoryByteCount,
    replayed,
    expiresAtMs: entry.expiresAtMs,
  });
}

function stageKey(repositoryId: string, revision: number): string {
  return `${repositoryId}:${revision}`;
}

function samePath(left: string, right: string): boolean {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  return process.platform === "win32"
    ? leftResolved.toLowerCase() === rightResolved.toLowerCase()
    : leftResolved === rightResolved;
}

function stageError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The private Git repository stage was rejected.",
    status,
  );
}
