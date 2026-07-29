import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  captureRuntimeBundleManifest,
  runtimeBundleManifestSchema,
  verifyRuntimeBundleManifest,
} from "./runtime-bundle-manifest";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe.runIf(process.platform === "win32")("runtime bundle manifest", () => {
  it("captures a sorted path-free manifest and verifies the published copy", async () => {
    const root = await fixture();
    const manifest = await captureRuntimeBundleManifest({
      sourceRoot: root,
      bundleId: "codex-0.144.4-win32-x64",
      architecture: "x64",
      packageVersion: "0.144.4-win32-x64",
      entrypointRelativePath: "bin/codex.exe",
      relativeFiles: ["resources/runner.exe", "bin/codex.exe"],
    });

    expect(runtimeBundleManifestSchema.parse(manifest)).toEqual(manifest);
    expect(manifest.files.map((file) => file.relativePath)).toEqual([
      "bin/codex.exe",
      "resources/runner.exe",
    ]);
    expect(JSON.stringify(manifest)).not.toContain(root);
    await expect(verifyRuntimeBundleManifest(root, manifest)).resolves.toBeUndefined();
  });

  it("fails closed on file drift and path traversal", async () => {
    const root = await fixture();
    const manifest = await captureRuntimeBundleManifest({
      sourceRoot: root,
      bundleId: "codex-test",
      architecture: "x64",
      packageVersion: "1.0.0",
      entrypointRelativePath: "bin/codex.exe",
      relativeFiles: ["bin/codex.exe"],
    });
    await writeFile(path.join(root, "bin", "codex.exe"), "drift", "utf8");
    await expect(verifyRuntimeBundleManifest(root, manifest)).rejects.toMatchObject({
      code: "runtime_bundle_identity_invalid",
      status: 503,
    });
    await expect(
      captureRuntimeBundleManifest({
        sourceRoot: root,
        bundleId: "codex-test",
        architecture: "x64",
        packageVersion: "1.0.0",
        entrypointRelativePath: "../escape.exe",
        relativeFiles: ["../escape.exe"],
      }),
    ).rejects.toMatchObject({ code: "runtime_bundle_identity_invalid" });
  });
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-runtime-bundle-"));
  roots.push(root);
  await mkdir(path.join(root, "bin"), { recursive: true });
  await mkdir(path.join(root, "resources"), { recursive: true });
  await writeFile(path.join(root, "bin", "codex.exe"), "codex", "utf8");
  await writeFile(path.join(root, "resources", "runner.exe"), "runner", "utf8");
  return root;
}
