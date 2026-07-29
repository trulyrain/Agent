import { createHash } from "node:crypto";
import {
  open,
  realpath,
  type FileHandle,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";

import { payloadHash } from "../canonical";
import { AgentHostError } from "../errors";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const SAFE_PACKAGE_NAME =
  /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,99}$/i;
const SAFE_PACKAGE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/;
const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024;
const MAX_ENTRYPOINT_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const MAX_EXECUTION_CLOSURE_FILES = 64;
const MAX_EXECUTION_CLOSURE_FILE_BYTES = 256 * 1024 * 1024;
const MAX_EXECUTION_CLOSURE_TOTAL_BYTES = 512 * 1024 * 1024;

export interface CodexEntrypointDescriptor {
  executable: string;
  prefixArgs: readonly string[];
  platform: NodeJS.Platform;
  trustedRoots: readonly string[];
  entrypointArgIndex?: number;
  packageRoot?: string;
  expectedPackageName?: string;
  executionClosureFiles?: readonly string[];
}

export interface CodexFileIdentity {
  realpath: string;
  sha256: string;
  byteCount: number;
}

export interface CodexEntrypointIdentity {
  schemaVersion: 1;
  executable: CodexFileIdentity;
  prefixArgs: readonly string[];
  trustedRoots: readonly string[];
  entrypoint?: CodexFileIdentity & { argumentIndex: number };
  package?: {
    rootRealpath: string;
    packageJson: CodexFileIdentity;
    name: string;
    version: string;
  };
  executionClosure?: readonly CodexFileIdentity[];
  identityHash: string;
  toJSON(): { schemaVersion: 1; identityHash: string };
}

export interface VerifiedCodexEntrypoint {
  executable: string;
  prefixArgs: readonly string[];
  identityHash: string;
  executionIsolation:
    | "hash-verified-mutable"
    | "host-private-immutable";
}

export interface CodexEntrypointVerifier {
  verify(
    descriptor: CodexEntrypointDescriptor,
  ): Promise<VerifiedCodexEntrypoint>;
}

/**
 * Captures a private, boot-scoped identity pin. Callers must retain this only
 * in Host memory and must never serialize absolute paths to RPC, logs, or
 * browser responses.
 */
