import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { inspect } from "node:util";
import path from "node:path";

import { AgentHostError } from "../errors";
import {
  artifactRelativePathSchema,
  gitBranchNameSchema,
  type WorktreeAttemptRecord,
} from "./git-protocol";
import type { StagedGitTextFile } from "./git-edit-stage";
import {
  TrustedGitExecutor,
  type TrustedGitResult,
} from "./trusted-git-executor";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const MAX_DIFF_FILES = 10_000;
const MAX_PUBLIC_DIFF_FILES = 500;

export interface AttestedRepository {
  repositoryId: string;
  canonicalHash: string;
  canonicalByteCount: number;
  objectFormat: "sha1" | "sha256";
  defaultBranch: string;
  baseSha: string;
  remoteOriginHash?: string;
}

export interface CreateManagedWorktreeInput {
  repository: GitRepositoryClaim;
  attemptId: string;
  projectId: string;
  runId: string;
  taskId: string;
  expectedBaseSha: string;
  baseDriftPolicy: "stop" | "replan";
}

export interface CreatedManagedWorktree {
  record: {
    attemptId: string;
    branchName: string;
    relativeStorageRef: string;
    baseSha: string;
    headSha: string;
  };
  worktree: ManagedWorktreeClaim;
  replanRequired: boolean;
  currentBaseSha?: string;
}

interface RepositoryProof extends AttestedRepository {
  canonicalPath: string;
}

interface WorktreeProof {
  attemptId: string;
  repositoryId: string;
  canonicalRepository: string;
  canonicalWorktree: string;
  attemptsRoot: string;
  branchName: string;
}

export class GitRepositoryClaim {
  #proof: RepositoryProof | undefined;

  constructor(proof: RepositoryProof) {
    this.#proof = Object.freeze({ ...proof });
  }

  take(): RepositoryProof {
    const proof = this.#proof;
    if (!proof) throw worktreeError("git_repository_claim_consumed", 409);
    this.#proof = undefined;
    return proof;
  }

  peek(): RepositoryProof {
    const proof = this.#proof;
    if (!proof) throw worktreeError("git_repository_claim_consumed", 409);
    return proof;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "GitRepositoryClaim {}";
  }
}

export class ManagedWorktreeClaim {
  #proof: WorktreeProof | undefined;

  constructor(proof: WorktreeProof) {
    this.#proof = Object.freeze({ ...proof });
  }

  peek(): WorktreeProof {
    const proof = this.#proof;
    if (!proof) throw worktreeError("git_worktree_claim_consumed", 409);
    return proof;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "ManagedWorktreeClaim {}";
  }
}

/**
 * Host-only manager for repository attestation, isolated worktree creation
 * and conservative removal. Public records contain only relative references.
 */
export class GitWorktreeManager {
  readonly #executor: TrustedGitExecutor;
  readonly #managedRoot: string;
  readonly #attemptsRoot: string;

  private constructor(
    executor: TrustedGitExecutor,
    managedRoot: string,
    attemptsRoot: string,
  ) {
    this.#executor = executor;
    this.#managedRoot = managedRoot;
    this.#attemptsRoot = attemptsRoot;
  }

  static async create(input: {
    executor: TrustedGitExecutor;
    managedRoot: string;
  }): Promise<GitWorktreeManager> {
    if (
      !(input.executor instanceof TrustedGitExecutor) ||
      !path.isAbsolute(input.managedRoot)
    ) {
      throw worktreeError("git_workspace_configuration_invalid", 500);
    }
    await mkdir(input.managedRoot, { recursive: true });
    const managedRoot = await realpath(input.managedRoot);
    await assertNoReparsePoint(managedRoot);
    const attemptsRootCandidate = path.join(managedRoot, "attempts");
    await mkdir(attemptsRootCandidate, { recursive: true });
    const attemptsRoot = await realpath(attemptsRootCandidate);
    assertDirectChild(managedRoot, attemptsRoot, "attempts");
    await assertNoReparsePoint(attemptsRoot);
    return new GitWorktreeManager(
      input.executor,
      managedRoot,
      attemptsRoot,
    );
  }

