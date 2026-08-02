import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ManagedToolCredentialResolver } from "./managed-tool-adapter";

const UNPROTECT_SCRIPT = String.raw`
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($raw)
$clear = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($clear))
`;

export class WindowsDpapiToolCredentialResolver implements ManagedToolCredentialResolver {
  constructor(private readonly directory: string) {
    if (!path.isAbsolute(directory)) throw new Error("The Tool credential directory must be absolute.");
  }

  async get(reference: string): Promise<string | undefined> {
    if (!/^ari:(?:tool|browser):[a-f0-9]{64}$/u.test(reference) || process.platform !== "win32") return undefined;
    const file = path.join(this.directory, `${createHash("sha256").update(reference).digest("hex")}.dpapi`);
    let encrypted: string;
    try {
      encrypted = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const clear = await invokeDpapi(encrypted.trim());
    return Buffer.from(clear, "base64").toString("utf8");
  }
}

function invokeDpapi(input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", UNPROTECT_SCRIPT], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        NODE_ENV: process.env.NODE_ENV,
        SystemRoot: systemRoot,
        WINDIR: process.env.WINDIR ?? systemRoot,
        TEMP: process.env.TEMP ?? "",
        TMP: process.env.TMP ?? "",
      },
    });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error("Tool credential unprotect failed."));
      else resolve(Buffer.concat(output).toString("utf8").trim());
    });
    child.stdin.end(input);
  });
}
