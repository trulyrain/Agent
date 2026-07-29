import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  PinnedCodexEntrypointVerifier,
  captureCodexEntrypointIdentity,
  type CodexEntrypointDescriptor,
} from "./entrypoint-identity";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("PinnedCodexEntrypointVerifier", () => {
  it("pins executable, entrypoint, package name/version and canonical argv", async () => {
    const fixture = await entrypointFixture();
    const identity = await captureCodexEntrypointIdentity(
      fixture.descriptor,
    );
    const verifier = new PinnedCodexEntrypointVerifier(identity);

    const verified = await verifier.verify(fixture.descriptor);

    expect(verified).toEqual({
      executable: identity.executable.realpath,
      prefixArgs: identity.prefixArgs,
      identityHash: identity.identityHash,
      executionIsolation: "hash-verified-mutable",
    });
    expect(identity.entrypoint).toMatchObject({
      argumentIndex: 0,
      realpath: verified.prefixArgs[0],
    });
    expect(identity.package).toMatchObject({
      name: "@openai/codex",
      version: "1.2.3",
    });
    expect(identity.executionClosure).toHaveLength(1);
    expect(identity.executionClosure?.[0].realpath).toBe(
      fixture.nativeBinary,
    );
    expect(identity.executable.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(identity.entrypoint?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(JSON.stringify(identity))).toEqual({
      schemaVersion: 1,
      identityHash: identity.identityHash,
    });
    expect({ ...identity }).toEqual({});
    expect(inspect(identity)).not.toContain(fixture.root);
    expect(JSON.stringify(verifier)).not.toContain(fixture.root);
    expect(JSON.stringify(verifier)).not.toContain(fixture.executable);
    expect(JSON.stringify(verifier)).not.toContain(fixture.entrypoint);
  });

  it("fails closed when entrypoint content changes after the boot pin", async () => {
    const fixture = await entrypointFixture();
    const identity = await captureCodexEntrypointIdentity(
      fixture.descriptor,
    );
    const verifier = new PinnedCodexEntrypointVerifier(identity);
    await writeFile(
      fixture.entrypoint,
      "changed-entrypoint-content",
      "utf8",
    );

    const error = await captureError(
      verifier.verify(fixture.descriptor),
    );

    expect(error).toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
    expect(String(error)).not.toContain("changed-entrypoint-content");
    expect(JSON.stringify(error)).not.toContain(fixture.root);
  });

  it("rejects package identity drift even when executable files are unchanged", async () => {
    const fixture = await entrypointFixture();
    const identity = await captureCodexEntrypointIdentity(
      fixture.descriptor,
    );
    const verifier = new PinnedCodexEntrypointVerifier(identity);
    await writeFile(
      fixture.packageJson,
      JSON.stringify({
        name: "@openai/codex",
        version: "1.2.4",
      }),
      "utf8",
    );

    await expect(
      verifier.verify(fixture.descriptor),
    ).rejects.toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
  });

  it("rejects native execution-closure drift", async () => {
    const fixture = await entrypointFixture();
    const identity = await captureCodexEntrypointIdentity(
      fixture.descriptor,
    );
    const verifier = new PinnedCodexEntrypointVerifier(identity);
    await writeFile(
      fixture.nativeBinary,
      "changed-native-codex-binary",
      "utf8",
    );

    await expect(
      verifier.verify(fixture.descriptor),
    ).rejects.toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
  });

  it("rejects a descriptor that names a different package", async () => {
    const fixture = await entrypointFixture();

    await expect(
      captureCodexEntrypointIdentity({
        ...fixture.descriptor,
        expectedPackageName: "@other/package",
      }),
    ).rejects.toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
  });

  it("rejects an executable outside every approved local trusted root", async () => {
    const fixture = await entrypointFixture();

    await expect(
      captureCodexEntrypointIdentity({
        ...fixture.descriptor,
        trustedRoots: [fixture.packageRoot],
      }),
    ).rejects.toMatchObject({
      code: "runtime_entrypoint_identity_invalid",
      status: 503,
    });
  });
});

async function entrypointFixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ari-codex-entrypoint-"),
  );
  temporaryDirectories.push(root);
  const packageRoot = path.join(root, "codex-package");
  await mkdir(packageRoot, { recursive: true });
  const executable = path.join(
    root,
    process.platform === "win32" ? "node.exe" : "node",
  );
  const entrypoint = path.join(packageRoot, "cli.js");
  const nativeBinary = path.join(
    packageRoot,
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  const packageJson = path.join(packageRoot, "package.json");
  await Promise.all([
    writeFile(executable, "synthetic-node-binary", "utf8"),
    writeFile(entrypoint, "synthetic-codex-entrypoint", "utf8"),
    writeFile(nativeBinary, "synthetic-native-codex-binary", "utf8"),
    writeFile(
      packageJson,
      JSON.stringify({
        name: "@openai/codex",
        version: "1.2.3",
      }),
      "utf8",
    ),
  ]);
  const descriptor: CodexEntrypointDescriptor = {
    executable,
    prefixArgs: [entrypoint],
    platform: process.platform,
    trustedRoots: [root],
    entrypointArgIndex: 0,
    packageRoot,
    expectedPackageName: "@openai/codex",
    executionClosureFiles: [nativeBinary],
  };
  return {
    root,
    executable,
    entrypoint,
    packageJson,
    nativeBinary,
    packageRoot,
    descriptor,
  };
}

async function captureError(promise: Promise<unknown>) {
  try {
    await promise;
    throw new Error("Expected rejection.");
  } catch (error) {
    return error;
  }
}
