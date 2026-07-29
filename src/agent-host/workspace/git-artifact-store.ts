import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { AgentHostError } from "../errors";
import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  artifactKindSchema,
  artifactRelativePathSchema,
  artifactRecordSchema,
  type ArtifactRecord,
} from "./git-protocol";
import { ManagedWorktreeClaim } from "./git-worktree-manager";

const CHUNK_BYTES = 64 * 1024;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export class GitArtifactStore {
  readonly #root: string;

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw artifactError("artifact_root_invalid");
    mkdirSync(root, { recursive: true });
    this.#root = realpathSync(root);
    const metadata = lstatSync(this.#root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw artifactError("artifact_root_invalid");
    }
  }

  capture(input: {
    artifactId: string;
    projectId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    kind: ArtifactRecord["kind"];
    relativePath: string;
    mediaType: string;
    worktree: ManagedWorktreeClaim;
    timestamp: string;
  }): ArtifactRecord {
    for (const value of [
      input.artifactId,
      input.projectId,
      input.runId,
      input.taskId,
      input.attemptId,
    ]) {
      if (!IDENTIFIER.test(value)) {
        throw artifactError("artifact_provenance_invalid");
      }
    }
    artifactKindSchema.parse(input.kind);
    artifactRelativePathSchema.parse(input.relativePath);
    if (
      typeof input.mediaType !== "string" ||
      input.mediaType.trim().length < 3 ||
      input.mediaType.length > 160 ||
      Number.isNaN(Date.parse(input.timestamp))
    ) {
      throw artifactError("artifact_metadata_invalid");
    }
    const proof = input.worktree.peek();
    if (
      proof.attemptId !== input.attemptId ||
      !proof.canonicalWorktree
    ) {
      throw artifactError("artifact_provenance_invalid", 409);
    }
    const source = path.resolve(
      proof.canonicalWorktree,
      ...input.relativePath.split("/"),
    );
    assertInside(proof.canonicalWorktree, source);
    const sourceMetadata = lstatSync(source);
    if (
      !sourceMetadata.isFile() ||
      sourceMetadata.isSymbolicLink() ||
      sourceMetadata.size < 0 ||
      sourceMetadata.size > MAX_ARTIFACT_BYTES
    ) {
      throw artifactError("artifact_source_invalid");
    }
    const canonicalSource = realpathSync(source);
    assertInside(proof.canonicalWorktree, canonicalSource);
    const staged = path.join(
      this.#root,
      `.capture-${randomUUID()}.tmp`,
    );
    const identity = copyAndHash(canonicalSource, staged);
    const bucket = path.join(this.#root, identity.sha256.slice(0, 2));
    mkdirSync(bucket, { recursive: true });
    const target = path.join(bucket, identity.sha256);
    try {
      if (existsSync(target)) {
        const existing = stableIdentity(target);
        if (
          existing.sha256 !== identity.sha256 ||
          existing.byteCount !== identity.byteCount
        ) {
          throw artifactError("artifact_content_collision", 500);
        }
        unlinkSync(staged);
      } else {
        renameSync(staged, target);
      }
    } catch (error) {
      unlinkIfExists(staged);
      throw error;
    }
    return artifactRecordSchema.parse({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      artifactId: input.artifactId,
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      kind: input.kind,
      relativePath: input.relativePath,
      contentSha256: identity.sha256,
      byteCount: identity.byteCount,
      mediaType: input.mediaType.trim(),
      createdAt: input.timestamp,
    });
  }

  contentPath(contentSha256: string): string {
    if (!/^[a-f0-9]{64}$/u.test(contentSha256)) {
      throw artifactError("artifact_identity_invalid");
    }
    const candidate = path.join(
      this.#root,
      contentSha256.slice(0, 2),
      contentSha256,
    );
    const canonical = realpathSync(candidate);
    assertInside(this.#root, canonical);
    const identity = stableIdentity(canonical);
    if (identity.sha256 !== contentSha256) {
      throw artifactError("artifact_identity_invalid", 500);
    }
    return canonical;
  }
}

function copyAndHash(
  source: string,
  target: string,
): { sha256: string; byteCount: number } {
  const sourceDescriptor = openSync(source, "r");
  let targetDescriptor: number | undefined;
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const hash = createHash("sha256");
  let byteCount = 0;
  try {
    targetDescriptor = openSync(
      target,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    for (;;) {
      const count = readSync(
        sourceDescriptor,
        buffer,
        0,
        buffer.length,
        null,
      );
      if (count === 0) break;
      byteCount += count;
      if (byteCount > MAX_ARTIFACT_BYTES) {
        throw artifactError("artifact_source_invalid");
      }
      hash.update(buffer.subarray(0, count));
      let offset = 0;
      while (offset < count) {
        offset += writeSync(
          targetDescriptor,
          buffer,
          offset,
          count - offset,
        );
      }
    }
    fsyncSync(targetDescriptor);
  } finally {
    buffer.fill(0);
    closeSync(sourceDescriptor);
    if (targetDescriptor !== undefined) closeSync(targetDescriptor);
  }
  const result = { sha256: hash.digest("hex"), byteCount };
  const staged = stableIdentity(target);
  if (
    staged.sha256 !== result.sha256 ||
    staged.byteCount !== result.byteCount
  ) {
    unlinkIfExists(target);
    throw artifactError("artifact_copy_invalid", 500);
  }
  return result;
}

function stableIdentity(
  candidate: string,
): { sha256: string; byteCount: number } {
  const before = statSync(candidate, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 0n) {
    throw artifactError("artifact_identity_invalid");
  }
  const descriptor = openSync(candidate, "r");
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const hash = createHash("sha256");
  let byteCount = 0;
  try {
    for (;;) {
      const count = readSync(
        descriptor,
        buffer,
        0,
        buffer.length,
        null,
      );
      if (count === 0) break;
      byteCount += count;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    buffer.fill(0);
    closeSync(descriptor);
  }
  const after = statSync(candidate, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    BigInt(byteCount) !== after.size
  ) {
    throw artifactError("artifact_identity_invalid");
  }
  return { sha256: hash.digest("hex"), byteCount };
}

function assertInside(parent: string, candidate: string): void {
  const relative = path.relative(parent, candidate);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw artifactError("artifact_path_invalid");
  }
}

function unlinkIfExists(candidate: string): void {
  try {
    unlinkSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function artifactError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The Git artifact operation was rejected.",
    status,
  );
}