  async attestRepository(input: {
    repositoryId: string;
    repositoryPath: string;
  }): Promise<{
    receipt: AttestedRepository;
    claim: GitRepositoryClaim;
  }> {
    assertIdentifier(input.repositoryId);
    if (!path.isAbsolute(input.repositoryPath)) {
      throw worktreeError("git_repository_path_invalid");
    }
    const canonicalPath = await realpath(input.repositoryPath);
    await assertNoReparsePoint(canonicalPath);
    const topLevel = trimText(
      await this.#run(canonicalPath, ["rev-parse", "--show-toplevel"]),
    );
    if (!samePath(await realpath(topLevel), canonicalPath)) {
      throw worktreeError("git_repository_identity_invalid");
    }
    const objectFormat = trimText(
      await this.#run(canonicalPath, [
        "rev-parse",
        "--show-object-format",
      ]),
    );
    if (objectFormat !== "sha1" && objectFormat !== "sha256") {
      throw worktreeError("git_repository_identity_invalid");
    }
    const defaultBranch = trimText(
      await this.#run(canonicalPath, [
        "symbolic-ref",
        "--short",
        "HEAD",
      ]),
    );
    gitBranchNameSchema.parse(defaultBranch);
    const baseSha = trimText(
      await this.#run(canonicalPath, ["rev-parse", "HEAD"]),
    );
    assertObjectId(baseSha);
    const canonicalBytes = Buffer.from(canonicalPath, "utf8");
    const canonicalHash = createHash("sha256")
      .update(canonicalBytes)
      .digest("hex");
    const origin = await this.#executor.run({
      cwd: canonicalPath,
      args: ["remote", "get-url", "origin"],
      allowExitCodes: [2],
    });
    const remote = origin.exitCode === 0 ? trimBuffer(origin.stdout) : "";
    origin.stdout.fill(0);
    origin.stderr.fill(0);
    const receipt = Object.freeze({
      repositoryId: input.repositoryId,
      canonicalHash,
      canonicalByteCount: canonicalBytes.byteLength,
      objectFormat,
      defaultBranch,
      baseSha,
      ...(remote
        ? {
            remoteOriginHash: createHash("sha256")
              .update(remote, "utf8")
              .digest("hex"),
          }
        : {}),
    });
    canonicalBytes.fill(0);
    const proof = { ...receipt, canonicalPath };
    return {
      receipt,
      claim: new GitRepositoryClaim(proof),
    };
  }

  async createWorktree(
    input: CreateManagedWorktreeInput,
  ): Promise<CreatedManagedWorktree> {
    assertIdentifiers(input);
    assertObjectId(input.expectedBaseSha);
    const repository = input.repository.peek();
    const currentBaseSha = trimText(
      await this.#run(repository.canonicalPath, [
        "rev-parse",
        `refs/heads/${repository.defaultBranch}`,
      ]),
    );
    assertObjectId(currentBaseSha);
    if (currentBaseSha !== input.expectedBaseSha) {
      if (input.baseDriftPolicy === "replan") {
        return {
          record: {
            attemptId: input.attemptId,
            branchName: managedWorktreeBranchName(input),
            relativeStorageRef: `attempts/${input.attemptId}`,
            baseSha: input.expectedBaseSha,
            headSha: input.expectedBaseSha,
          },
          worktree: new ManagedWorktreeClaim({
            attemptId: input.attemptId,
            repositoryId: repository.repositoryId,
            canonicalRepository: repository.canonicalPath,
            canonicalWorktree: "",
            attemptsRoot: this.#attemptsRoot,
            branchName: managedWorktreeBranchName(input),
          }),
          replanRequired: true,
          currentBaseSha,
        };
      }
      throw worktreeError("git_base_drift", 409);
    }
    const branch = managedWorktreeBranchName(input);
    const target = path.join(this.#attemptsRoot, input.attemptId);
    assertDirectChild(this.#attemptsRoot, target, input.attemptId);
    let targetExists = false;
    try {
      await lstat(target);
      targetExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!targetExists) {
      await this.#run(repository.canonicalPath, [
        "worktree",
        "add",
        "--no-track",
        "-b",
        branch,
        target,
        input.expectedBaseSha,
      ]);
    }
    const canonicalWorktree = await realpath(target);
    assertDirectChild(
      this.#attemptsRoot,
      canonicalWorktree,
      input.attemptId,
    );
    await assertNoReparsePoint(canonicalWorktree);
    const [headSha, observedBranch, observedTop] = await Promise.all([
      this.#text(canonicalWorktree, ["rev-parse", "HEAD"]),
      this.#text(canonicalWorktree, [
        "symbolic-ref",
        "--short",
        "HEAD",
      ]),
      this.#text(canonicalWorktree, [
        "rev-parse",
        "--show-toplevel",
      ]),
    ]);
    if (
      headSha !== input.expectedBaseSha ||
      observedBranch !== branch ||
      !samePath(await realpath(observedTop), canonicalWorktree)
    ) {
      throw worktreeError("git_worktree_verification_failed", 500);
    }
    return {
      record: {
        attemptId: input.attemptId,
        branchName: branch,
        relativeStorageRef: `attempts/${input.attemptId}`,
        baseSha: input.expectedBaseSha,
        headSha,
      },
      worktree: new ManagedWorktreeClaim({
        attemptId: input.attemptId,
        repositoryId: repository.repositoryId,
        canonicalRepository: repository.canonicalPath,
        canonicalWorktree,
        attemptsRoot: this.#attemptsRoot,
        branchName: branch,
      }),
      replanRequired: false,
    };
  }

  async status(worktree: ManagedWorktreeClaim): Promise<{
    headSha: string;
    dirty: boolean;
    porcelainSha256: string;
    porcelainByteCount: number;
  }> {
    const proof = await this.#verifyOwnedWorktree(worktree);
    const status = await this.#run(proof.canonicalWorktree, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    const headSha = await this.#text(proof.canonicalWorktree, [
      "rev-parse",
      "HEAD",
    ]);
    assertObjectId(headSha);
    const porcelainSha256 = createHash("sha256")
      .update(status)
      .digest("hex");
    const byteCount = status.byteLength;
    const dirty = byteCount > 0;
    status.fill(0);
    return {
      headSha,
      dirty,
      porcelainSha256,
      porcelainByteCount: byteCount,
    };
  }

  async diffSummary(input: {
    worktree: ManagedWorktreeClaim;
    attemptId: string;
    baseSha: string;
    headSha: string;
  }): Promise<{
    attemptId: string;
    baseSha: string;
    headSha: string;
    diffSha256: string;
    fileCount: number;
    additions: number;
    deletions: number;
    truncated: boolean;
    files: Array<{
      relativePath: string;
      additions: number;
      deletions: number;
      binary: boolean;
    }>;
  }> {
    assertIdentifier(input.attemptId);
    assertObjectId(input.baseSha);
    assertObjectId(input.headSha);
    const proof = await this.#verifyOwnedWorktree(input.worktree);
    if (proof.attemptId !== input.attemptId) {
      throw worktreeError("git_worktree_unowned", 409);
    }
    const observedHead = await this.#text(proof.canonicalWorktree, [
      "rev-parse",
      "HEAD",
    ]);
    if (observedHead !== input.headSha) {
      throw worktreeError("git_diff_head_mismatch", 409);
    }
    const ancestry = await this.#executor.run({
      cwd: proof.canonicalWorktree,
      args: ["merge-base", "--is-ancestor", input.baseSha, input.headSha],
      allowExitCodes: [1],
      maxOutputBytes: 64 * 1024,
    });
    ancestry.stdout.fill(0);
    ancestry.stderr.fill(0);
    if (ancestry.exitCode !== 0) {
      throw worktreeError("git_diff_base_mismatch", 409);
    }
    const output = await this.#run(proof.canonicalWorktree, [
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      input.baseSha,
      input.headSha,
      "--",
    ]);
    try {
      const diffSha256 = createHash("sha256").update(output).digest("hex");
      const files = parseNumstat(output);
      return {
        attemptId: input.attemptId,
        baseSha: input.baseSha,
        headSha: input.headSha,
        diffSha256,
        fileCount: files.length,
        additions: files.reduce((total, file) => total + file.additions, 0),
        deletions: files.reduce((total, file) => total + file.deletions, 0),
        truncated: files.length > MAX_PUBLIC_DIFF_FILES,
        files: files.slice(0, MAX_PUBLIC_DIFF_FILES),
      };
    } finally {
      output.fill(0);
    }
  }

  async materializeTextFiles(input: {
    worktree: ManagedWorktreeClaim;
    attemptId: string;
    files: readonly StagedGitTextFile[];
  }): Promise<{
    commitSha: string;
    files: Array<{
      path: string;
      contentSha256: string;
      byteCount: number;
    }>;
    replayed: boolean;
  }> {
    assertIdentifier(input.attemptId);
    if (
      input.files.length < 1 ||
      input.files.length > 32 ||
      new Set(input.files.map((file) => file.path)).size !==
        input.files.length
    ) {
      throw worktreeError("git_edit_set_invalid");
    }
    const proof = await this.#verifyOwnedWorktree(input.worktree);
    if (proof.attemptId !== input.attemptId) {
      throw worktreeError("git_worktree_unowned", 409);
    }
    const files = input.files.map((file) => {
      const relative = artifactRelativePathSchema.parse(file.path);
      if (
        relative
          .split("/")
          .some((segment) => segment.toLowerCase() === ".git") ||
        file.bytes.byteLength !== file.byteCount ||
        createHash("sha256").update(file.bytes).digest("hex") !==
          file.sha256
      ) {
        throw worktreeError("git_edit_set_invalid");
      }
      return {
        path: relative,
        contentSha256: file.sha256,
        byteCount: file.byteCount,
        bytes: file.bytes,
      };
    });
    const marker = `Ari-Attempt: ${input.attemptId}`;
    const currentMessage = await this.#text(
      proof.canonicalWorktree,
      ["log", "-1", "--format=%B"],
    );
    if (
      currentMessage.split(/\r?\n/u).includes(marker) &&
      await filesMatch(proof.canonicalWorktree, files)
    ) {
      return {
        commitSha: await this.#text(proof.canonicalWorktree, [
          "rev-parse",
          "HEAD",
        ]),
        files: files.map(publicFile),
        replayed: true,
      };
    }

    for (const file of files) {
      await writeVerifiedTextFile(
        proof.canonicalWorktree,
        file.path,
        file.bytes,
        file.contentSha256,
      );
    }
    await this.#run(proof.canonicalWorktree, [
      "add",
      "--",
      ...files.map((file) => file.path),
    ]);
    const staged = await this.#run(proof.canonicalWorktree, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--",
      ...files.map((file) => file.path),
    ]);
    const stagedNames = staged
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .sort();
    staged.fill(0);
    const expectedNames = files
      .map((file) => file.path)
      .sort();
    if (
      stagedNames.length < 1 ||
      stagedNames.some((name) => !expectedNames.includes(name))
    ) {
      throw worktreeError("git_edit_stage_mismatch", 409);
    }
    await this.#run(proof.canonicalWorktree, [
      "-c",
      "user.name=Ari Agent",
      "-c",
      "user.email=ari-agent@localhost.invalid",
      "commit",
      "--no-gpg-sign",
      "--no-verify",
      "-m",
      `Ari Work attempt ${input.attemptId}\n\n${marker}`,
      "--",
      ...files.map((file) => file.path),
    ]);
    const commitSha = await this.#text(proof.canonicalWorktree, [
      "rev-parse",
      "HEAD",
    ]);
    assertObjectId(commitSha);
    if (
      !(await filesMatch(proof.canonicalWorktree, files))
    ) {
      throw worktreeError("git_edit_verification_failed", 500);
    }
    const status = await this.status(input.worktree);
    if (status.dirty || status.headSha !== commitSha) {
      throw worktreeError("git_edit_verification_failed", 500);
    }
    return {
      commitSha,
      files: files.map(publicFile),
      replayed: false,
    };
  }

  async claimExisting(
    repositoryClaim: GitRepositoryClaim,
    attempt: Pick<
      WorktreeAttemptRecord,
      "attemptId" | "repositoryId" | "branchName" | "relativeStorageRef"
    >,
  ): Promise<ManagedWorktreeClaim> {
    const repository = repositoryClaim.peek();
    if (
      repository.repositoryId !== attempt.repositoryId ||
      attempt.relativeStorageRef !== `attempts/${attempt.attemptId}`
    ) {
      throw worktreeError("git_worktree_unowned", 409);
    }
    const canonicalWorktree = await realpath(
      path.join(this.#attemptsRoot, attempt.attemptId),
    );
    assertDirectChild(
      this.#attemptsRoot,
      canonicalWorktree,
      attempt.attemptId,
    );
    const claim = new ManagedWorktreeClaim({
      attemptId: attempt.attemptId,
      repositoryId: attempt.repositoryId,
      canonicalRepository: repository.canonicalPath,
      canonicalWorktree,
      attemptsRoot: this.#attemptsRoot,
      branchName: attempt.branchName,
    });
    const proof = await this.#verifyOwnedWorktree(claim);
    const observedBranch = await this.#text(proof.canonicalWorktree, [
      "symbolic-ref",
      "--short",
      "HEAD",
    ]);
    if (observedBranch !== attempt.branchName) {
      throw worktreeError("git_worktree_identity_invalid", 409);
    }
    return claim;
  }

  async removeCleanOwnedWorktree(
    worktree: ManagedWorktreeClaim,
  ): Promise<void> {
    const proof = await this.#verifyOwnedWorktree(worktree);
    const listed = parseWorktreeList(
      await this.#run(proof.canonicalRepository, [
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]),
    );
    const targetIndex = listed.findIndex((entry) =>
      samePath(entry.path, proof.canonicalWorktree),
    );
    if (
      targetIndex < 0 ||
      samePath(proof.canonicalWorktree, proof.canonicalRepository) ||
      listed.some(
        (entry, index) =>
          index !== targetIndex &&
          isInside(proof.canonicalWorktree, entry.path),
      )
    ) {
      throw worktreeError("git_worktree_removal_forbidden", 409);
    }
    const status = await this.status(worktree);
    if (status.dirty) {
      throw worktreeError("git_worktree_dirty", 409);
    }
    const unmerged = await this.#run(proof.canonicalWorktree, [
      "ls-files",
      "-u",
      "-z",
    ]);
    const hasUnmerged = unmerged.byteLength > 0;
    unmerged.fill(0);
    if (hasUnmerged) {
      throw worktreeError("git_worktree_unmerged", 409);
    }
    await this.#run(proof.canonicalRepository, [
      "worktree",
      "remove",
      proof.canonicalWorktree,
    ]);
  }

  async #verifyOwnedWorktree(
    claim: ManagedWorktreeClaim,
  ): Promise<WorktreeProof> {
    const proof = claim.peek();
    if (
      !proof.canonicalWorktree ||
      !samePath(proof.attemptsRoot, this.#attemptsRoot)
    ) {
      throw worktreeError("git_worktree_unowned", 409);
    }
    const canonical = await realpath(proof.canonicalWorktree);
    assertDirectChild(this.#attemptsRoot, canonical, proof.attemptId);
    await assertNoReparsePoint(canonical);
    const top = await this.#text(canonical, [
      "rev-parse",
      "--show-toplevel",
    ]);
    if (!samePath(await realpath(top), canonical)) {
      throw worktreeError("git_worktree_identity_invalid", 409);
    }
    return proof;
  }

  async #text(cwd: string, args: readonly string[]): Promise<string> {
    return trimText(await this.#run(cwd, args));
  }

  async #run(cwd: string, args: readonly string[]): Promise<Buffer> {
    const result: TrustedGitResult = await this.#executor.run({ cwd, args });
    result.stderr.fill(0);
    return result.stdout;
  }
}

