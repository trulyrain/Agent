import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const bundleId = "deployment-health-1.0.1-win32-x64";
const bundleRoot = path.join(root, ".ari-build", "managed-tools", bundleId);
const manifestPath = path.join(bundleRoot, "bundle-manifest.json");
const executablePath = path.join(bundleRoot, "bin", "mcp-server.exe");
const catalogPath = path.join(
  root,
  ".ari-build",
  "managed-tools",
  "tool-catalogs",
  "deployment-health-catalog.json",
);

const manifestBytes = await readFile(manifestPath);
const executableBytes = await readFile(executablePath);
const catalogBytes = await readFile(catalogPath);
try {
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const catalog = JSON.parse(catalogBytes.toString("utf8"));
  const { manifestHash, ...manifestPayload } = manifest;
  const computedManifestHash = sha256(
    Buffer.from(canonicalJson(manifestPayload), "utf8"),
  );
  const executableHash = sha256(executableBytes);
  const executableStat = await stat(executablePath);
  const catalogHash = sha256(catalogBytes);
  const command = catalog?.commands?.[0];
  const ready = manifest?.schemaVersion === 1 &&
    manifest?.bundleId === bundleId &&
    manifest?.runtimeKind === "mcp-stdio" &&
    manifest?.platform === "win32" &&
    manifest?.architecture === "x64" &&
    manifest?.protocolVersion === "2025-06-18" &&
    manifest?.entrypointRelativePath === "bin/mcp-server.exe" &&
    manifest?.files?.length === 1 &&
    manifest.files[0]?.relativePath === "bin/mcp-server.exe" &&
    manifest.files[0]?.sha256 === executableHash &&
    manifest.files[0]?.byteCount === executableStat.size &&
    manifest?.totalByteCount === executableStat.size &&
    manifestHash === computedManifestHash &&
    catalog?.schemaVersion === 1 &&
    catalog?.catalogId === "catalog:deployment-health" &&
    catalog?.revision === 1 &&
    catalog?.commands?.length === 1 &&
    command?.commandRef === "server-command:mcp:deployment-health" &&
    command?.bundleId === bundleId &&
    command?.bundleManifestHash === manifestHash &&
    command?.protocolVersion === "2025-06-18" &&
    command?.enabled === true;
  const result = {
    schemaVersion: 1,
    readyForInstallation: ready,
    bundleId,
    manifestHash: computedManifestHash,
    catalogSha256: catalogHash,
    executableSha256: executableHash,
    fileCount: manifest?.files?.length ?? 0,
    installed: false,
    productionReady: false,
  };
  process.stdout.write(JSON.stringify(result));
  if (!ready) process.exitCode = 2;
} finally {
  manifestBytes.fill(0);
  executableBytes.fill(0);
  catalogBytes.fill(0);
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
