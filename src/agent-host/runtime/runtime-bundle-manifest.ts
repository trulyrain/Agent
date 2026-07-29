import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { payloadHash } from "../canonical";
import { AgentHostError } from "../errors";

export const RUNTIME_BUNDLE_MANIFEST_SCHEMA_VERSION = 1 as const;
const MAX_BUNDLE_FILES = 32;
const MAX_BUNDLE_FILE_BYTES = 512 * 1024 * 1024;
const MAX_BUNDLE_TOTAL_BYTES = 1024 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/;
const SAFE_RELATIVE_PATH =
  /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

const bundleFileSchema = z
  .object({
    relativePath: z
      .string()
      .min(1)
      .max(1_024)
      .regex(SAFE_RELATIVE_PATH)
      .refine(isSafeRelativePath),
    sha256: z.string().length(64).regex(SHA256_HEX),
    byteCount: z.number().int().positive().max(MAX_BUNDLE_FILE_BYTES),
  })
  .strict();

const runtimeBundleManifestPayloadSchema = z
  .object({
    schemaVersion: z.literal(RUNTIME_BUNDLE_MANIFEST_SCHEMA_VERSION),
    bundleId: z.string().min(1).max(200).regex(IDENTIFIER),
    runtimeKind: z.literal("codex-jsonl"),
    platform: z.literal("win32"),
    architecture: z.enum(["x64", "arm64"]),
    packageName: z.literal("@openai/codex"),
    packageVersion: z.string().min(1).max(80).regex(VERSION),
    entrypointRelativePath: z
      .string()
      .min(1)
      .max(1_024)
      .regex(SAFE_RELATIVE_PATH)
      .refine(isSafeRelativePath),
    files: z.array(bundleFileSchema).min(1).max(MAX_BUNDLE_FILES),
    totalByteCount: z
      .number()
      .int()
      .positive()
      .max(MAX_BUNDLE_TOTAL_BYTES),
  })
  .strict()
  .superRefine((value, context) => {
    const paths = value.files.map((file) => file.relativePath);
    const sorted = [...paths].sort(compareOrdinal);
    if (
      new Set(paths).size !== paths.length ||
      paths.some((candidate, index) => candidate !== sorted[index])
    ) {
      context.addIssue({
        code: "custom",
        message: "Bundle files must be unique and sorted.",
      });
    }
    if (!paths.includes(value.entrypointRelativePath)) {
      context.addIssue({
        code: "custom",
        message: "The bundle entrypoint must be included in files.",
      });
    }
    if (
      value.files.reduce((sum, file) => sum + file.byteCount, 0) !==
      value.totalByteCount
    ) {
      context.addIssue({
        code: "custom",
        message: "The bundle byte count does not match.",
      });
    }
  });

export const runtimeBundleManifestSchema =
  runtimeBundleManifestPayloadSchema
    .and(
      z
        .object({
          manifestHash: z.string().length(64).regex(SHA256_HEX),
        })
        .strict(),
    )
    .superRefine((value, context) => {
      if (payloadHash(manifestPayload(value)) !== value.manifestHash) {
        context.addIssue({
          code: "custom",
          message: "The bundle manifest hash does not match.",
        });
      }
    });

export type RuntimeBundleManifestPayload = z.infer<
  typeof runtimeBundleManifestPayloadSchema
>;
export type RuntimeBundleManifest = z.infer<
  typeof runtimeBundleManifestSchema
>;

export function sealRuntimeBundleManifest(
  input: RuntimeBundleManifestPayload,
): RuntimeBundleManifest {
  const payload = runtimeBundleManifestPayloadSchema.parse(input);
  return Object.freeze(
    runtimeBundleManifestSchema.parse({
      ...payload,
      files: Object.freeze(payload.files.map((file) => Object.freeze(file))),
      manifestHash: payloadHash(payload),
    }),
  );
}