export async function captureCodexEntrypointIdentity(
  input: CodexEntrypointDescriptor,
): Promise<CodexEntrypointIdentity> {
  const descriptor = validatedDescriptor(input);
  const trustedRoots = Object.freeze(
    await Promise.all(
      descriptor.trustedRoots.map((root) =>
        canonicalPath(root, descriptor.platform),
      ),
    ),
  );
  const executable = await fileIdentity(
    descriptor.executable,
    descriptor.platform,
    MAX_EXECUTABLE_BYTES,
  );
  assertInsideAny(
    trustedRoots,
    executable.realpath,
    descriptor.platform,
  );
  const prefixArgs = [...descriptor.prefixArgs];

  let entrypoint:
    | (CodexFileIdentity & { argumentIndex: number })
    | undefined;
  if (descriptor.entrypointArgIndex !== undefined) {
    const argumentIndex = descriptor.entrypointArgIndex;
    const candidate = prefixArgs[argumentIndex];
    entrypoint = Object.freeze({
      ...(await fileIdentity(
        candidate,
        descriptor.platform,
        MAX_ENTRYPOINT_BYTES,
      )),
      argumentIndex,
    });
    assertInsideAny(
      trustedRoots,
      entrypoint.realpath,
      descriptor.platform,
    );
    prefixArgs[argumentIndex] = entrypoint.realpath;
  }

  let packageIdentity: CodexEntrypointIdentity["package"];
  if (descriptor.packageRoot !== undefined) {
    if (!entrypoint || !descriptor.expectedPackageName) {
      throw identityError();
    }
    const rootRealpath = await canonicalPath(
      descriptor.packageRoot,
      descriptor.platform,
    );
    assertInsideAny(
      trustedRoots,
      rootRealpath,
      descriptor.platform,
      true,
    );
    assertInside(rootRealpath, entrypoint.realpath, descriptor.platform);
    const manifest = await packageManifestIdentity(
      pathFor(descriptor.platform).join(rootRealpath, "package.json"),
      descriptor.platform,
      descriptor.expectedPackageName,
    );
    assertInside(
      rootRealpath,
      manifest.packageJson.realpath,
      descriptor.platform,
    );
    packageIdentity = Object.freeze({
      rootRealpath,
      packageJson: manifest.packageJson,
      name: manifest.name,
      version: manifest.version,
    });
  }

  let executionClosure:
    | readonly CodexFileIdentity[]
    | undefined;
  if (descriptor.executionClosureFiles?.length) {
    const identities: CodexFileIdentity[] = [];
    let totalBytes = 0;
    for (const candidate of descriptor.executionClosureFiles) {
      const identity = await fileIdentity(
        candidate,
        descriptor.platform,
        MAX_EXECUTION_CLOSURE_FILE_BYTES,
      );
      assertInsideAny(
        trustedRoots,
        identity.realpath,
        descriptor.platform,
      );
      if (packageIdentity) {
        assertInside(
          packageIdentity.rootRealpath,
          identity.realpath,
          descriptor.platform,
        );
      }
      totalBytes += identity.byteCount;
      if (totalBytes > MAX_EXECUTION_CLOSURE_TOTAL_BYTES) {
        throw identityError();
      }
      identities.push(identity);
    }
    identities.sort((left, right) =>
      left.realpath < right.realpath
        ? -1
        : left.realpath > right.realpath
          ? 1
          : 0,
    );
    if (
      new Set(identities.map((identity) => identity.realpath)).size !==
      identities.length
    ) {
      throw identityError();
    }
    executionClosure = Object.freeze(identities);
  }

  const payload = {
    schemaVersion: 1 as const,
    executable,
    prefixArgs: Object.freeze(prefixArgs),
    trustedRoots,
    ...(entrypoint ? { entrypoint } : {}),
    ...(packageIdentity ? { package: packageIdentity } : {}),
    ...(executionClosure ? { executionClosure } : {}),
  };
  return safeIdentityProjection({
    ...payload,
    identityHash: payloadHash(payload),
  });
}

/**
 * Re-resolves and re-hashes the configured executable/package immediately
 * before each spawn. Any path, content, package-name, version, or argv drift
 * fails closed with a generic Host-only error.
 */
export class PinnedCodexEntrypointVerifier
  implements CodexEntrypointVerifier
{
  readonly #identity: CodexEntrypointIdentity;

  constructor(identity: CodexEntrypointIdentity) {
    assertIdentityShape(identity);
    this.#identity = deepFreezeIdentity(identity);
  }

  async verify(
    descriptor: CodexEntrypointDescriptor,
  ): Promise<VerifiedCodexEntrypoint> {
    try {
      const observed = await captureCodexEntrypointIdentity(descriptor);
      if (observed.identityHash !== this.#identity.identityHash) {
        throw identityError();
      }
      return Object.freeze({
        executable: observed.executable.realpath,
        prefixArgs: observed.prefixArgs,
        identityHash: observed.identityHash,
        // Hash verification detects drift before this method returns, but it
        // does not close the verify-to-spawn replacement window. Production
        // supervisors must reject this weaker boundary.
        executionIsolation: "hash-verified-mutable" as const,
      });
    } catch {
      throw identityError();
    }
  }

  toJSON(): {
    kind: "pinned-codex-entrypoint-verifier";
    identityHash: string;
  } {
    return {
      kind: "pinned-codex-entrypoint-verifier",
      identityHash: this.#identity.identityHash,
    };
  }
}

