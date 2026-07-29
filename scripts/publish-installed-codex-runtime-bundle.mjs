import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { captureRuntimeBundleManifest } from "../.ari-build/agent-host/runtime/runtime-bundle-manifest.js";
import { publishRuntimeBundle } from "../.ari-build/agent-host/runtime/runtime-bundle-publisher.js";

if (process.platform !== "win32") {
  throw new Error("The installed Codex runtime publisher is Windows-only.");
}
const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageRoot =
  process.env.ARI_CODEX_PACKAGE_ROOT ??
  "C:\\Program Files\\nodejs\\node_modules\\@openai\\codex";
const outputRoot =
  process.env.ARI_RUNTIME_BUNDLE_ROOT ??
  path.join(repositoryRoot, ".ari-build", "runtime-bundles");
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
const receipt = await publishRuntimeBundle({
  sourceRoot: vendorRoot,
  outputRoot,
  manifest,
  stagingId: randomUUID().replaceAll("-", ""),
});
process.stdout.write(
  `${JSON.stringify({
    ...receipt,
    verified: true,
    aclHardened: false,
    installed: false,
    realProviderCalls: 0,
  })}\n`,
);
