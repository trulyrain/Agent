import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  agentPackageManifestSchema,
  assertAgentPackageCanStage,
  canonicalAgentPackagePayload,
  LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  type AgentPackageReviewPolicy,
  type AgentPackageManifest,
} from "@/core/agent-package";
import { redactText } from "@/server/security";
import { StoreValidationError } from "@/server/store";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const encodedFileSchema = z
  .object({
    path: z.string().min(1).max(240),
    contentBase64: z.string().max(12 * 1024 * 1024),
  })
  .strict();

export const agentPackageBundleSchema = z
  .object({
    manifest: agentPackageManifestSchema,
    files: z.array(encodedFileSchema).min(1).max(500),
  })
  .strict();

export interface AgentPackageStageReceipt {
  schemaVersion: 1;
  bundleId: string;
  packageId: string;
  version: string;
  digestSha256: string;
  fileCount: number;
  totalBytes: number;
  files: Array<{
    path: string;
    sha256: string;
    byteCount: number;
    blobRef: string;
  }>;
  stagedAt: string;
  dispatchAuthorized: false;
}

interface VerifiedBundle {
  manifest: AgentPackageManifest;
  files: Array<{ path: string; bytes: Buffer; sha256: string }>;
}

export class AgentPackageBundleStore {
  constructor(
    private readonly root =
      process.env.ARI_AGENT_PACKAGE_ROOT ??
      path.join(process.cwd(), "storage", "agent-packages"),
  ) {}

  async stage(
    input: unknown,
    policy: AgentPackageReviewPolicy = LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  ): Promise<AgentPackageStageReceipt> {
    const verified = verifyBundle(input, policy);
    await this.ensureSafeDirectory(this.root);

    const receiptPath = this.receiptPath(verified.manifest.source.digestSha256);
    const existing = await this.readReceipt(receiptPath);
    if (existing) {
      assertReceiptMatches(existing, verified.manifest);
      await this.verifyReceiptBlobs(existing);
      return existing;
    }

    const files: AgentPackageStageReceipt["files"] = [];
    for (const file of verified.files) {
      const directory = path.join(this.root, "blobs", "sha256", file.sha256.slice(0, 2));
      await this.ensureSafeDirectory(directory);
      const blobPath = path.join(directory, file.sha256);
      await this.writeImmutable(blobPath, file.bytes, file.sha256);
      files.push({
        path: file.path,
        sha256: file.sha256,
        byteCount: file.bytes.byteLength,
        blobRef: path.posix.join("blobs", "sha256", file.sha256.slice(0, 2), file.sha256),
      });
    }

    const receipt: AgentPackageStageReceipt = {
      schemaVersion: 1,
      bundleId: `sha256:${verified.manifest.source.digestSha256}`,
      packageId: verified.manifest.packageId,
      version: verified.manifest.version,
      digestSha256: verified.manifest.source.digestSha256,
      fileCount: files.length,
      totalBytes: files.reduce((total, file) => total + file.byteCount, 0),
      files,
      stagedAt: new Date().toISOString(),
      dispatchAuthorized: false,
    };
    await this.ensureSafeDirectory(path.dirname(receiptPath));
    await this.writeImmutable(
      receiptPath,
      Buffer.from(`${JSON.stringify(receipt)}\n`, "utf8"),
      sha256(Buffer.from(`${JSON.stringify(receipt)}\n`, "utf8")),
      true,
    );
    return receipt;
  }

  async verifyStagedManifest(
    input: unknown,
    policy: AgentPackageReviewPolicy = LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  ): Promise<{
    manifest: AgentPackageManifest;
    receipt: AgentPackageStageReceipt;
  }> {
    const manifest = agentPackageManifestSchema.parse(input);
    assertAgentPackageCanStage(manifest, policy);
    const digest = sha256(Buffer.from(canonicalAgentPackagePayload(manifest), "utf8"));
    if (digest !== manifest.source.digestSha256) {
      throw new StoreValidationError("Agent package semantic digest verification failed.");
    }
    await this.ensureSafeDirectory(this.root);
    const receipt = await this.readReceipt(this.receiptPath(digest));
    if (!receipt) throw new StoreValidationError("The Agent package has not been staged.");
    assertReceiptMatches(receipt, manifest);
    await this.verifyReceiptBlobs(receipt);
    return { manifest, receipt };
  }