export function managedWorktreeBranchName(input: {
  projectId: string;
  runId: string;
  taskId: string;
  attemptId: string;
}): string {
  const value = [
    "ari",
    compact(input.projectId),
    compact(input.runId),
    compact(input.taskId),
    compact(input.attemptId),
  ].join("/");
  return gitBranchNameSchema.parse(value.slice(0, 240));
}

function compact(value: string): string {
  return value.replaceAll(":", "-").slice(0, 48);
}

function assertIdentifiers(input: {
  attemptId: string;
  projectId: string;
  runId: string;
  taskId: string;
}): void {
  for (const value of [
    input.attemptId,
    input.projectId,
    input.runId,
    input.taskId,
  ]) {
    assertIdentifier(value);
  }
}

function assertIdentifier(value: string): void {
  if (!IDENTIFIER.test(value)) {
    throw worktreeError("git_identifier_invalid");
  }
}

function assertObjectId(value: string): void {
  if (!OBJECT_ID.test(value)) {
    throw worktreeError("git_object_identity_invalid");
  }
}

async function assertNoReparsePoint(candidate: string): Promise<void> {
  const metadata = await lstat(candidate);
  if (
    metadata.isSymbolicLink() ||
    (!metadata.isDirectory() && !metadata.isFile())
  ) {
    throw worktreeError("git_path_boundary_invalid");
  }
}