function validatedDescriptor(
  value: CodexEntrypointDescriptor,
): CodexEntrypointDescriptor {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.executable !== "string" ||
    !Array.isArray(value.prefixArgs) ||
    !Array.isArray(value.trustedRoots) ||
    value.trustedRoots.length < 1 ||
    value.trustedRoots.length > 8 ||
    typeof value.platform !== "string" ||
    value.prefixArgs.length > 16 ||
    (value.executionClosureFiles !== undefined &&
      (!Array.isArray(value.executionClosureFiles) ||
        value.executionClosureFiles.length < 1 ||
        value.executionClosureFiles.length >
          MAX_EXECUTION_CLOSURE_FILES)) ||
    value.prefixArgs.some(
      (argument) =>
        typeof argument !== "string" ||
        !argument ||
        /[\0\r\n]/u.test(argument) ||
        Buffer.byteLength(argument, "utf8") > 4_096,
    )
  ) {
    throw identityError();
  }
  assertAbsolute(value.executable, value.platform);
  if (
    !Array.isArray(value.trustedRoots) ||
    value.trustedRoots.length < 1 ||
    value.trustedRoots.length > 8
  ) {
    throw identityError();
  }
  for (const root of value.trustedRoots) {
    assertAbsolute(root, value.platform);
  }
  if (
    value.entrypointArgIndex !== undefined &&
    (!Number.isSafeInteger(value.entrypointArgIndex) ||
      value.entrypointArgIndex < 0 ||
      value.entrypointArgIndex >= value.prefixArgs.length)
  ) {
    throw identityError();
  }
  if (value.entrypointArgIndex !== undefined) {
    assertAbsolute(
      value.prefixArgs[value.entrypointArgIndex],
      value.platform,
    );
  }
  if (value.packageRoot !== undefined) {
    assertAbsolute(value.packageRoot, value.platform);
    if (
      typeof value.expectedPackageName !== "string" ||
      !SAFE_PACKAGE_NAME.test(value.expectedPackageName)
    ) {
      throw identityError();
    }
    if (!value.executionClosureFiles?.length) {
      throw identityError();
    }
  } else if (value.expectedPackageName !== undefined) {
    throw identityError();
  }
  for (const candidate of value.executionClosureFiles ?? []) {
    assertAbsolute(candidate, value.platform);
  }
  return Object.freeze({
    ...value,
    prefixArgs: Object.freeze([...value.prefixArgs]),
    trustedRoots: Object.freeze([...value.trustedRoots]),
    ...(value.executionClosureFiles
      ? {
          executionClosureFiles: Object.freeze([
            ...value.executionClosureFiles,
          ]),
        }
      : {}),
  });
}