  async readVerifiedText(
    blobRef: string,
    expectedSha256: string,
    maximumBytes = 512 * 1024,
  ): Promise<string> {
    if (!/^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u.test(blobRef)) {
      throw new StoreValidationError("Agent package blob reference is invalid.");
    }
    const blobPath = this.resolveContained(blobRef);
    const metadata = await lstat(blobPath);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > maximumBytes) {
      throw new StoreValidationError("Agent package instruction blob is unavailable or oversized.");
    }
    const actual = await realpath(blobPath);
    const root = await realpath(this.root);
    if (!actual.startsWith(`${root}${path.sep}`)) {
      throw new StoreValidationError("Agent package instruction blob escaped its root.");
    }
    const bytes = await readFile(blobPath);
    if (sha256(bytes) !== expectedSha256) {
      throw new StoreValidationError("Agent package instruction blob failed integrity verification.");
    }
    return decodeStrictUtf8(bytes);
  }

  private receiptPath(digest: string): string {
    return path.join(this.root, "bundles", `${digest}.json`);
  }

  private async readReceipt(receiptPath: string): Promise<AgentPackageStageReceipt | undefined> {
    try {
      const parsed = JSON.parse(await readFile(receiptPath, "utf8")) as unknown;
      return receiptSchema.parse(parsed);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      throw new StoreValidationError("The staged Agent package receipt is corrupt.");
    }
  }

  private async verifyReceiptBlobs(receipt: AgentPackageStageReceipt): Promise<void> {
    for (const file of receipt.files) {
      const blobPath = this.resolveContained(file.blobRef);
      let bytes: Buffer;
      try {
        bytes = await readFile(blobPath);
      } catch {
        throw new StoreValidationError("A staged Agent package blob is missing.");
      }
      if (bytes.byteLength !== file.byteCount || sha256(bytes) !== file.sha256) {
        throw new StoreValidationError("A staged Agent package blob failed integrity verification.");
      }
    }
  }

  private async ensureSafeDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new StoreValidationError("Agent package storage contains an unsafe link boundary.");
    }
    const rootPath = path.resolve(this.root);
    const actual = await realpath(directory);
    if (actual !== rootPath && !actual.startsWith(`${rootPath}${path.sep}`)) {
      throw new StoreValidationError("Agent package storage escaped its configured root.");
    }
  }

  private resolveContained(relativePath: string): string {
    const resolved = path.resolve(this.root, relativePath);
    const root = path.resolve(this.root);
    if (!resolved.startsWith(`${root}${path.sep}`)) {
      throw new StoreValidationError("Agent package storage reference escaped its root.");
    }
    return resolved;
  }

  private async writeImmutable(
    target: string,
    bytes: Buffer,
    expectedHash: string,
    receipt = false,
  ): Promise<void> {
    try {
      const existing = await readFile(target);
      if ((!receipt && sha256(existing) !== expectedHash) || (receipt && !existing.equals(bytes))) {
        throw new StoreValidationError("An immutable Agent package artifact has changed.");
      }
      return;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }

    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      try {
        await rename(temporary, target);
      } catch (error) {
        if (!isNodeError(error, "EEXIST") && !isNodeError(error, "EPERM")) throw error;
        const existing = await readFile(target);
        if ((!receipt && sha256(existing) !== expectedHash) || (receipt && !existing.equals(bytes))) {
          throw new StoreValidationError("An immutable Agent package artifact has changed.");
        }
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

const receiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    bundleId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    packageId: z.string(),
    version: z.string(),
    digestSha256: digestSchema,
    fileCount: z.number().int().positive(),
    totalBytes: z.number().int().positive(),
    files: z.array(
      z
        .object({
          path: z.string(),
          sha256: digestSchema,
          byteCount: z.number().int().positive(),
          blobRef: z.string().regex(/^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u),
        })
        .strict(),
    ),
    stagedAt: z.string().datetime(),
    dispatchAuthorized: z.literal(false),
  })
  .strict();

function verifyBundle(input: unknown, policy: AgentPackageReviewPolicy): VerifiedBundle {
  const bundle = agentPackageBundleSchema.parse(input);
  assertAgentPackageCanStage(bundle.manifest, policy);
  const digest = sha256(Buffer.from(canonicalAgentPackagePayload(bundle.manifest), "utf8"));
  if (digest !== bundle.manifest.source.digestSha256) {
    throw new StoreValidationError("Agent package semantic digest verification failed.");
  }
  const declared = new Map(bundle.manifest.files.map((file) => [file.path, file]));
  const seen = new Set<string>();
  const files: VerifiedBundle["files"] = [];
  for (const file of bundle.files) {
    if (seen.has(file.path)) {
      throw new StoreValidationError("Agent package bundle contains a duplicate file path.");
    }
    seen.add(file.path);
    const inventory = declared.get(file.path);
    if (!inventory) {
      throw new StoreValidationError("Agent package bundle contains an undeclared file.");
    }
    const bytes = decodeExactBase64(file.contentBase64);
    if (bytes.byteLength !== inventory.byteCount || sha256(bytes) !== inventory.sha256) {
      throw new StoreValidationError("Agent package file integrity verification failed.");
    }
    const text = decodeStrictUtf8(bytes);
    if (looksLikeSecret(text)) {
      throw new StoreValidationError("Agent package content contains credential-like material.");
    }
    files.push({ path: file.path, bytes, sha256: inventory.sha256 });
  }
  if (seen.size !== declared.size) {
    throw new StoreValidationError("Agent package bundle is missing a declared file.");
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return { manifest: bundle.manifest, files };
}

function decodeExactBase64(value: string): Buffer {
  if (!value || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new StoreValidationError("Agent package file content must use canonical base64.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new StoreValidationError("Agent package file content must use canonical base64.");
  }
  return bytes;
}

function decodeStrictUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StoreValidationError("Agent package files must be valid UTF-8 text.");
  }
}

function looksLikeSecret(value: string): boolean {
  return (
    redactText(value) !== value ||
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u.test(value) ||
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/u.test(value) ||
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u.test(value) ||
    /\bpassword\s*[:=]\s*\S+/iu.test(value)
  );
}

function assertReceiptMatches(
  receipt: AgentPackageStageReceipt,
  manifest: AgentPackageManifest,
): void {
  if (
    receipt.packageId !== manifest.packageId ||
    receipt.version !== manifest.version ||
    receipt.digestSha256 !== manifest.source.digestSha256 ||
    receipt.fileCount !== manifest.files.length
  ) {
    throw new StoreValidationError("The staged Agent package receipt does not match the bundle.");
  }
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isNodeError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

export function createAgentPackageBundleStore(): AgentPackageBundleStore {
  return new AgentPackageBundleStore();
}