function assertDirectChild(
  parent: string,
  candidate: string,
  expectedName: string,
): void {
  const relative = path.relative(parent, candidate);
  if (
    relative !== expectedName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw worktreeError("git_path_boundary_invalid");
  }
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

function parseNumstat(value: Buffer): Array<{
  relativePath: string;
  additions: number;
  deletions: number;
  binary: boolean;
}> {
  const text = value.toString("utf8");
  if (text.includes("\uFFFD")) {
    throw worktreeError("git_diff_encoding_invalid", 409);
  }
  const records = text.split("\0").filter(Boolean);
  if (records.length > MAX_DIFF_FILES) {
    throw worktreeError("git_diff_too_large", 413);
  }
  return records.map((record) => {
    const first = record.indexOf("\t");
    const second = record.indexOf("\t", first + 1);
    if (first < 1 || second <= first + 1) {
      throw worktreeError("git_diff_format_invalid", 409);
    }
    const additionsText = record.slice(0, first);
    const deletionsText = record.slice(first + 1, second);
    const relativePath = record.slice(second + 1);
    artifactRelativePathSchema.parse(relativePath);
    if (/[\u0000-\u001f\u007f]/u.test(relativePath)) {
      throw worktreeError("git_diff_path_invalid", 409);
    }
    const binary = additionsText === "-" && deletionsText === "-";
    const additions = binary ? 0 : Number(additionsText);
    const deletions = binary ? 0 : Number(deletionsText);
    if (
      (!binary && (!/^\d+$/u.test(additionsText) || !/^\d+$/u.test(deletionsText))) ||
      !Number.isSafeInteger(additions) ||
      !Number.isSafeInteger(deletions)
    ) {
      throw worktreeError("git_diff_format_invalid", 409);
    }
    return { relativePath, additions, deletions, binary };
  });
}

function trimText(value: Buffer): string {
  try {
    return value.toString("utf8").trim();
  } finally {
    value.fill(0);
  }
}

function trimBuffer(value: Buffer): string {
  return value.toString("utf8").trim();
}

function publicFile(file: {
  path: string;
  contentSha256: string;
  byteCount: number;
}): {
  path: string;
  contentSha256: string;
  byteCount: number;
} {
  return {
    path: file.path,
    contentSha256: file.contentSha256,
    byteCount: file.byteCount,
  };
}

async function writeVerifiedTextFile(
  worktreeRoot: string,
  relativePath: string,
  bytes: Buffer,
  expectedSha256: string,
): Promise<void> {
  const segments = relativePath.split("/");
  let parent = worktreeRoot;
  for (const segment of segments.slice(0, -1)) {
    const next = path.join(parent, segment);
    try {
      const metadata = await lstat(next);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw worktreeError("git_edit_path_invalid", 409);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      await mkdir(next);
    }
    const canonical = await realpath(next);
    if (!isInsideOrEqual(worktreeRoot, canonical)) {
      throw worktreeError("git_edit_path_invalid", 409);
    }
    parent = canonical;
  }
  const target = path.join(parent, segments.at(-1)!);
  if (!isInsideOrEqual(worktreeRoot, target)) {
    throw worktreeError("git_edit_path_invalid", 409);
  }
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw worktreeError("git_edit_path_invalid", 409);
    }
    if (!isInsideOrEqual(worktreeRoot, await realpath(target))) {
      throw worktreeError("git_edit_path_invalid", 409);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(
    parent,
    `.ari-edit-${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, bytes, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  const observed = await readFile(target);
  try {
    if (
      observed.byteLength !== bytes.byteLength ||
      createHash("sha256").update(observed).digest("hex") !==
        expectedSha256
    ) {
      throw worktreeError("git_edit_verification_failed", 500);
    }
  } finally {
    observed.fill(0);
  }
}

async function filesMatch(
  worktreeRoot: string,
  files: ReadonlyArray<{
    path: string;
    contentSha256: string;
    byteCount: number;
  }>,
): Promise<boolean> {
  for (const file of files) {
    const candidate = path.join(
      worktreeRoot,
      ...file.path.split("/"),
    );
    if (!isInsideOrEqual(worktreeRoot, candidate)) return false;
    try {
      const metadata = await lstat(candidate);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        return false;
      }
      const bytes = await readFile(candidate);
      try {
        if (
          bytes.byteLength !== file.byteCount ||
          createHash("sha256").update(bytes).digest("hex") !==
            file.contentSha256
        ) {
          return false;
        }
      } finally {
        bytes.fill(0);
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isInsideOrEqual(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function parseWorktreeList(value: Buffer): Array<{ path: string }> {
  try {
    const fields = value.toString("utf8").split("\0");
    const records: Array<{ path: string }> = [];
    for (const field of fields) {
      if (!field.startsWith("worktree ")) continue;
      records.push({ path: field.slice("worktree ".length) });
    }
    return records;
  } finally {
    value.fill(0);
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function worktreeError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The managed Git worktree operation was rejected.",
    status,
  );
}