export async function captureRuntimeBundleManifest(input: {
  sourceRoot: string;
  bundleId: string;
  architecture: "x64" | "arm64";
  packageVersion: string;
  entrypointRelativePath: string;
  relativeFiles: readonly string[];
}): Promise<RuntimeBundleManifest> {
  if (
    process.platform !== "win32" ||
    !path.win32.isAbsolute(input.sourceRoot) ||
    input.sourceRoot.startsWith("\\\\") ||
    /[\0\r\n]/u.test(input.sourceRoot)
  ) {
    throw bundleError();
  }
  const relativeFiles = [...input.relativeFiles].sort(compareOrdinal);
  if (
    relativeFiles.length < 1 ||
    relativeFiles.length > MAX_BUNDLE_FILES ||
    relativeFiles.some((candidate) => !isSafeRelativePath(candidate)) ||
    new Set(relativeFiles).size !== relativeFiles.length
  ) {
    throw bundleError();
  }

  const root = await realpath(input.sourceRoot);
  const files: Array<z.infer<typeof bundleFileSchema>> = [];
  let totalByteCount = 0;
  for (const relativePath of relativeFiles) {
    const candidate = path.win32.join(root, ...relativePath.split("/"));
    const resolved = await realpath(candidate);
    assertInside(root, resolved);
    const identity = await hashStableFile(resolved);
    totalByteCount += identity.byteCount;
    if (totalByteCount > MAX_BUNDLE_TOTAL_BYTES) throw bundleError();
    files.push({ relativePath, ...identity });
  }

  return sealRuntimeBundleManifest({
    schemaVersion: RUNTIME_BUNDLE_MANIFEST_SCHEMA_VERSION,
    bundleId: input.bundleId,
    runtimeKind: "codex-jsonl",
    platform: "win32",
    architecture: input.architecture,
    packageName: "@openai/codex",
    packageVersion: input.packageVersion,
    entrypointRelativePath: input.entrypointRelativePath,
    files,
    totalByteCount,
  });
}

export async function verifyRuntimeBundleManifest(
  bundleRoot: string,
  manifest: RuntimeBundleManifest,
): Promise<void> {
  const expected = runtimeBundleManifestSchema.parse(manifest);
  const observed = await captureRuntimeBundleManifest({
    sourceRoot: bundleRoot,
    bundleId: expected.bundleId,
    architecture: expected.architecture,
    packageVersion: expected.packageVersion,
    entrypointRelativePath: expected.entrypointRelativePath,
    relativeFiles: expected.files.map((file) => file.relativePath),
  });
  if (observed.manifestHash !== expected.manifestHash) throw bundleError();
}

async function hashStableFile(
  filename: string,
): Promise<{ sha256: string; byteCount: number }> {
  const handle = await open(filename, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    const before = await handle.stat();
    if (
      !before.isFile() ||
      !Number.isSafeInteger(before.size) ||
      before.size < 1 ||
      before.size > MAX_BUNDLE_FILE_BYTES
    ) {
      throw bundleError();
    }
    const hash = createHash("sha256");
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.byteLength, before.size - offset),
        offset,
      );
      if (bytesRead < 1) throw bundleError();
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw bundleError();
    }
    return { sha256: hash.digest("hex"), byteCount: offset };
  } finally {
    buffer.fill(0);
    await handle.close().catch(() => undefined);
  }
}

function assertInside(root: string, candidate: string): void {
  const relative = path.win32.relative(root, candidate);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.win32.sep}`) ||
    path.win32.isAbsolute(relative)
  ) {
    throw bundleError();
  }
}

function manifestPayload(
  value: RuntimeBundleManifest,
): RuntimeBundleManifestPayload {
  return {
    schemaVersion: value.schemaVersion,
    bundleId: value.bundleId,
    runtimeKind: value.runtimeKind,
    platform: value.platform,
    architecture: value.architecture,
    packageName: value.packageName,
    packageVersion: value.packageVersion,
    entrypointRelativePath: value.entrypointRelativePath,
    files: value.files.map((file) => ({ ...file })),
    totalByteCount: value.totalByteCount,
  };
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSafeRelativePath(candidate: string): boolean {
  return (
    SAFE_RELATIVE_PATH.test(candidate) &&
    candidate.split("/").every((segment) => segment !== "." && segment !== "..")
  );
}

function bundleError(): AgentHostError {
  return new AgentHostError(
    "runtime_bundle_identity_invalid",
    "The runtime bundle identity could not be verified.",
    503,
  );
}
