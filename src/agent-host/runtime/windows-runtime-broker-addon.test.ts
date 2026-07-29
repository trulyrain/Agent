import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  resolveWindowsRuntimeBrokerAddon,
  WindowsRuntimeBrokerAddonError,
} from "./windows-runtime-broker-addon";

const roots: string[] = [];
const ABI = "115";
const NAPI = 9;

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Windows Runtime Broker immutable addon resolution", () => {
  it("accepts a verified development artifact outside production", () => {
    const root = temporaryRoot();
    const developmentRoot = path.join(root, "development");
    const digest = writeAddon(developmentRoot);

    expect(resolveFor(root, developmentRoot)).toMatchObject({
      addonSha256: digest,
      trustMode: "development",
      runtimeLaunchEnabled: false,
      productionReady: false,
    });
  });

  it("uses a hash-addressed installed artifact in production", () => {
    const root = temporaryRoot();
    const installRoot = path.join(root, "installed");
    const developmentRoot = path.join(root, "development");
    writeAddon(developmentRoot, "untrusted development bytes");
    const digest = installAddon(installRoot);

    const resolved = resolveFor(installRoot, developmentRoot, true);
    expect(resolved.trustMode).toBe("installed");
    expect(resolved.addonSha256).toBe(digest);
    expect(resolved.addonPath).toBe(
      path.join(
        installRoot,
        "addons",
        digest,
        "ari-windows-pipe-client.node",
      ),
    );
  });

  it("does not fall back when an installed pointer is corrupt", () => {
    const root = temporaryRoot();
    const installRoot = path.join(root, "installed");
    const developmentRoot = path.join(root, "development");
    writeAddon(developmentRoot);
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(
      path.join(installRoot, "node-addon-current.json"),
      JSON.stringify({
        schemaVersion: 1,
        relativeDirectory: "../development",
        addonSha256: "0".repeat(64),
        runtimeLaunchEnabled: false,
        productionReady: false,
      }),
    );

    expect(() => resolveFor(installRoot, developmentRoot)).toThrowError(
      WindowsRuntimeBrokerAddonError,
    );
  });

  it("rejects manifest hash, ABI, and undeclared fields", () => {
    for (const mutation of [
      { sha256: "0".repeat(64) },
      { nodeAbi: "999" },
      { unexpected: true },
    ]) {
      const root = temporaryRoot();
      const developmentRoot = path.join(root, "development");
      writeAddon(developmentRoot, "addon", mutation);
      expect(() => resolveFor(root, developmentRoot)).toThrowError(
        WindowsRuntimeBrokerAddonError,
      );
    }
  });

  it("rejects hard-linked addon files", () => {
    const root = temporaryRoot();
    const developmentRoot = path.join(root, "development");
    writeAddon(developmentRoot);
    linkSync(
      path.join(developmentRoot, "ari-windows-pipe-client.node"),
      path.join(root, "second-link.node"),
    );

    expect(() => resolveFor(root, developmentRoot)).toThrowError(
      WindowsRuntimeBrokerAddonError,
    );
  });

  it("rejects a junction in the installed hash path", () => {
    const root = temporaryRoot();
    const installRoot = path.join(root, "installed");
    const outside = path.join(root, "outside");
    const digest = writeAddon(outside);
    mkdirSync(path.join(installRoot, "addons"), { recursive: true });
    symlinkSync(
      outside,
      path.join(installRoot, "addons", digest),
      process.platform === "win32" ? "junction" : "dir",
    );
    writePointer(installRoot, digest);

    expect(() => resolveFor(installRoot, path.join(root, "missing"))).toThrowError(
      WindowsRuntimeBrokerAddonError,
    );
  });

  it("requires an installed pointer in production", () => {
    const root = temporaryRoot();
    const developmentRoot = path.join(root, "development");
    writeAddon(developmentRoot);

    expect(() => resolveFor(root, developmentRoot, true)).toThrowError(
      WindowsRuntimeBrokerAddonError,
    );
  });
});

function temporaryRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "ari-addon-"));
  roots.push(root);
  return root;
}

function resolveFor(
  installRoot: string,
  developmentRoot: string,
  production = false,
) {
  return resolveWindowsRuntimeBrokerAddon({
    installRoot,
    developmentRoot,
    production,
    architecture: "x64",
    nodeAbi: ABI,
    napiVersion: NAPI,
  });
}

function installAddon(installRoot: string): string {
  const bytes = Buffer.from("installed addon bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  writeAddon(path.join(installRoot, "addons", digest), bytes);
  writePointer(installRoot, digest);
  return digest;
}

function writePointer(installRoot: string, digest: string): void {
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(
    path.join(installRoot, "node-addon-current.json"),
    JSON.stringify({
      schemaVersion: 1,
      relativeDirectory: `addons/${digest}`,
      addonSha256: digest,
      runtimeLaunchEnabled: false,
      productionReady: false,
    }),
  );
}

function writeAddon(
  directory: string,
  contents: string | Buffer = "addon bytes",
  manifestMutation: Record<string, unknown> = {},
): string {
  mkdirSync(directory, { recursive: true });
  const bytes = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  const digest = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(directory, "ari-windows-pipe-client.node"), bytes);
  writeFileSync(
    path.join(directory, "ari-windows-pipe-client.manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      filename: "ari-windows-pipe-client.node",
      sha256: digest,
      architecture: "x64",
      nodeAbi: ABI,
      napiVersion: NAPI,
      runtimeLaunchEnabled: false,
      productionReady: false,
      ...manifestMutation,
    }),
  );
  return digest;
}
