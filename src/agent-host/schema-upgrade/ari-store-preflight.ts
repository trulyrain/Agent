import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";

import { validateAriStoreData } from "../../server/store-validator";

const MAX_STORE_BYTES = 50 * 1024 * 1024;
const migrationPreflightProofs = new WeakSet<object>();
const inspectionMetadata = new WeakMap<object, AriStoreInspectionMetadata>();

export const ARI_STORE_PREFLIGHT_MAX_BYTES = MAX_STORE_BYTES;

export type AriStorePreflightErrorCode =
  | "source_unavailable"
  | "source_too_large"
  | "source_changed"
  | "invalid_utf8"
  | "malformed_json"
  | "unsupported_version"
  | "invalid_store"
  | "pending_runtime_chat";

const SAFE_ERROR_MESSAGES: Record<AriStorePreflightErrorCode, string> = {
  source_unavailable: "The Ari Store source is unavailable.",
  source_too_large: "The Ari Store source exceeds the migration preflight limit.",
  source_changed: "The Ari Store source changed during migration preflight.",
  invalid_utf8: "The Ari Store source is not strict UTF-8.",
  malformed_json: "The Ari Store source is not valid JSON.",
  unsupported_version: "The Ari Store source version is not supported.",
  invalid_store: "The Ari Store source does not satisfy the Runtime Chat preflight contract.",
  pending_runtime_chat: "Pending Runtime Chat responses must be settled before migration.",
};

export class AriStorePreflightError extends Error {
  constructor(readonly code: AriStorePreflightErrorCode) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = "AriStorePreflightError";
  }
}

export interface AriStoreFileIdentity {
  byteCount: number;
  sha256: string;
}

export interface AriStorePreflightSnapshot {
  schemaVersion: 1;
  sourceVersion: 4;
  identity: AriStoreFileIdentity;
  pendingRuntimeChatCount: number;
}

interface StableFileState {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface AriStoreInspectionMetadata {
  canonicalPath: string;
  state: StableFileState;
}

/**
 * Reads the bounded immutable source and applies the exact validator used by
 * AriJsonStore. It does not initialize the Store or write a repair/backup.
 */
export async function inspectAriStoreForV4Migration(
  filePath: string,
): Promise<AriStorePreflightSnapshot> {
  const source = await readStableBoundedFile(filePath);
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
    } catch {
      throw new AriStorePreflightError("invalid_utf8");
    }

    let candidate: unknown;
    try {
      candidate = JSON.parse(text);
    } catch {
      throw new AriStorePreflightError("malformed_json");
    }
    if (!isRecord(candidate)) {
      throw new AriStorePreflightError("invalid_store");
    }
    if (candidate.version !== 4) {
      throw new AriStorePreflightError("unsupported_version");
    }
    try {
      validateAriStoreData(candidate);
    } catch {
      throw new AriStorePreflightError("invalid_store");
    }

    const pendingRuntimeChatCount = candidate.messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.runtimeChat?.messageKind === "response" &&
        message.runtimeChat.terminal === undefined &&
        (message.status === "pending" || message.status === "streaming"),
    ).length;
    const snapshot = Object.freeze({
      schemaVersion: 1,
      sourceVersion: 4,
      identity: Object.freeze({
        byteCount: source.byteCount,
        sha256: source.sha256,
      }),
      pendingRuntimeChatCount,
    }) satisfies AriStorePreflightSnapshot;
    inspectionMetadata.set(snapshot, {
      canonicalPath: source.canonicalPath,
      state: source.state,
    });
    return snapshot;
  } finally {
    source.bytes.fill(0);
  }
}

export async function preflightAriStoreForV4Migration(
  filePath: string,
): Promise<AriStorePreflightSnapshot> {
  const snapshot = await inspectAriStoreForV4Migration(filePath);
  if (snapshot.pendingRuntimeChatCount !== 0) {
    throw new AriStorePreflightError("pending_runtime_chat");
  }
  migrationPreflightProofs.add(snapshot);
  return snapshot;
}

export async function consumeAriStoreMigrationPreflightProof(
  snapshot: AriStorePreflightSnapshot,
  reverified: AriStorePreflightSnapshot,
  expectedFilePath: string,
): Promise<boolean> {
  const initialMetadata = inspectionMetadata.get(snapshot);
  const currentMetadata = inspectionMetadata.get(reverified);
  let expectedCanonicalPath: string | undefined;
  try {
    expectedCanonicalPath = await realpath(expectedFilePath);
  } catch {
    expectedCanonicalPath = undefined;
  }
  if (
    !migrationPreflightProofs.has(snapshot) ||
    !initialMetadata ||
    !currentMetadata ||
    expectedCanonicalPath === undefined
  ) {
    return false;
  }
  migrationPreflightProofs.delete(snapshot);
  inspectionMetadata.delete(snapshot);
  return (
    initialMetadata.canonicalPath === expectedCanonicalPath &&
    currentMetadata.canonicalPath === expectedCanonicalPath &&
    sameFileState(initialMetadata.state, currentMetadata.state)
  );
}

async function readStableBoundedFile(filePath: string): Promise<{
  bytes: Buffer;
  byteCount: number;
  sha256: string;
  canonicalPath: string;
  state: StableFileState;
}> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(filePath);
  } catch {
    throw new AriStorePreflightError("source_unavailable");
  }

  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    throw new AriStorePreflightError("source_unavailable");
  }

  let bytes: Buffer | undefined;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
      throw new AriStorePreflightError("source_unavailable");
    }
    if (before.size > BigInt(MAX_STORE_BYTES)) {
      throw new AriStorePreflightError("source_too_large");
    }

    const expectedSize = Number(before.size);
    bytes = Buffer.allocUnsafe(expectedSize + 1);
    let byteCount = 0;
    while (byteCount < bytes.byteLength) {
      const read = await handle.read(
        bytes,
        byteCount,
        bytes.byteLength - byteCount,
        byteCount,
      );
      if (read.bytesRead === 0) break;
      byteCount += read.bytesRead;
    }

    const after = await handle.stat({ bigint: true });
    let pathState;
    let canonicalPathAfter: string;
    try {
      [pathState, canonicalPathAfter] = await Promise.all([
        stat(filePath, { bigint: true }),
        realpath(filePath),
      ]);
    } catch {
      throw new AriStorePreflightError("source_changed");
    }
    if (
      byteCount !== expectedSize ||
      canonicalPathAfter !== canonicalPath ||
      !sameFileState(before, after) ||
      !sameFileState(after, pathState)
    ) {
      throw new AriStorePreflightError("source_changed");
    }

    const exact = bytes.subarray(0, byteCount);
    const owned = Buffer.from(exact);
    return {
      bytes: owned,
      byteCount,
      sha256: createHash("sha256").update(exact).digest("hex"),
      canonicalPath,
      state: stableFileState(after),
    };
  } catch (error) {
    if (error instanceof AriStorePreflightError) throw error;
    throw new AriStorePreflightError("source_unavailable");
  } finally {
    bytes?.fill(0);
    await handle.close().catch(() => undefined);
  }
}

function stableFileState(state: StableFileState): StableFileState {
  return {
    dev: state.dev,
    ino: state.ino,
    nlink: state.nlink,
    mode: state.mode,
    size: state.size,
    mtimeNs: state.mtimeNs,
    ctimeNs: state.ctimeNs,
  };
}

function sameFileState(
  left: StableFileState,
  right: StableFileState,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
