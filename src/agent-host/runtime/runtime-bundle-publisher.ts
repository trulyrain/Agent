import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";

import { AgentHostError } from "../errors";
import {
  runtimeBundleManifestSchema,
  verifyRuntimeBundleManifest,
  type RuntimeBundleManifest,
} from "./runtime-bundle-manifest";

export interface PublishedRuntimeBundle {
  schemaVersion: 1;
  bundleId: string;
  manifestHash: string;
  fileCount: number;
  totalByteCount: number;
}

/**
 * Copies an already captured manifest into a same-volume staging directory,
 * re-hashes the complete copy, writes the manifest exclusively, then publishes
 * it with one directory rename. ACL hardening remains the native installer's
 * responsibility; callers must not expose the returned root to the browser.
 */
export async function publishRuntimeBundle(input: {
  sourceRoot: string;
  outputRoot: string;
  manifest: RuntimeBundleManifest;
  stagingId: string;
}): Promise<PublishedRuntimeBundle> {
  if (process.platform !== "win32") throw publisherError();
  const manifest = runtimeBundleManifestSchema.parse(input.manifest);
  assertIdentifier(input.stagingId);
  assertAbsoluteLocal(input.sourceRoot);
  assertAbsoluteLocal(input.outputRoot);
  await mkdir(input.outputRoot, { recursive: true });
  const [sourceRoot, outputRoot] = await Promise.all([
    realpath(input.sourceRoot),
    realpath(input.outputRoot),
  ]);
  assertDisjoint(sourceRoot, outputRoot);
  const finalRoot = path.win32.join(outputRoot, manifest.bundleId);
  const stagingRoot = path.win32.join(
    outputRoot,
    `.staging-${input.stagingId}`,
  );
  assertDirectChild(outputRoot, finalRoot);
  assertDirectChild(outputRoot, stagingRoot);

  await mkdir(stagingRoot, { recursive: false });
  let published = false;
  try {
    for (const file of manifest.files) {
      const source = path.win32.join(
        sourceRoot,
        ...file.relativePath.split("/"),
      );
      const destination = path.win32.join(
        stagingRoot,
        ...file.relativePath.split("/"),
      );
      assertInside(sourceRoot, await realpath(source));
      await mkdir(path.win32.dirname(destination), { recursive: true });
      await copyFile(source, destination, constants.COPYFILE_EXCL);
    }
    await verifyRuntimeBundleManifest(stagingRoot, manifest);
    const manifestFile = await open(
      path.win32.join(stagingRoot, "bundle-manifest.json"),
      "wx",
    );
    try {
      await manifestFile.writeFile(`${JSON.stringify(manifest)}\n`, "utf8");
      await manifestFile.sync();
    } finally {
      await manifestFile.close();
    }
    await rename(stagingRoot, finalRoot);
    published = true;
    return Object.freeze({
      schemaVersion: 1,
      bundleId: manifest.bundleId,
      manifestHash: manifest.manifestHash,
      fileCount: manifest.files.length,
      totalByteCount: manifest.totalByteCount,
    });
  } catch {
    throw publisherError();
  } finally {
    if (!published) {
      assertDirectChild(outputRoot, stagingRoot);
      await rm(stagingRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) {
    throw publisherError();
  }
}

function assertAbsoluteLocal(candidate: string): void {
  if (
    typeof candidate !== "string" ||
    !path.win32.isAbsolute(candidate) ||
    candidate.startsWith("\\\\") ||
    /[\0\r\n]/u.test(candidate)
  ) {
    throw publisherError();
  }
}

function assertDisjoint(source: string, output: string): void {
  const outputFromSource = path.win32.relative(source, output);
  const sourceFromOutput = path.win32.relative(output, source);
  if (
    !outputFromSource ||
    !sourceFromOutput ||
    isInsideRelative(outputFromSource) ||
    isInsideRelative(sourceFromOutput)
  ) {
    throw publisherError();
  }
}

function assertDirectChild(root: string, candidate: string): void {
  const relative = path.win32.relative(root, candidate);
  if (!relative || relative.includes(path.win32.sep) || path.win32.isAbsolute(relative)) {
    throw publisherError();
  }
}

function assertInside(root: string, candidate: string): void {
  if (!isInsideRelative(path.win32.relative(root, candidate))) {
    throw publisherError();
  }
}

function isInsideRelative(relative: string): boolean {
  return (
    Boolean(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.win32.sep}`) &&
    !path.win32.isAbsolute(relative)
  );
}

function publisherError(): AgentHostError {
  return new AgentHostError(
    "runtime_bundle_publish_failed",
    "The runtime bundle could not be published safely.",
    503,
  );
}
