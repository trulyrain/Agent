import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import path from "node:path";

export const WINDOWS_RUNTIME_BROKER_ADDON_FILENAME =
  "ari-windows-pipe-client.node";
export const WINDOWS_RUNTIME_BROKER_ADDON_MANIFEST_FILENAME =
  "ari-windows-pipe-client.manifest.json";
export const WINDOWS_RUNTIME_BROKER_ADDON_POINTER_FILENAME =
  "node-addon-current.json";

const MAX_POINTER_BYTES = 4_096;
const MAX_MANIFEST_BYTES = 4_096;
const MAX_ADDON_BYTES = 64 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

interface AddonManifest {
  schemaVersion: 1;
  filename: typeof WINDOWS_RUNTIME_BROKER_ADDON_FILENAME;
  sha256: string;
  architecture: string;
  nodeAbi: string;
  napiVersion: number;
  runtimeLaunchEnabled: false;
  productionReady: false;
}

interface InstalledAddonPointer {
  schemaVersion: 1;
  relativeDirectory: string;
  addonSha256: string;
  runtimeLaunchEnabled: false;
  productionReady: false;
}

export interface VerifiedWindowsRuntimeBrokerAddon {
  addonPath: string;
  addonSha256: string;
  manifestPath: string;
  trustMode: "installed" | "development";
  runtimeLaunchEnabled: false;
  productionReady: false;
}

export interface ResolveWindowsRuntimeBrokerAddonOptions {
  installRoot?: string;
  developmentRoot?: string;
  production?: boolean;
  architecture?: string;
  nodeAbi?: string;
  napiVersion?: number;
}

export class WindowsRuntimeBrokerAddonError extends Error {
  constructor(readonly code: "addon_unavailable" | "addon_invalid") {
    super("The Windows Runtime Broker addon failed closed.");
    this.name = "WindowsRuntimeBrokerAddonError";
  }
}

export function resolveWindowsRuntimeBrokerAddon(
  input: ResolveWindowsRuntimeBrokerAddonOptions = {},
): VerifiedWindowsRuntimeBrokerAddon {
  const installRoot =
    input.installRoot ??
    path.join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "Ari Runtime Broker",
    );
  const developmentRoot =
    input.developmentRoot ??
    path.resolve(__dirname, "..", "..", "windows-runtime-broker");
  const production = input.production ?? process.env.NODE_ENV === "production";
  const expected = {
    architecture: input.architecture ?? process.arch,
    nodeAbi: input.nodeAbi ?? process.versions.modules,
    napiVersion: input.napiVersion ?? Number(process.versions.napi),
  };
  if (
    !path.isAbsolute(installRoot) ||
    !path.isAbsolute(developmentRoot) ||
    !expected.architecture ||
    !expected.nodeAbi ||
    !Number.isSafeInteger(expected.napiVersion) ||
    expected.napiVersion < 1
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }

  const pointerPath = path.join(
    installRoot,
    WINDOWS_RUNTIME_BROKER_ADDON_POINTER_FILENAME,
  );
  const pointerState = safeLstat(pointerPath);
  if (pointerState !== undefined) {
    try {
      validateDirectory(installRoot);
      validateRegularFile(pointerPath, MAX_POINTER_BYTES);
      const pointer = parseStrictPointer(readStableFile(pointerPath, MAX_POINTER_BYTES));
      const expectedRelativeDirectory = `addons/${pointer.addonSha256}`;
      if (pointer.relativeDirectory !== expectedRelativeDirectory) {
        throw new WindowsRuntimeBrokerAddonError("addon_invalid");
      }
      const directory = path.resolve(
        installRoot,
        ...pointer.relativeDirectory.split("/"),
      );
      assertWithinRoot(installRoot, directory);
      validateDirectory(path.join(installRoot, "addons"));
      validateDirectory(directory);
      assertRealPath(directory, directory);
      const verified = verifyAddonDirectory(directory, expected);
      if (verified.addonSha256 !== pointer.addonSha256) {
        throw new WindowsRuntimeBrokerAddonError("addon_invalid");
      }
      return { ...verified, trustMode: "installed" };
    } catch (error) {
      if (error instanceof WindowsRuntimeBrokerAddonError) throw error;
      throw new WindowsRuntimeBrokerAddonError("addon_invalid");
    }
  }

  if (production) {
    throw new WindowsRuntimeBrokerAddonError("addon_unavailable");
  }
  try {
    validateDirectory(developmentRoot);
    return {
      ...verifyAddonDirectory(developmentRoot, expected),
      trustMode: "development",
    };
  } catch (error) {
    if (error instanceof WindowsRuntimeBrokerAddonError) throw error;
    throw new WindowsRuntimeBrokerAddonError("addon_unavailable");
  }
}

