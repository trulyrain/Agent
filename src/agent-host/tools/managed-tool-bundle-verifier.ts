import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { payloadHash } from "../canonical";
import type { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const relativePath = z.string().regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u);
const fileSchema = z.object({ relativePath, sha256: hash, byteCount: z.number().int().positive().max(512 * 1024 * 1024) }).strict();
const payloadSchema = z.object({
  schemaVersion: z.literal(1),
  bundleId: z.string().min(1).max(200),
  runtimeKind: z.literal("mcp-stdio"),
  platform: z.literal("win32"),
  architecture: z.enum(["x64", "arm64"]),
  packageName: z.string().min(1).max(200),
  packageVersion: z.string().min(1).max(80),
  protocolVersion: z.literal("2025-06-18"),
  entrypointRelativePath: z.literal("bin/mcp-server.exe"),
  files: z.array(fileSchema).min(1).max(32),
  totalByteCount: z.number().int().positive().max(1024 * 1024 * 1024),
}).strict();
const manifestSchema = payloadSchema.extend({ manifestHash: hash }).strict();

export function verifyManagedToolCommandBundles(input: {
  catalog: ManagedToolCommandCatalog;
  installRoot: string;
}): void {
  const root = realpathSync(input.installRoot);
  for (const command of input.catalog.snapshot.commands.filter((candidate) => candidate.enabled)) {
    const bundleRoot = checkedChild(root, path.join(root, command.bundleId));
    const manifestPath = checkedChild(bundleRoot, path.join(bundleRoot, "bundle-manifest.json"));
    const manifestBytes = stableBytes(manifestPath, 64 * 1024);
    try {
      const manifest = manifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as unknown);
      const { manifestHash: _manifestHash, ...payloadValue } = manifest;
      const payload = payloadSchema.parse(payloadValue);
      if (manifest.bundleId !== command.bundleId || manifest.protocolVersion !== command.protocolVersion || manifest.manifestHash !== command.bundleManifestHash || payloadHash(payload) !== manifest.manifestHash) throw new Error("Managed Tool bundle identity mismatch.");
      const paths = manifest.files.map((file) => file.relativePath);
      if (new Set(paths).size !== paths.length || JSON.stringify(paths) !== JSON.stringify([...paths].sort()) || !paths.includes(manifest.entrypointRelativePath) || manifest.files.reduce((sum, file) => sum + file.byteCount, 0) !== manifest.totalByteCount) throw new Error("Managed Tool bundle manifest is invalid.");
      for (const file of manifest.files) {
        if (file.relativePath.split("/").some((segment) => segment === "." || segment === "..")) throw new Error("Managed Tool bundle path is invalid.");
        const candidate = checkedChild(bundleRoot, path.join(bundleRoot, ...file.relativePath.split("/")));
        const bytes = stableBytes(candidate, 512 * 1024 * 1024);
        try {
          if (bytes.byteLength !== file.byteCount || createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("Managed Tool bundle bytes changed.");
        } finally { bytes.fill(0); }
      }
    } finally { manifestBytes.fill(0); }
  }
}

function checkedChild(root: string, candidate: string): string {
  const lexical = path.resolve(candidate);
  const relative = path.relative(root, lexical);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Managed Tool bundle leaves the protected root.");
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    if (lstatSync(current).isSymbolicLink()) throw new Error("Managed Tool bundle contains a symbolic link or junction.");
  }
  const resolved = realpathSync(lexical);
  const resolvedRelative = path.relative(root, resolved);
  if (!resolvedRelative || resolvedRelative === ".." || resolvedRelative.startsWith(`..${path.sep}`) || path.isAbsolute(resolvedRelative)) throw new Error("Managed Tool bundle leaves the protected root.");
  return resolved;
}

function stableBytes(filename: string, maximum: number): Buffer {
  const before = lstatSync(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 1 || before.size > maximum) throw new Error("Managed Tool bundle file is invalid.");
  const bytes = readFileSync(filename);
  const after = lstatSync(filename);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
    bytes.fill(0);
    throw new Error("Managed Tool bundle changed during verification.");
  }
  return bytes;
}
