import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveServerOwnedCliExecutable, spawnServerOwnedCli } from "./server-owned-cli";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("server-owned Windows CLI resolution", () => {
  it("preserves PATH directory precedence while preferring .exe within each directory", async () => {
    const first = await temporaryDirectory("ari-cli-cmd-");
    const second = await temporaryDirectory("ari-cli-exe-");
    await writeFile(path.join(first, "codex.cmd"), "@echo off\r\n");
    await writeFile(path.join(second, "codex.exe"), "test executable placeholder");

    expect(resolveServerOwnedCliExecutable("codex-cli", "codex", {
      platform: "win32",
      environment: { Path: `${first};${second}` },
    })).toBe(path.win32.resolve(first, "codex.cmd"));
  });

  it("uses a .cmd shim when no executable binary exists", async () => {
    const directory = await temporaryDirectory("ari-cli-only-cmd-");
    await writeFile(path.join(directory, "codex.cmd"), "@echo off\r\n");

    expect(resolveServerOwnedCliExecutable("codex-cli", undefined, {
      platform: "win32",
      environment: { PATH: directory },
    })).toBe(path.win32.resolve(directory, "codex.cmd"));
  });

  it("rejects PowerShell wrappers, relative paths, and a bare command from another kind", () => {
    const options = { platform: "win32" as const, environment: { PATH: "C:\\Windows\\System32" } };
    expect(() => resolveServerOwnedCliExecutable("codex-cli", "codex.ps1", options)).toThrow(/Only \.exe and \.cmd/);
    expect(() => resolveServerOwnedCliExecutable("codex-cli", ".\\codex.cmd", options)).toThrow(/Relative/);
    expect(() => resolveServerOwnedCliExecutable("codex-cli", "powershell", options)).toThrow(/does not match/);
  });

  it("allows an operator-pinned absolute .exe path but still rejects other extensions", () => {
    const existing = new Set([path.win32.resolve("C:\\Tools\\custom-codex.exe").toLowerCase()]);
    const isFile = (candidate: string) => existing.has(path.win32.resolve(candidate).toLowerCase());
    expect(resolveServerOwnedCliExecutable("codex-cli", "C:\\Tools\\custom-codex.exe", {
      platform: "win32",
      isFile,
    })).toBe(path.win32.resolve("C:\\Tools\\custom-codex.exe"));
    expect(() => resolveServerOwnedCliExecutable("codex-cli", "C:\\Tools\\custom-codex.ps1", {
      platform: "win32",
      isFile,
    })).toThrow(/Only \.exe and \.cmd/);
  });

  it.skipIf(process.platform !== "win32")("starts both a resolved .exe and .cmd without shell interpolation", async () => {
    const executableResult = await capture(spawnServerOwnedCli("codex-cli", process.execPath, ["--version"], {
      env: process.env,
      environment: process.env,
    }));
    expect(executableResult.code).toBe(0);
    expect(executableResult.stdout).toMatch(/^v\d+/);

    const directory = await temporaryDirectory("ari-cli-spawn-cmd-");
    const shim = path.join(directory, "codex.cmd");
    const packageRoot = path.join(directory, "node_modules", "@openai", "codex");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(shim, "@echo off\r\nexit /b 99\r\n");
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@openai/codex", bin: { codex: "bin/codex.js" } }));
    await mkdir(path.join(packageRoot, "bin"));
    await writeFile(path.join(packageRoot, "bin", "codex.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    const argv = ["alpha", "two words", "literal&value"];
    const shimResult = await capture(spawnServerOwnedCli("codex-cli", shim, argv, {
      env: process.env,
      environment: process.env,
    }));
    expect(shimResult).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(shimResult.stdout)).toEqual(argv);
  });

  it.skipIf(process.platform !== "win32")("passes private input through stdin instead of argv", async () => {
    const directory = await temporaryDirectory("ari-cli-stdin-");
    const shim = path.join(directory, "codex.cmd");
    const packageRoot = path.join(directory, "node_modules", "@openai", "codex");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(shim, "@echo off\r\nexit /b 99\r\n");
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
      name: "@openai/codex",
      bin: { codex: "bin/codex.js" },
    }));
    await mkdir(path.join(packageRoot, "bin"));
    await writeFile(
      path.join(packageRoot, "bin", "codex.js"),
      [
        'let input = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (chunk) => { input += chunk; });',
        'process.stdin.on("end", () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input })));',
      ].join("\n"),
    );
    const privatePrompt = "private prompt that must not be argv";
    const result = await capture(spawnServerOwnedCli("codex-cli", shim, ["exec", "-"], {
      env: process.env,
      environment: process.env,
      stdin: privatePrompt,
    }));

    expect(result).toMatchObject({ code: 0, stderr: "" });
    const received = JSON.parse(result.stdout) as { argv: string[]; input: string };
    expect(received.argv).toEqual(["exec", "-"]);
    expect(received.argv.join(" ")).not.toContain(privatePrompt);
    expect(received.input).toBe(privatePrompt);
  });
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function capture(child: ReturnType<typeof spawnServerOwnedCli>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}
