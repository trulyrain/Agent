import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { CliConnectionKind } from "@/core/provider-manifests";

const DEFINITIONS: Record<CliConnectionKind, { defaultExecutable: string; npmPackage?: string; npmBin?: string }> = {
  "codex-cli": { defaultExecutable: "codex", npmPackage: "@openai/codex", npmBin: "codex" },
  "gemini-cli": { defaultExecutable: "gemini", npmPackage: "@google/gemini-cli", npmBin: "gemini" },
  "claude-code-cli": { defaultExecutable: "claude", npmPackage: "@anthropic-ai/claude-code", npmBin: "claude" },
  "antigravity-cli": { defaultExecutable: "agy" },
};

export interface ResolveServerOwnedCliOptions {
  environment?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  isFile?: (candidate: string) => boolean;
}

export interface SpawnServerOwnedCliOptions extends ResolveServerOwnedCliOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  stdin?: string | Uint8Array;
}

/**
 * Resolves only a server-owned CLI kind. On Windows, bare commands are limited
 * to the manifest's fixed name and resolve to an actual .exe or .cmd file.
 * Browser input and Runtime records never become executable command strings.
 */
export function resolveServerOwnedCliExecutable(
  kind: CliConnectionKind,
  configuredExecutable: string | undefined,
  options: ResolveServerOwnedCliOptions = {},
): string {
  const definition = DEFINITIONS[kind];
  if (!definition) throw invalidExecutable("Unsupported server CLI kind.");
  const configured = configuredExecutable?.trim() || definition.defaultExecutable;
  if (!configured || configured.length > 4_096 || /[\0\r\n]/.test(configured)) {
    throw invalidExecutable("The server CLI executable setting is invalid.");
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return configured;

  const isFile = options.isFile ?? regularFile;
  const winPath = path.win32;
  if (winPath.isAbsolute(configured)) {
    return firstExistingWindowsCandidate(configured, isFile);
  }

  if (configured.includes("/") || configured.includes("\\") || configured.includes(":")) {
    throw invalidExecutable("Relative server CLI executable paths are not allowed.");
  }
  const extension = winPath.extname(configured).toLowerCase();
  if (extension && extension !== ".exe" && extension !== ".cmd") {
    throw invalidExecutable("Only .exe and .cmd server CLI executables are allowed on Windows.");
  }
  const stem = extension ? winPath.basename(configured, extension) : configured;
  if (stem.toLowerCase() !== definition.defaultExecutable) {
    throw invalidExecutable("The bare executable name does not match the server-owned CLI kind.");
  }

  const pathValue = environmentValue(options.environment ?? process.env, "PATH") ?? "";
  const directories = pathValue
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter((entry) => Boolean(entry) && winPath.isAbsolute(entry));
  const extensions = extension ? [extension] : [".exe", ".cmd"];
  for (const directory of directories) {
    for (const candidateExtension of extensions) {
      const candidate = winPath.resolve(directory, `${stem}${candidateExtension}`);
      if (isFile(candidate)) return candidate;
    }
  }
  throw missingExecutable();
}

/**
 * Starts a resolved CLI with shell:false. Known npm .cmd shims are never run by
 * cmd.exe; their package.json bin entry is validated and launched with
 * node.exe directly, so user prompt text is never parsed as shell source.
 */
export function spawnServerOwnedCli(
  kind: CliConnectionKind,
  configuredExecutable: string | undefined,
  args: readonly string[],
  options: SpawnServerOwnedCliOptions,
): ChildProcessWithoutNullStreams {
  const platform = options.platform ?? process.platform;
  const executable = resolveServerOwnedCliExecutable(kind, configuredExecutable, options);
  if (platform === "win32" && path.win32.extname(executable).toLowerCase() === ".cmd") {
    const npmLaunch = resolveKnownNpmShim(kind, executable, options.environment ?? process.env, options.isFile ?? regularFile);
    const child = spawn(npmLaunch.node, [npmLaunch.entry, ...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(options.stdin);
    return child;
  }

  const child = spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(options.stdin);
  return child;
}

function firstExistingWindowsCandidate(configured: string, isFile: (candidate: string) => boolean): string {
  const extension = path.win32.extname(configured).toLowerCase();
  if (extension && extension !== ".exe" && extension !== ".cmd") {
    throw invalidExecutable("Only .exe and .cmd server CLI executables are allowed on Windows.");
  }
  const candidates = extension ? [configured] : [`${configured}.exe`, `${configured}.cmd`];
  const match = candidates.find(isFile);
  if (!match) throw missingExecutable();
  return path.win32.resolve(match);
}

function resolveKnownNpmShim(
  kind: CliConnectionKind,
  shim: string,
  environment: Readonly<Record<string, string | undefined>>,
  isFile: (candidate: string) => boolean,
): { node: string; entry: string } {
  const definition = DEFINITIONS[kind];
  if (!definition.npmPackage || !definition.npmBin) {
    throw invalidExecutable("This server-owned CLI does not support an npm .cmd shim.");
  }
  if (path.win32.basename(shim).toLowerCase() !== `${definition.defaultExecutable}.cmd`) {
    throw invalidExecutable("Custom .cmd wrappers are not allowed for server-owned CLIs.");
  }

  const shimDirectory = path.win32.dirname(shim);
  const packageRoot = path.win32.join(shimDirectory, "node_modules", ...definition.npmPackage.split("/"));
  const packageJsonPath = path.win32.join(packageRoot, "package.json");
  if (!isFile(packageJsonPath)) throw missingExecutable();
  let manifest: { name?: unknown; bin?: unknown };
  try {
    const stats = statSync(packageJsonPath);
    if (stats.size > 128 * 1024) throw new Error("package manifest too large");
    manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: unknown; bin?: unknown };
  } catch {
    throw invalidExecutable("The server-owned npm CLI manifest is invalid.");
  }
  if (manifest.name !== definition.npmPackage) {
    throw invalidExecutable("The server-owned npm CLI package identity does not match.");
  }
  const binValue = typeof manifest.bin === "string"
    ? manifest.bin
    : manifest.bin && typeof manifest.bin === "object" && !Array.isArray(manifest.bin)
      ? (manifest.bin as Record<string, unknown>)[definition.npmBin]
      : undefined;
  if (typeof binValue !== "string" || !binValue.trim() || /[\0\r\n]/.test(binValue)) {
    throw invalidExecutable("The server-owned npm CLI bin entry is invalid.");
  }
  const entry = path.win32.resolve(packageRoot, binValue);
  const relative = path.win32.relative(packageRoot, entry);
  if (!relative || relative.startsWith("..") || path.win32.isAbsolute(relative) || !isFile(entry)) {
    throw invalidExecutable("The server-owned npm CLI bin entry escapes its package.");
  }

  const localNode = path.win32.join(shimDirectory, "node.exe");
  const node = isFile(localNode)
    ? localNode
    : resolveWindowsPathExecutable("node", environment, [".exe"], isFile);
  return { node, entry };
}

function regularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const match = Object.entries(environment).find(([candidate]) => candidate.toUpperCase() === key);
  return match?.[1];
}

function resolveWindowsPathExecutable(
  stem: string,
  environment: Readonly<Record<string, string | undefined>>,
  extensions: readonly string[],
  isFile: (candidate: string) => boolean,
): string {
  const pathValue = environmentValue(environment, "PATH") ?? "";
  const directories = pathValue
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter((entry) => Boolean(entry) && path.win32.isAbsolute(entry));
  for (const extension of extensions) {
    for (const directory of directories) {
      const candidate = path.win32.resolve(directory, `${stem}${extension}`);
      if (isFile(candidate)) return candidate;
    }
  }
  throw missingExecutable();
}

function missingExecutable(): NodeJS.ErrnoException {
  return Object.assign(new Error("The server-owned CLI executable was not found."), { code: "ENOENT" });
}

function invalidExecutable(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: "EINVAL" });
}
