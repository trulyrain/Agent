import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES } from "./assistant-schedule-protocol";

const BLOB_REFERENCE = /^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u;

export class AssistantScheduleRequestStore {
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error("Assistant schedule request root must be absolute.");
  }

  async put(bytes: Uint8Array) {
    if (
      bytes.byteLength < 1 ||
      bytes.byteLength > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES
    ) {
      throw new Error("Assistant schedule request must contain 1 to 1048576 bytes.");
    }
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const blobRef = `blobs/sha256/${sha256.slice(0, 2)}/${sha256}`;
    await this.ensureSafeDirectory(this.root);
    const target = this.resolveContained(blobRef);
    await this.ensureSafeDirectory(path.dirname(target));
    await this.writeImmutable(target, bytes, sha256);
    return { blobRef, sha256, byteCount: bytes.byteLength };
  }

  async get(blobRef: string, expectedSha256: string, expectedByteCount: number) {
    if (!BLOB_REFERENCE.test(blobRef) || blobRef.slice(-64) !== expectedSha256) {
      throw new Error("Assistant schedule request reference is invalid.");
    }
    if (!Number.isSafeInteger(expectedByteCount) || expectedByteCount < 1 || expectedByteCount > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES) {
      throw new Error("Assistant schedule request byte count is invalid.");
    }
    await this.ensureSafeDirectory(this.root);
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

  private async ensureSafeDirectory(directory: string) {
    await mkdir(directory, { recursive: true });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("Assistant schedule request storage contains an unsafe link boundary.");
    }
    const rootPath = path.resolve(this.root);
    const actual = await realpath(directory);
    if (actual !== rootPath && !actual.startsWith(`${rootPath}${path.sep}`)) {
      throw new Error("Assistant schedule request storage escaped its root.");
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
}
