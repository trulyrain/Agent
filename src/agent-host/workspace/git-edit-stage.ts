import { createHash } from "node:crypto";

import { z } from "zod";

import { AgentHostError } from "../errors";
import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  artifactRelativePathSchema,
} from "./git-protocol";

export const GIT_EDIT_STAGE_ENDPOINT = "/internal/git/edit-stage";
export const GIT_EDIT_STAGE_CONTENT_TYPE =
  "application/vnd.ari.git-edit-stage+json";
export const GIT_EDIT_STAGE_MAX_BYTES = 4 * 1024 * 1024;

const identifier = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const editFileSchema = z
  .object({
    path: artifactRelativePathSchema,
    content: z.string().max(1024 * 1024),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.content.includes("\0") ||
      value.path
        .split("/")
        .some((segment) => segment.toLowerCase() === ".git")
    ) {
      context.addIssue({
        code: "custom",
        message: "The staged text file is not allowed.",
      });
    }
  });

export const gitEditStageParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifier,
    projectId: identifier,
    runId: identifier,
    taskId: identifier,
    files: z.array(editFileSchema).min(1).max(32),
  })
  .strict()
  .superRefine((value, context) => {
    const paths = new Set(value.files.map((file) => file.path));
    const byteCount = value.files.reduce(
      (total, file) =>
        total + Buffer.byteLength(file.content, "utf8"),
      0,
    );
    if (
      paths.size !== value.files.length ||
      byteCount > GIT_EDIT_STAGE_MAX_BYTES
    ) {
      context.addIssue({
        code: "custom",
        message: "The staged edit set is invalid.",
      });
    }
  });

export const gitEditStageResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    attemptId: identifier,
    editHash: z.string().regex(/^[a-f0-9]{64}$/u),
    fileCount: z.number().int().positive().max(32),
    totalByteCount: z
      .number()
      .int()
      .nonnegative()
      .max(GIT_EDIT_STAGE_MAX_BYTES),
    replayed: z.boolean(),
    expiresAtMs: z.number().int().positive().safe(),
  })
  .strict();

export type GitEditStageParams = z.infer<
  typeof gitEditStageParamsSchema
>;
export type GitEditStageResult = z.infer<
  typeof gitEditStageResultSchema
>;

export interface StagedGitTextFile {
  path: string;
  bytes: Buffer;
  sha256: string;
  byteCount: number;
}

interface Entry {
  identity: Omit<GitEditStageParams, "files">;
  files?: StagedGitTextFile[];
  editHash: string;
  totalByteCount: number;
  expiresAtMs: number;
}

export class GitEditStageRegistry {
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
      throw stageError("git_edit_stage_configuration_invalid", 500);
    }
  }

  stage(input: unknown): GitEditStageResult {
    const parsed = gitEditStageParamsSchema.parse(input);
    const files = parsed.files.map((file) => {
      const bytes = Buffer.from(file.content, "utf8");
      return {
        path: file.path,
        sha256: createHash("sha256")
          .update(bytes)
          .digest("hex"),
        byteCount: bytes.byteLength,
        bytes,
      };
    });
    const editHash = editSetHash(files);
    const totalByteCount = files.reduce(
      (total, file) => total + file.byteCount,
      0,
    );
    const now = this.clock();
    this.prune(now);
    const existing = this.#entries.get(parsed.attemptId);
    if (existing) {
      zeroFiles(files);
      if (
        !existing.files ||
        existing.editHash !== editHash ||
        existing.totalByteCount !== totalByteCount ||
        JSON.stringify(existing.identity) !==
          JSON.stringify(identity(parsed))
      ) {
        throw stageError("git_edit_stage_mismatch", 409);
      }
      return result(existing, true);
    }
    const entry: Entry = {
      identity: identity(parsed),
      files,
      editHash,
      totalByteCount,
      expiresAtMs: now + this.ttlMs,
    };
    this.#entries.set(parsed.attemptId, entry);
    return result(entry, false);
  }

  take(input: {
    attemptId: string;
    projectId: string;
    runId: string;
    taskId: string;
    editHash: string;
    fileCount: number;
    totalByteCount: number;
  }): { files: StagedGitTextFile[] } {
    this.prune(this.clock());
    const entry = this.#entries.get(input.attemptId);
    if (
      !entry?.files ||
      entry.identity.projectId !== input.projectId ||
      entry.identity.runId !== input.runId ||
      entry.identity.taskId !== input.taskId ||
      entry.editHash !== input.editHash ||
      entry.files.length !== input.fileCount ||
      entry.totalByteCount !== input.totalByteCount
    ) {
      throw stageError("git_edit_stage_unavailable", 503);
    }
    this.#entries.delete(input.attemptId);
    const files = entry.files;
    entry.files = undefined;
    return { files };
  }

  clear(): void {
    for (const entry of this.#entries.values()) {
      if (entry.files) zeroFiles(entry.files);
      entry.files = undefined;
    }
    this.#entries.clear();
  }

  private prune(now: number): void {
    for (const [attemptId, entry] of this.#entries) {
      if (entry.expiresAtMs > now) continue;
      if (entry.files) zeroFiles(entry.files);
      entry.files = undefined;
      this.#entries.delete(attemptId);
    }
  }
}

export function zeroStagedGitTextFiles(
  files: readonly StagedGitTextFile[],
): void {
  zeroFiles(files);
}

function identity(
  value: GitEditStageParams,
): Omit<GitEditStageParams, "files"> {
  return {
    protocolVersion: value.protocolVersion,
    attemptId: value.attemptId,
    projectId: value.projectId,
    runId: value.runId,
    taskId: value.taskId,
  };
}

function editSetHash(
  files: readonly StagedGitTextFile[],
): string {
  const canonical = files
    .map((file) => ({
      path: file.path,
      sha256: file.sha256,
      byteCount: file.byteCount,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

function result(
  entry: Entry,
  replayed: boolean,
): GitEditStageResult {
  return gitEditStageResultSchema.parse({
    schemaVersion: 1,
    attemptId: entry.identity.attemptId,
    editHash: entry.editHash,
    fileCount: entry.files?.length ?? 0,
    totalByteCount: entry.totalByteCount,
    replayed,
    expiresAtMs: entry.expiresAtMs,
  });
}

function zeroFiles(
  files: readonly StagedGitTextFile[],
): void {
  for (const file of files) file.bytes.fill(0);
}

function stageError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The private Git edit stage was rejected.",
    status,
  );
}
