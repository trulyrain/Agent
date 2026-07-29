import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  captureRuntimeBundleManifest,
  verifyRuntimeBundleManifest,
} from "../.ari-build/agent-host/runtime/runtime-bundle-manifest.js";

if (process.platform !== "win32") {
  throw new Error("The installed Codex runtime bundle audit is Windows-only.");
}

const packageRoot =
  process.env.ARI_CODEX_PACKAGE_ROOT ??
  "C:\\Program Files\\nodejs\\node_modules\\@openai\\codex";
const platformPackageRoot = path.join(
  packageRoot,
  "node_modules",
  "@openai",
  "codex-win32-x64",
);
const vendorRoot = path.join(
  platformPackageRoot,
  "vendor",
  "x86_64-pc-windows-msvc",
);
const packageJson = JSON.parse(
  await readFile(path.join(platformPackageRoot, "package.json"), "utf8"),
);
if (
  packageJson?.name !== "@openai/codex" ||
  typeof packageJson?.version !== "string"
) {
  throw new Error("The installed Codex platform package is invalid.");
}

const relativeFiles = [
  "bin/codex-code-mode-host.exe",
  "bin/codex.exe",
  "codex-package.json",
  "codex-path/rg.exe",
  "codex-resources/codex-command-runner.exe",
  "codex-resources/codex-windows-sandbox-setup.exe",
];
const manifest = await captureRuntimeBundleManifest({
  sourceRoot: vendorRoot,
  bundleId: `codex-${packageJson.version}`,
  architecture: "x64",
  packageVersion: packageJson.version,
  entrypointRelativePath: "bin/codex.exe",
  relativeFiles,
});
await verifyRuntimeBundleManifest(vendorRoot, manifest);

process.stdout.write(
  `${JSON.stringify({
    bundleId: manifest.bundleId,
    packageVersion: manifest.packageVersion,
    manifestHash: manifest.manifestHash,
    fileCount: manifest.files.length,
    totalByteCount: manifest.totalByteCount,
    verified: true,
    realProviderCalls: 0,
  })}\n`,
);