async function fileIdentity(
  candidate: string,
  platform: NodeJS.Platform,
  maximumBytes: number,
): Promise<CodexFileIdentity> {
  const resolved = await canonicalPath(candidate, platform);
  const handle = await open(resolved, "r");
  try {
    const result = await hashBoundedFile(handle, maximumBytes);
    return Object.freeze({
      realpath: resolved,
      sha256: result.sha256,
      byteCount: result.byteCount,
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function canonicalPath(
  candidate: string,
  platform: NodeJS.Platform,
): Promise<string> {
  assertAbsolute(candidate, platform);
  const resolved = await realpath(candidate);
  assertAbsolute(resolved, platform);
  if (/[\0\r\n]/u.test(resolved)) throw identityError();
  return resolved;
}

async function packageManifestIdentity(
  candidate: string,
  platform: NodeJS.Platform,
  expectedName: string,
): Promise<{
  packageJson: CodexFileIdentity;
  name: string;
  version: string;
}> {
  const manifestPath = await canonicalPath(candidate, platform);
  const handle = await open(manifestPath, "r");
  let bytes: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  try {
    bytes = await readBoundedFile(handle, MAX_PACKAGE_JSON_BYTES);
    if (bytes.byteLength < 2) throw identityError();
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw identityError();
    const value = JSON.parse(text) as unknown;
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).name !== expectedName ||
      typeof (value as Record<string, unknown>).version !== "string" ||
      !SAFE_PACKAGE_VERSION.test(
        (value as Record<string, string>).version,
      )
    ) {
      throw identityError();
    }
    return {
      packageJson: Object.freeze({
        realpath: manifestPath,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteCount: bytes.byteLength,
      }),
      name: expectedName,
      version: (value as Record<string, string>).version,
    };
  } catch {
    throw identityError();
  } finally {
    bytes.fill(0);
    await handle.close().catch(() => undefined);
  }
}

async function hashBoundedFile(
  handle: FileHandle,
  maximumBytes: number,
): Promise<{ sha256: string; byteCount: number }> {
  const before = await handle.stat();
  assertBoundedFileStat(before, maximumBytes);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  try {
    while (true) {
      const remaining = maximumBytes - offset;
      if (remaining < 0) throw identityError();
      const length = Math.min(buffer.byteLength, remaining + 1);
      const { bytesRead } = await handle.read(
        buffer,
        0,
        length,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maximumBytes) throw identityError();
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    assertStableFileStat(before, after);
    if (offset !== before.size) throw identityError();
    return {
      sha256: hash.digest("hex"),
      byteCount: offset,
    };
  } finally {
    buffer.fill(0);
  }
}

async function readBoundedFile(
  handle: FileHandle,
  maximumBytes: number,
): Promise<Buffer> {
  const before = await handle.stat();
  assertBoundedFileStat(before, maximumBytes);
  const bytes = Buffer.allocUnsafe(maximumBytes + 1);
  try {
    let offset = 0;
    while (offset <= maximumBytes) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        maximumBytes + 1 - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maximumBytes) throw identityError();
    }
    if (offset !== before.size) {
      throw identityError();
    }
    const after = await handle.stat();
    assertStableFileStat(before, after);
    return Buffer.from(bytes.subarray(0, offset));
  } finally {
    bytes.fill(0);
  }
}

function assertBoundedFileStat(
  metadata: Stats,
  maximumBytes: number,
): void {
  if (
    !metadata.isFile() ||
    !Number.isSafeInteger(metadata.size) ||
    metadata.size < 1 ||
    metadata.size > maximumBytes
  ) {
    throw identityError();
  }
}

function assertStableFileStat(before: Stats, after: Stats): void {
  if (
    before.size !== after.size ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  ) {
    throw identityError();
  }
}

function assertIdentityShape(value: CodexEntrypointIdentity): void {
  const identityHash = value?.identityHash;
  if (
    !value ||
    value.schemaVersion !== 1 ||
    !SHA256_HEX.test(identityHash) ||
    !SHA256_HEX.test(value.executable?.sha256) ||
    !Number.isSafeInteger(value.executable?.byteCount) ||
    value.executable.byteCount < 1 ||
    !Array.isArray(value.prefixArgs) ||
    payloadHash(identityPayload(value)) !== identityHash
  ) {
    throw identityError();
  }
}

function deepFreezeIdentity(
  value: CodexEntrypointIdentity,
): CodexEntrypointIdentity {
  return safeIdentityProjection({
    schemaVersion: 1,
    executable: Object.freeze({ ...value.executable }),
    prefixArgs: Object.freeze([...value.prefixArgs]),
    trustedRoots: Object.freeze([...value.trustedRoots]),
    ...(value.entrypoint
      ? { entrypoint: Object.freeze({ ...value.entrypoint }) }
      : {}),
    ...(value.package
      ? {
          package: Object.freeze({
            ...value.package,
            packageJson: Object.freeze({ ...value.package.packageJson }),
          }),
        }
      : {}),
    ...(value.executionClosure
      ? {
          executionClosure: Object.freeze(
            value.executionClosure.map((identity) =>
              Object.freeze({ ...identity }),
            ),
          ),
        }
      : {}),
    identityHash: value.identityHash,
  });
}

function safeIdentityProjection(
  value: Omit<CodexEntrypointIdentity, "toJSON">,
): CodexEntrypointIdentity {
  return new OpaqueCodexEntrypointIdentity(value);
}

class OpaqueCodexEntrypointIdentity
  implements CodexEntrypointIdentity
{
  readonly #identity: Omit<CodexEntrypointIdentity, "toJSON">;

  constructor(identity: Omit<CodexEntrypointIdentity, "toJSON">) {
    this.#identity = Object.freeze({
      schemaVersion: 1,
      executable: Object.freeze({ ...identity.executable }),
      prefixArgs: Object.freeze([...identity.prefixArgs]),
      trustedRoots: Object.freeze([...identity.trustedRoots]),
      ...(identity.entrypoint
        ? {
            entrypoint: Object.freeze({
              ...identity.entrypoint,
            }),
          }
        : {}),
      ...(identity.package
        ? {
            package: Object.freeze({
              ...identity.package,
              packageJson: Object.freeze({
                ...identity.package.packageJson,
              }),
            }),
          }
        : {}),
      ...(identity.executionClosure
        ? {
            executionClosure: Object.freeze(
              identity.executionClosure.map((file) =>
                Object.freeze({ ...file }),
              ),
            ),
          }
        : {}),
      identityHash: identity.identityHash,
    });
    Object.freeze(this);
  }

  get schemaVersion(): 1 {
    return 1;
  }

  get executable(): CodexFileIdentity {
    return this.#identity.executable;
  }

  get prefixArgs(): readonly string[] {
    return this.#identity.prefixArgs;
  }

  get trustedRoots(): readonly string[] {
    return this.#identity.trustedRoots;
  }

  get entrypoint(): CodexEntrypointIdentity["entrypoint"] {
    return this.#identity.entrypoint;
  }

  get package(): CodexEntrypointIdentity["package"] {
    return this.#identity.package;
  }

  get executionClosure(): CodexEntrypointIdentity["executionClosure"] {
    return this.#identity.executionClosure;
  }

  get identityHash(): string {
    return this.#identity.identityHash;
  }

  toJSON(): { schemaVersion: 1; identityHash: string } {
    return {
      schemaVersion: 1,
      identityHash: this.identityHash,
    };
  }

  [inspect.custom](): ReturnType<
    CodexEntrypointIdentity["toJSON"]
  > {
    return this.toJSON();
  }
}

