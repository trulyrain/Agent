import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  link,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES,
  assistantScheduleRequestSchema,
  type AssistantScheduleRequestStageResult,
} from "./assistant-schedule-protocol";

const BLOB_REFERENCE = /^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u;
const BLOB_DIRECTORY = /^[a-f0-9]{2}$/u;
const BLOB_NAME = /^[a-f0-9]{64}$/u;
const UUID_FRAGMENT =
  "[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const BLOB_TEMP_NAME = new RegExp(
  `^([a-f0-9]{64})\\.(${UUID_FRAGMENT})\\.tmp$`,
  "u",
);
const STAGE_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const STAGE_FILE =
  /^([a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.json$/u;
const STAGE_TEMP_FILE = new RegExp(
  `^(${UUID_FRAGMENT})\\.json\\.(${UUID_FRAGMENT})\\.tmp$`,
  "u",
);
const MAX_STAGE_LEASE_BYTES = 2_048;
const MAX_OWNER_BYTES = 256;
const MAX_OPERATION_LOCK_BYTES = 512;
const OPERATION_LOCK_WAIT_MS = 5_000;
const OPERATION_LOCK_RETRY_MS = 25;

export const ASSISTANT_SCHEDULE_REQUEST_STAGE_LEASE_MS = 15 * 60 * 1_000;
export const ASSISTANT_SCHEDULE_REQUEST_ORPHAN_GRACE_MS = 60 * 60 * 1_000;

const stageLeaseSchema = z.object({
  schemaVersion: z.literal(1),
  stageId: z.string().regex(STAGE_ID),
  ownerId: z.string().regex(/^[a-f0-9]{64}$/u),
  request: assistantScheduleRequestSchema,
  createdAtMs: z.number().int().nonnegative().safe(),
  expiresAtMs: z.number().int().positive().safe(),
}).strict().superRefine((value, context) => {
  if (value.expiresAtMs <= value.createdAtMs) {
    context.addIssue({
      code: "custom",
      message: "Assistant schedule request stage lease expiration is invalid.",
    });
  }
});
const ownerSchema = z.object({
  schemaVersion: z.literal(1),
  ownerId: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
const operationLockSchema = z.object({
  schemaVersion: z.literal(1),
  ownerId: z.string().regex(/^[a-f0-9]{64}$/u),
  lockId: z.string().regex(STAGE_ID),
  processId: z.number().int().positive().safe(),
}).strict();

type AssistantScheduleRequest = z.infer<typeof assistantScheduleRequestSchema>;
type StageLease = z.infer<typeof stageLeaseSchema>;
type OperationLock = z.infer<typeof operationLockSchema>;

export interface AssistantScheduleRequestSweepResult {
  expiredLeasesRemoved: number;
  orphanBlobsRemoved: number;
  temporaryFilesRemoved: number;
}

export interface AssistantScheduleRequestStoreOptions {
  /** Hash of the canonical Agent Host DB path owning this namespace. */
  ownerId?: string;
  /** Pre-namespace AC-10F root, read only for referenced-blob migration. */
  legacyRoot?: string;
  /** Prior owned namespaces, read only and never merged or deleted. */
  migrationRoots?: readonly {
    root: string;
    ownerId: string;
  }[];
}

export class AssistantScheduleRequestStore {
  private tail: Promise<void> = Promise.resolve();
  private readonly ownerId: string;
  private readonly legacyRoot?: string;
  private readonly migrationRoots: readonly {
    root: string;
    ownerId?: string;
  }[];

  constructor(
    private readonly root: string,
    private readonly stageLeaseMs = ASSISTANT_SCHEDULE_REQUEST_STAGE_LEASE_MS,
    private readonly orphanGraceMs = ASSISTANT_SCHEDULE_REQUEST_ORPHAN_GRACE_MS,
    options: AssistantScheduleRequestStoreOptions = {},
  ) {
    if (!path.isAbsolute(root)) throw new Error("Assistant schedule request root must be absolute.");
    if (!Number.isSafeInteger(stageLeaseMs) || stageLeaseMs < 1) {
      throw new Error("Assistant schedule request stage lease duration is invalid.");
    }
    if (!Number.isSafeInteger(orphanGraceMs) || orphanGraceMs < stageLeaseMs) {
      throw new Error("Assistant schedule request orphan grace must cover the stage lease.");
    }
    this.ownerId = options.ownerId ?? createHash("sha256")
      .update(`ari:assistant-schedule-request-store:standalone:v1\0${path.resolve(root)}`)
      .digest("hex");
    if (!/^[a-f0-9]{64}$/u.test(this.ownerId)) {
      throw new Error("Assistant schedule request store owner is invalid.");
    }
    if (options.legacyRoot) {
      if (!path.isAbsolute(options.legacyRoot)) {
        throw new Error("Assistant schedule legacy request root must be absolute.");
      }
      const legacy = path.resolve(options.legacyRoot);
      const current = path.resolve(root);
      if (legacy === current || !current.startsWith(`${legacy}${path.sep}`)) {
        throw new Error("Assistant schedule legacy request root is invalid.");
      }
      this.legacyRoot = legacy;
    }
    const migrationRoots: Array<{ root: string; ownerId?: string }> = [];
    if (this.legacyRoot) migrationRoots.push({ root: this.legacyRoot });
    for (const source of options.migrationRoots ?? []) {
      const sourceRoot = path.resolve(source.root);
      if (
        !this.legacyRoot ||
        sourceRoot === path.resolve(root) ||
        !sourceRoot.startsWith(`${this.legacyRoot}${path.sep}`) ||
        !/^[a-f0-9]{64}$/u.test(source.ownerId) ||
        migrationRoots.some((entry) => entry.root === sourceRoot)
      ) {
        throw new Error("Assistant schedule migration namespace is invalid.");
      }
      migrationRoots.push({ root: sourceRoot, ownerId: source.ownerId });
    }
    this.migrationRoots = Object.freeze(migrationRoots);
  }

  async put(bytes: Uint8Array) {
    return this.exclusive(() => this.putUnlocked(bytes));
  }

  async stage(
    bytes: Uint8Array,
    nowMs: number,
  ): Promise<AssistantScheduleRequestStageResult> {
    assertTimestamp(nowMs);
    return this.exclusive(async () => {
      const request = await this.putUnlocked(bytes);
      const stageId = randomUUID();
      const expiresAtMs = nowMs + this.stageLeaseMs;
      if (!Number.isSafeInteger(expiresAtMs)) {
        throw new Error("Assistant schedule request stage lease expiration overflowed.");
      }
      const lease = stageLeaseSchema.parse({
        schemaVersion: 1,
        stageId,
        ownerId: this.ownerId,
        request,
        createdAtMs: nowMs,
        expiresAtMs,
      });
      await this.ensureSafeDirectory(this.leaseDirectory());
      await this.writeNewFile(
        this.leasePath(stageId),
        Buffer.from(JSON.stringify(lease), "utf8"),
      );
      return {
        request,
        stageId,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    });
  }

  async get(blobRef: string, expectedSha256: string, expectedByteCount: number) {
    return this.exclusive(() => this.getUnlocked(
      blobRef,
      expectedSha256,
      expectedByteCount,
    ));
  }

  /**
   * Holds the same in-process boundary used by GC from lease validation through
   * the durable Host mutation. A successful mutation consumes the lease; a
   * failed mutation leaves it available for an exact retry until expiration.
   */
  async withVerifiedStageLease<T>(
    stageId: string,
    request: AssistantScheduleRequest,
    nowMs: number,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    assertTimestamp(nowMs);
    return this.exclusive(async () => {
      const lease = await this.readLeaseUnlocked(stageId);
      if (lease.expiresAtMs <= nowMs) {
        throw new Error("Assistant schedule request stage lease expired.");
      }
      if (!sameRequest(lease.request, request)) {
        throw new Error("Assistant schedule request stage lease does not match the mutation.");
      }
      const bytes = await this.getUnlocked(
        request.blobRef,
        request.sha256,
        request.byteCount,
      );
      bytes.fill(0);
      const result = await operation();
      await rm(this.leasePath(stageId), { force: true });
      return result;
    });
  }

  /**
   * Removes only expired leases and blobs that are absent from both the active
   * lease set and a fresh DB reference snapshot. The callback runs while the
   * store lock is held so a request mutation cannot race a stale snapshot.
   */
  async sweep(
    nowMs: number,
    referencedBlobRefs: () => Iterable<string>,
  ): Promise<AssistantScheduleRequestSweepResult> {
    assertTimestamp(nowMs);
    return this.exclusive(async () => {
      await this.ensureOwnedRootUnlocked();
      await this.ensureSafeDirectory(this.leaseDirectory());
      await this.ensureSafeDirectory(this.blobDirectory());

      const leaseTree = await this.readAllLeasesUnlocked(nowMs);
      const leases = leaseTree.leases;
      const referenced = new Set(referencedBlobRefs());
      for (const blobRef of referenced) {
        if (!BLOB_REFERENCE.test(blobRef)) {
          throw new Error("Assistant schedule request DB reference is invalid.");
        }
      }
      for (const lease of leases) {
        if (lease.expiresAtMs > nowMs) referenced.add(lease.request.blobRef);
      }
      await this.migrateLegacyReferencesUnlocked(referenced);

      // Validate the entire tree before deleting anything. Unknown files,
      // links/junctions, or corrupt lease metadata make GC fail closed.
      const blobTree = await this.orphanBlobTargetsUnlocked(
        referenced,
        nowMs,
      );
      const expiredLeases = leases.filter((lease) => lease.expiresAtMs <= nowMs);

      for (const lease of expiredLeases) {
        await rm(this.leasePath(lease.stageId), { force: true });
      }
      for (const target of [
        ...blobTree.orphanTargets,
        ...blobTree.temporaryTargets,
        ...leaseTree.temporaryTargets,
      ]) {
        await rm(target, { force: true });
      }
      return {
        expiredLeasesRemoved: expiredLeases.length,
        orphanBlobsRemoved: blobTree.orphanTargets.length,
        temporaryFilesRemoved:
          blobTree.temporaryTargets.length + leaseTree.temporaryTargets.length,
      };
    });
  }

  private async putUnlocked(bytes: Uint8Array): Promise<AssistantScheduleRequest> {
    if (
      bytes.byteLength < 1 ||
      bytes.byteLength > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES
    ) {
      throw new Error("Assistant schedule request must contain 1 to 1048576 bytes.");
    }
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const blobRef = `blobs/sha256/${sha256.slice(0, 2)}/${sha256}`;
    await this.ensureOwnedRootUnlocked();
    const target = this.resolveContained(blobRef);
    await this.ensureSafeDirectory(path.dirname(target));
    await this.writeImmutable(target, bytes, sha256);
    return { blobRef, sha256, byteCount: bytes.byteLength };
  }

  private async getUnlocked(
    blobRef: string,
    expectedSha256: string,
    expectedByteCount: number,
  ) {
    if (!BLOB_REFERENCE.test(blobRef) || blobRef.slice(-64) !== expectedSha256) {
      throw new Error("Assistant schedule request reference is invalid.");
    }
    if (!Number.isSafeInteger(expectedByteCount) || expectedByteCount < 1 || expectedByteCount > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES) {
      throw new Error("Assistant schedule request byte count is invalid.");
    }
    await this.ensureOwnedRootUnlocked();
    const target = this.resolveContained(blobRef);
    const metadata = await lstat(target).catch(() => undefined);
    if (!metadata?.isFile() || metadata.isSymbolicLink() || metadata.size !== expectedByteCount) {
      throw new Error("Assistant schedule request blob is missing or changed.");
    }
    const actualRoot = await realpath(this.root);
    const actualTarget = await realpath(target);
    if (!actualTarget.startsWith(`${actualRoot}${path.sep}`)) {
      throw new Error("Assistant schedule request blob escaped its root.");
    }
    const bytes = await readFile(target);
    if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
      bytes.fill(0);
      throw new Error("Assistant schedule request blob failed integrity verification.");
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      bytes.fill(0);
      throw error;
    }
    return bytes;
  }

  private async readLeaseUnlocked(stageId: string): Promise<StageLease> {
    if (!STAGE_ID.test(stageId)) {
      throw new Error("Assistant schedule request stage ID is invalid.");
    }
    await this.ensureSafeDirectory(this.leaseDirectory());
    const target = this.leasePath(stageId);
    const metadata = await lstat(target).catch(() => undefined);
    if (
      !metadata?.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size < 2 ||
      metadata.size > MAX_STAGE_LEASE_BYTES
    ) {
      throw new Error("Assistant schedule request stage lease is missing or changed.");
    }
    const actualRoot = await realpath(this.root);
    const actualTarget = await realpath(target);
    if (!actualTarget.startsWith(`${actualRoot}${path.sep}`)) {
      throw new Error("Assistant schedule request stage lease escaped its root.");
    }
    const bytes = await readFile(target);
    try {
      const lease = stageLeaseSchema.parse(JSON.parse(bytes.toString("utf8")));
      if (lease.stageId !== stageId || lease.ownerId !== this.ownerId) {
        throw new Error("Assistant schedule request stage lease identity changed.");
      }
      return lease;
    } finally {
      bytes.fill(0);
    }
  }

  private async ensureOwnedRootUnlocked(): Promise<void> {
    await this.ensureSafeDirectory(this.root);
    const target = path.join(this.root, "owner.json");
    const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!current) {
      const bytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        ownerId: this.ownerId,
      }), "utf8");
      try {
        await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        bytes.fill(0);
      }
    }
    const metadata = await lstat(target);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size < 2 ||
      metadata.size > MAX_OWNER_BYTES
    ) {
      throw new Error("Assistant schedule request store owner is missing or changed.");
    }
    const actualRoot = await realpath(this.root);
    const actualTarget = await realpath(target);
    if (!actualTarget.startsWith(`${actualRoot}${path.sep}`)) {
      throw new Error("Assistant schedule request store owner escaped its root.");
    }
    const bytes = await readFile(target);
    try {
      const owner = ownerSchema.parse(JSON.parse(bytes.toString("utf8")));
      if (owner.ownerId !== this.ownerId) {
        throw new Error("Assistant schedule request store belongs to another database.");
      }
    } finally {
      bytes.fill(0);
    }
  }

  private async migrateLegacyReferencesUnlocked(
    references: ReadonlySet<string>,
  ): Promise<void> {
    if (this.migrationRoots.length === 0) return;
    for (const blobRef of [...references].sort()) {
      const current = this.resolveContained(blobRef);
      const currentMetadata = await lstat(current).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (currentMetadata) {
        if (!currentMetadata.isFile() || currentMetadata.isSymbolicLink()) {
          throw new Error("Assistant schedule request namespace contains an unsafe blob.");
        }
        continue;
      }
      const bytes = await this.readLegacyBlobUnlocked(blobRef);
      if (!bytes) {
        throw new Error(
          "A DB-referenced assistant schedule request is missing from its namespace and legacy storage.",
        );
      }
      try {
        const migrated = await this.putUnlocked(bytes);
        if (migrated.blobRef !== blobRef) {
          throw new Error("Assistant schedule legacy request hash changed during migration.");
        }
      } finally {
        bytes.fill(0);
      }
    }
  }

  private async readLegacyBlobUnlocked(blobRef: string): Promise<Buffer | undefined> {
    if (!BLOB_REFERENCE.test(blobRef)) return undefined;
    for (const source of this.migrationRoots) {
      const bytes = await this.readMigrationBlobUnlocked(source, blobRef);
      if (bytes) return bytes;
    }
    return undefined;
  }

  private async readMigrationBlobUnlocked(
    source: { root: string; ownerId?: string },
    blobRef: string,
  ): Promise<Buffer | undefined> {
    const rootMetadata = await lstat(source.root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (!rootMetadata) return undefined;
    const actualRoot = await realpath(source.root);
    if (
      !rootMetadata.isDirectory() ||
      rootMetadata.isSymbolicLink() ||
      path.resolve(actualRoot) !== source.root
    ) {
      throw new Error("Assistant schedule legacy request storage is unsafe.");
    }
    if (source.ownerId) {
      const ownerBytes = await readFile(path.join(source.root, "owner.json"));
      try {
        const owner = ownerSchema.parse(JSON.parse(ownerBytes.toString("utf8")));
        if (owner.ownerId !== source.ownerId) {
          throw new Error(
            "Assistant schedule migration namespace belongs to another database.",
          );
        }
      } finally {
        ownerBytes.fill(0);
      }
    }
    const target = path.resolve(source.root, ...blobRef.split("/"));
    if (!target.startsWith(`${source.root}${path.sep}`)) {
      throw new Error("Assistant schedule legacy request escaped its root.");
    }
    let current = source.root;
    for (const segment of blobRef.split("/")) {
      current = path.join(current, segment);
      const metadata = await lstat(current).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (!metadata) return undefined;
      const final = current === target;
      if (
        metadata.isSymbolicLink() ||
        (final ? !metadata.isFile() : !metadata.isDirectory())
      ) {
        throw new Error("Assistant schedule legacy request storage contains an unsafe link boundary.");
      }
      if (
        final &&
        (metadata.size < 1 || metadata.size > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES)
      ) {
        throw new Error("Assistant schedule legacy request blob size is invalid.");
      }
    }
    const actualTarget = await realpath(target);
    if (!actualTarget.startsWith(`${actualRoot}${path.sep}`)) {
      throw new Error("Assistant schedule legacy request escaped its root.");
    }
    const bytes = await readFile(target);
    const expected = blobRef.slice(-64);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) {
      bytes.fill(0);
      throw new Error("Assistant schedule legacy request failed integrity verification.");
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      bytes.fill(0);
      throw error;
    }
    return bytes;
  }

  private async readAllLeasesUnlocked(nowMs: number): Promise<{
    leases: StageLease[];
    temporaryTargets: string[];
  }> {
    const directory = this.leaseDirectory();
    const entries = await readdir(directory, { withFileTypes: true });
    const leases: StageLease[] = [];
    const temporaryTargets: string[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const match = STAGE_FILE.exec(entry.name);
      const temporary = STAGE_TEMP_FILE.exec(entry.name);
      if (entry.isSymbolicLink() || !entry.isFile() || (!match && !temporary)) {
        throw new Error("Assistant schedule request lease storage contains an unsafe entry.");
      }
      if (match) {
        leases.push(await this.readLeaseUnlocked(match[1]!));
        continue;
      }
      const target = path.join(directory, entry.name);
      const metadata = await lstat(target);
      if (metadata.mtimeMs <= nowMs - this.orphanGraceMs) {
        temporaryTargets.push(target);
      }
    }
    return { leases, temporaryTargets };
  }

  private async orphanBlobTargetsUnlocked(
    referenced: ReadonlySet<string>,
    nowMs: number,
  ): Promise<{ orphanTargets: string[]; temporaryTargets: string[] }> {
    const root = this.blobDirectory();
    const orphanTargets: string[] = [];
    const temporaryTargets: string[] = [];
    const prefixes = await readdir(root, { withFileTypes: true });
    for (const prefix of prefixes.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!BLOB_DIRECTORY.test(prefix.name) || !prefix.isDirectory() || prefix.isSymbolicLink()) {
        throw new Error("Assistant schedule request blob storage contains an unsafe entry.");
      }
      const directory = path.join(root, prefix.name);
      const metadata = await lstat(directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("Assistant schedule request blob storage contains an unsafe link boundary.");
      }
      const blobs = await readdir(directory, { withFileTypes: true });
      for (const blob of blobs.sort((left, right) => left.name.localeCompare(right.name))) {
        const temporary = BLOB_TEMP_NAME.exec(blob.name);
        if (
          !blob.isFile() ||
          blob.isSymbolicLink() ||
          (!BLOB_NAME.test(blob.name) && !temporary) ||
          !(temporary?.[1] ?? blob.name).startsWith(prefix.name)
        ) {
          throw new Error("Assistant schedule request blob storage contains an unsafe entry.");
        }
        const target = path.join(directory, blob.name);
        const file = await lstat(target);
        if (!file.isFile() || file.isSymbolicLink()) {
          throw new Error("Assistant schedule request blob storage contains an unsafe link boundary.");
        }
        if (temporary) {
          if (file.mtimeMs <= nowMs - this.orphanGraceMs) {
            temporaryTargets.push(target);
          }
          continue;
        }
        const blobRef = `blobs/sha256/${prefix.name}/${blob.name}`;
        if (
          !referenced.has(blobRef) &&
          file.mtimeMs <= nowMs - this.orphanGraceMs
        ) {
          orphanTargets.push(target);
        }
      }
    }
    return { orphanTargets, temporaryTargets };
  }

  private async ensureSafeDirectory(directory: string) {
    const rootPath = path.resolve(this.root);
    const target = path.resolve(directory);
    if (target !== rootPath && !target.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error("Assistant schedule request storage escaped its root.");
    }
    await mkdir(rootPath, { recursive: true });
    const rootMetadata = await lstat(rootPath);
    const actualRoot = await realpath(rootPath);
    if (
      !rootMetadata.isDirectory() ||
      rootMetadata.isSymbolicLink() ||
      path.resolve(actualRoot) !== rootPath
    ) {
      throw new Error("Assistant schedule request storage contains an unsafe root boundary.");
    }
    const relative = path.relative(rootPath, target);
    let current = rootPath;
    for (const segment of relative ? relative.split(path.sep) : []) {
      current = path.join(current, segment);
      await mkdir(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const metadata = await lstat(current);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error("Assistant schedule request storage contains an unsafe link boundary.");
      }
      const actual = await realpath(current);
      if (!actual.startsWith(`${actualRoot}${path.sep}`)) {
        throw new Error("Assistant schedule request storage escaped its root.");
      }
    }
  }

  private resolveContained(blobRef: string) {
    const root = path.resolve(this.root);
    const resolved = path.resolve(root, ...blobRef.split("/"));
    if (!resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error("Assistant schedule request reference escaped its root.");
    }
    return resolved;
  }

  private blobDirectory() {
    return path.join(this.root, "blobs", "sha256");
  }

  private leaseDirectory() {
    return path.join(this.root, "leases");
  }

  private leasePath(stageId: string) {
    if (!STAGE_ID.test(stageId)) {
      throw new Error("Assistant schedule request stage ID is invalid.");
    }
    return path.join(this.leaseDirectory(), `${stageId}.json`);
  }

  private operationLockPath() {
    return path.join(this.root, "operation.lock");
  }

  private operationRecoveryPath() {
    return path.join(this.root, "operation.recovery.lock");
  }

  private async withCrossProcessLock<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    await this.ensureOwnedRootUnlocked();
    const claim = operationLockSchema.parse({
      schemaVersion: 1,
      ownerId: this.ownerId,
      lockId: randomUUID(),
      processId: process.pid,
    });
    await this.acquireOperationLockUnlocked(claim);
    try {
      return await operation();
    } finally {
      await this.releaseOperationLockUnlocked(claim);
    }
  }

  private async acquireOperationLockUnlocked(claim: OperationLock) {
    const deadline = Date.now() + OPERATION_LOCK_WAIT_MS;
    while (Date.now() <= deadline) {
      const recovery = await this.readOperationLockUnlocked(
        this.operationRecoveryPath(),
      );
      if (recovery) {
        this.assertOperationLockOwner(recovery);
        if (!processIsAlive(recovery.processId)) {
          await rm(this.operationRecoveryPath()).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            },
          );
          continue;
        }
        await delay(OPERATION_LOCK_RETRY_MS);
        continue;
      }

      if (await this.publishOperationLockUnlocked(claim)) return;
      const existing = await this.readOperationLockUnlocked(
        this.operationLockPath(),
      );
      if (!existing) continue;
      this.assertOperationLockOwner(existing);
      if (!processIsAlive(existing.processId)) {
        try {
          await rename(
            this.operationLockPath(),
            this.operationRecoveryPath(),
          );
          await rm(this.operationRecoveryPath());
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "EEXIST" && code !== "EPERM") {
            throw error;
          }
        }
      }
      await delay(OPERATION_LOCK_RETRY_MS);
    }
    throw new Error("Assistant schedule request store is busy or owned by another live process.");
  }

  private async publishOperationLockUnlocked(claim: OperationLock) {
    const temporary = path.join(
      this.root,
      `.operation.${claim.lockId}.tmp`,
    );
    const bytes = Buffer.from(JSON.stringify(claim), "utf8");
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      try {
        await link(temporary, this.operationLockPath());
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return false;
      }
    } finally {
      bytes.fill(0);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async readOperationLockUnlocked(
    target: string,
  ): Promise<OperationLock | undefined> {
    const metadata = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!metadata) return undefined;
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size < 2 ||
      metadata.size > MAX_OPERATION_LOCK_BYTES
    ) {
      throw new Error("Assistant schedule request operation lock is invalid.");
    }
    const actualRoot = await realpath(this.root);
    const actualTarget = await realpath(target);
    if (!actualTarget.startsWith(`${actualRoot}${path.sep}`)) {
      throw new Error("Assistant schedule request operation lock escaped its root.");
    }
    const bytes = await readFile(target);
    try {
      return operationLockSchema.parse(JSON.parse(bytes.toString("utf8")));
    } finally {
      bytes.fill(0);
    }
  }

  private assertOperationLockOwner(lock: OperationLock) {
    if (lock.ownerId !== this.ownerId) {
      throw new Error("Assistant schedule request operation lock belongs to another database.");
    }
  }

  private async releaseOperationLockUnlocked(claim: OperationLock) {
    const current = await this.readOperationLockUnlocked(
      this.operationLockPath(),
    );
    if (
      !current ||
      current.ownerId !== claim.ownerId ||
      current.lockId !== claim.lockId ||
      current.processId !== claim.processId
    ) {
      throw new Error("Assistant schedule request operation lock ownership changed.");
    }
    await rm(this.operationLockPath());
  }

  private async writeNewFile(target: string, bytes: Uint8Array) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } finally {
      bytes.fill(0);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async writeImmutable(target: string, bytes: Uint8Array, expectedSha256: string) {
    try {
      const existing = await readFile(target);
      const matches = existing.byteLength === bytes.byteLength
        && createHash("sha256").update(existing).digest("hex") === expectedSha256;
      existing.fill(0);
      if (!matches) throw new Error("An immutable assistant schedule request changed.");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      try {
        await rename(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" && (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        const existing = await readFile(target);
        const matches = existing.byteLength === bytes.byteLength
          && createHash("sha256").update(existing).digest("hex") === expectedSha256;
        existing.fill(0);
        if (!matches) throw new Error("An immutable assistant schedule request changed.");
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const locked = () => this.withCrossProcessLock(operation);
    const result = this.tail.then(locked, locked);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function sameRequest(
  left: AssistantScheduleRequest,
  right: AssistantScheduleRequest,
) {
  return left.blobRef === right.blobRef &&
    left.sha256 === right.sha256 &&
    left.byteCount === right.byteCount;
}

function assertTimestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Assistant schedule request store timestamp is invalid.");
  }
}

function processIsAlive(processId: number) {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