function verifyAddonDirectory(
  directory: string,
  expected: {
    architecture: string;
    nodeAbi: string;
    napiVersion: number;
  },
): Omit<VerifiedWindowsRuntimeBrokerAddon, "trustMode"> {
  const addonPath = path.join(directory, WINDOWS_RUNTIME_BROKER_ADDON_FILENAME);
  const manifestPath = path.join(
    directory,
    WINDOWS_RUNTIME_BROKER_ADDON_MANIFEST_FILENAME,
  );
  assertWithinRoot(directory, addonPath);
  assertWithinRoot(directory, manifestPath);
  validateRegularFile(addonPath, MAX_ADDON_BYTES);
  validateRegularFile(manifestPath, MAX_MANIFEST_BYTES);
  assertRealPath(addonPath, addonPath);
  assertRealPath(manifestPath, manifestPath);

  const manifestBytes = readStableFile(manifestPath, MAX_MANIFEST_BYTES);
  const addonBytes = readStableFile(addonPath, MAX_ADDON_BYTES);
  try {
    const manifest = parseStrictManifest(manifestBytes);
    const digest = createHash("sha256").update(addonBytes).digest("hex");
    if (
      manifest.sha256 !== digest ||
      manifest.architecture !== expected.architecture ||
      manifest.nodeAbi !== expected.nodeAbi ||
      manifest.napiVersion !== expected.napiVersion
    ) {
      throw new WindowsRuntimeBrokerAddonError("addon_invalid");
    }
    return {
      addonPath,
      addonSha256: digest,
      manifestPath,
      runtimeLaunchEnabled: false,
      productionReady: false,
    };
  } finally {
    manifestBytes.fill(0);
    addonBytes.fill(0);
  }
}

function parseStrictPointer(bytes: Buffer): InstalledAddonPointer {
  const value = parseJson(bytes);
  const expectedKeys = [
    "addonSha256",
    "productionReady",
    "relativeDirectory",
    "runtimeLaunchEnabled",
    "schemaVersion",
  ];
  if (
    !isStrictRecord(value, expectedKeys) ||
    value.schemaVersion !== 1 ||
    typeof value.addonSha256 !== "string" ||
    !SHA256_PATTERN.test(value.addonSha256) ||
    typeof value.relativeDirectory !== "string" ||
    !/^addons\/[a-f0-9]{64}$/u.test(value.relativeDirectory) ||
    value.runtimeLaunchEnabled !== false ||
    value.productionReady !== false
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
  return value as unknown as InstalledAddonPointer;
}

function parseStrictManifest(bytes: Buffer): AddonManifest {
  const value = parseJson(bytes);
  const expectedKeys = [
    "architecture",
    "filename",
    "napiVersion",
    "nodeAbi",
    "productionReady",
    "runtimeLaunchEnabled",
    "schemaVersion",
    "sha256",
  ];
  if (
    !isStrictRecord(value, expectedKeys) ||
    value.schemaVersion !== 1 ||
    value.filename !== WINDOWS_RUNTIME_BROKER_ADDON_FILENAME ||
    typeof value.sha256 !== "string" ||
    !SHA256_PATTERN.test(value.sha256) ||
    typeof value.architecture !== "string" ||
    value.architecture.length < 1 ||
    typeof value.nodeAbi !== "string" ||
    !/^[0-9]+$/u.test(value.nodeAbi) ||
    !Number.isSafeInteger(value.napiVersion) ||
    (value.napiVersion as number) < 1 ||
    value.runtimeLaunchEnabled !== false ||
    value.productionReady !== false
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
  return value as unknown as AddonManifest;
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function isStrictRecord(
  value: unknown,
  expectedKeys: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify([...expectedKeys].sort())
  );
}

function safeLstat(candidate: string): Stats | undefined {
  try {
    return lstatSync(candidate);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return undefined;
    }
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function validateDirectory(candidate: string): void {
  const stat = safeLstat(candidate);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function validateRegularFile(candidate: string, maximumBytes: number): void {
  const stat = safeLstat(candidate);
  if (
    !stat?.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size < 1 ||
    stat.size > maximumBytes
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function readStableFile(candidate: string, maximumBytes: number): Buffer {
  const before = lstatSync(candidate);
  const bytes = readFileSync(candidate);
  const after = lstatSync(candidate);
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength > maximumBytes ||
    !sameFileState(before, after) ||
    bytes.byteLength !== after.size
  ) {
    bytes.fill(0);
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
  return bytes;
}

function sameFileState(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.nlink === 1 &&
    right.nlink === 1
  );
}

function assertWithinRoot(root: string, candidate: string): void {
  const normalizedRoot = normalizeForComparison(path.resolve(root));
  const normalizedCandidate = normalizeForComparison(path.resolve(candidate));
  if (
    normalizedCandidate !== normalizedRoot &&
    !normalizedCandidate.startsWith(
      normalizedRoot + normalizeForComparison(path.sep),
    )
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function assertRealPath(candidate: string, expected: string): void {
  const actual = realpathSync.native(candidate);
  if (
    normalizeForComparison(actual) !==
    normalizeForComparison(path.resolve(expected))
  ) {
    throw new WindowsRuntimeBrokerAddonError("addon_invalid");
  }
}

function normalizeForComparison(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}
