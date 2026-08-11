import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundleId = "deployment-health-1.0.1-win32-x64";
const bundleRoot = path.join(root, ".ari-build", "managed-tools", bundleId);
const executable = path.join(bundleRoot, "bin", "mcp-server.exe");
const bytes = await readFile(executable);
const identity = {
  relativePath: "bin/mcp-server.exe",
  sha256: sha256(bytes),
  byteCount: (await stat(executable)).size,
};
bytes.fill(0);
const payload = {
  schemaVersion: 1,
  bundleId,
  runtimeKind: "mcp-stdio",
  platform: "win32",
  architecture: "x64",
  packageName: "ari-deployment-health-runner",
  packageVersion: "1.0.1",
  protocolVersion: "2025-06-18",
  entrypointRelativePath: identity.relativePath,
  files: [identity],
  totalByteCount: identity.byteCount,
};
const manifestHash = sha256(Buffer.from(canonicalJson(payload), "utf8"));
const manifest = { ...payload, manifestHash };
await writeFile(
  path.join(bundleRoot, "bundle-manifest.json"),
  JSON.stringify(manifest),
  "utf8",
);

const catalogDirectory = path.join(
  root,
  ".ari-build",
  "managed-tools",
  "tool-catalogs",
);
await mkdir(catalogDirectory, { recursive: true });
const catalogPath = path.join(
  catalogDirectory,
  "deployment-health-catalog.json",
);
const catalog = {
  schemaVersion: 1,
  catalogId: "catalog:deployment-health",
  revision: 1,
  commands: [{
    commandRef: "server-command:mcp:deployment-health",
    bundleId,
    bundleManifestHash: manifestHash,
    protocolVersion: "2025-06-18",
    enabled: true,
  }],
  updatedAt: new Date().toISOString(),
};
const catalogBytes = Buffer.from(JSON.stringify(catalog), "utf8");
await writeFile(catalogPath, catalogBytes);
const catalogSha256 = sha256(catalogBytes);
catalogBytes.fill(0);
process.stdout.write(JSON.stringify({
  schemaVersion: 1,
  bundleId,
  bundleRoot,
  manifestHash,
  catalogPath,
  catalogSha256,
  productionReady: false,
}));

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
