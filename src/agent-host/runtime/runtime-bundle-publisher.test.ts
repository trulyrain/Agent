import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { captureRuntimeBundleManifest } from "./runtime-bundle-manifest";
import { publishRuntimeBundle } from "./runtime-bundle-publisher";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe.runIf(process.platform === "win32")("runtime bundle publisher", () => {
  it("publishes a verified immutable candidate through an atomic directory rename", async () => {
    const { source, output } = await fixture();
    const manifest = await captureRuntimeBundleManifest({
      sourceRoot: source,
      bundleId: "codex-test-win32-x64",
      architecture: "x64",
      packageVersion: "1.0.0-win32-x64",
      entrypointRelativePath: "bin/codex.exe",
      relativeFiles: ["bin/codex.exe", "resources/runner.exe"],
    });

    await expect(
      publishRuntimeBundle({
        sourceRoot: source,
        outputRoot: output,
        manifest,
        stagingId: "candidate1",
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      bundleId: manifest.bundleId,
      manifestHash: manifest.manifestHash,
      fileCount: 2,
      totalByteCount: manifest.totalByteCount,
    });
    await expect(
      publishRuntimeBundle({
        sourceRoot: source,
        outputRoot: output,
        manifest,
        stagingId: "candidate2",
      }),
    ).rejects.toMatchObject({ code: "runtime_bundle_publish_failed" });
  });

  it("removes staging data after copied-file verification fails", async () => {
    const { source, output } = await fixture();
    const manifest = await captureRuntimeBundleManifest({
      sourceRoot: source,
      bundleId: "codex-failure-test",
      architecture: "x64",
      packageVersion: "1.0.0",
      entrypointRelativePath: "bin/codex.exe",
      relativeFiles: ["bin/codex.exe"],
    });
    await writeFile(path.join(source, "bin", "codex.exe"), "drift", "utf8");

    await expect(
      publishRuntimeBundle({
        sourceRoot: source,
        outputRoot: output,
        manifest,
        stagingId: "failure1",
      }),
    ).rejects.toMatchObject({ code: "runtime_bundle_publish_failed" });
    await expect(
      mkdir(path.join(output, ".staging-failure1"), { recursive: false }),
    ).resolves.toBeUndefined();
  });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-bundle-publish-"));
  roots.push(root);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  await mkdir(path.join(source, "bin"), { recursive: true });
  await mkdir(path.join(source, "resources"), { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(path.join(source, "bin", "codex.exe"), "codex", "utf8");
  await writeFile(path.join(source, "resources", "runner.exe"), "runner", "utf8");
  return { source, output };
}