function identityPayload(
  value: CodexEntrypointIdentity,
): Omit<
  CodexEntrypointIdentity,
  "identityHash" | "toJSON"
> {
  return {
    schemaVersion: 1,
    executable: {
      realpath: value.executable.realpath,
      sha256: value.executable.sha256,
      byteCount: value.executable.byteCount,
    },
    prefixArgs: [...value.prefixArgs],
    trustedRoots: [...value.trustedRoots],
    ...(value.entrypoint
      ? {
          entrypoint: {
            realpath: value.entrypoint.realpath,
            sha256: value.entrypoint.sha256,
            byteCount: value.entrypoint.byteCount,
            argumentIndex: value.entrypoint.argumentIndex,
          },
        }
      : {}),
    ...(value.package
      ? {
          package: {
            rootRealpath: value.package.rootRealpath,
            packageJson: {
              realpath: value.package.packageJson.realpath,
              sha256: value.package.packageJson.sha256,
              byteCount: value.package.packageJson.byteCount,
            },
            name: value.package.name,
            version: value.package.version,
          },
        }
      : {}),
    ...(value.executionClosure
      ? {
          executionClosure: value.executionClosure.map((file) => ({
            realpath: file.realpath,
            sha256: file.sha256,
            byteCount: file.byteCount,
          })),
        }
      : {}),
  };
}

function assertAbsolute(
  candidate: string,
  platform: NodeJS.Platform,
): void {
  const flavor = pathFor(platform);
  if (
    typeof candidate !== "string" ||
    !flavor.isAbsolute(candidate) ||
    /[\0\r\n]/u.test(candidate) ||
    Buffer.byteLength(candidate, "utf8") > 32 * 1024 ||
    (platform === "win32" && candidate.startsWith("\\\\"))
  ) {
    throw identityError();
  }
}

function assertInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
): void {
  const flavor = pathFor(platform);
  const relative = flavor.relative(root, candidate);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${flavor.sep}`) ||
    flavor.isAbsolute(relative)
  ) {
    throw identityError();
  }
}

function assertInsideAny(
  roots: readonly string[],
  candidate: string,
  platform: NodeJS.Platform,
  allowEqual = false,
): void {
  const flavor = pathFor(platform);
  const accepted = roots.some((root) => {
    const relative = flavor.relative(root, candidate);
    if (!relative) return allowEqual;
    return (
      relative !== ".." &&
      !relative.startsWith(`..${flavor.sep}`) &&
      !flavor.isAbsolute(relative)
    );
  });
  if (!accepted) throw identityError();
}

function pathFor(
  platform: NodeJS.Platform,
): typeof path.posix | typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function identityError(): AgentHostError {
  return new AgentHostError(
    "runtime_entrypoint_identity_invalid",
    "The Codex runtime entrypoint identity could not be verified.",
    503,
  );
}
