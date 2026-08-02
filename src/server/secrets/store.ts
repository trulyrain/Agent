import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export interface SecretStore {
  readonly kind: "windows-dpapi" | "memory";
  available(): boolean;
  set(reference: string, value: string): Promise<void>;
  get(reference: string): Promise<string | undefined>;
  has(reference: string): Promise<boolean>;
  delete(reference: string): Promise<void>;
  cleanupPending?(maxAgeMs: number): Promise<void>;
}

const PROTECT_SCRIPT = String.raw`
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($raw)
$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($encrypted))
`;

const UNPROTECT_SCRIPT = String.raw`
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($raw)
$clear = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($clear))
`;

export class WindowsDpapiSecretStore implements SecretStore {
  readonly kind = "windows-dpapi" as const;

  constructor(private readonly directory = defaultSecretDirectory()) {}

  available() {
    return process.platform === "win32";
  }

  async set(reference: string, value: string) {
    assertReference(reference);
    if (!this.available()) throw new Error("Windows DPAPI credential storage is unavailable on this server.");
    if (!value || value.length > 32_768) throw new Error("Protected secret payload must contain 1 to 32768 characters.");
    const encrypted = await invokeDpapi(PROTECT_SCRIPT, Buffer.from(value, "utf8").toString("base64"));
    await mkdir(this.directory, { recursive: true });
    const target = this.file(reference);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, encrypted, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
  }

  async get(reference: string) {
    assertReference(reference);
    if (!this.available()) return undefined;
    let encrypted: string;
    try {
      encrypted = await readFile(this.file(reference), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const clear = await invokeDpapi(UNPROTECT_SCRIPT, encrypted.trim());
    return Buffer.from(clear, "base64").toString("utf8");
  }

  async has(reference: string) {
    assertReference(reference);
    if (!this.available()) return false;
    try {
      await stat(this.file(reference));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async delete(reference: string) {
    assertReference(reference);
    await rm(this.file(reference), { force: true });
  }

  async cleanupPending(maxAgeMs: number) {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const now = Date.now();
    await Promise.all(entries.filter((entry) => entry.endsWith(".setup.dpapi")).map(async (entry) => {
      const target = path.join(this.directory, entry);
      const metadata = await stat(target).catch(() => undefined);
      if (metadata && now - metadata.mtimeMs > maxAgeMs) await rm(target, { force: true });
    }));
  }

  private file(reference: string) {
    const suffix = /^(?:ari:provider|ari:forge):setup:/.test(reference)
      ? ".setup.dpapi"
      : ".dpapi";
    return path.join(this.directory, `${createHash("sha256").update(reference).digest("hex")}${suffix}`);
  }
}

function defaultSecretDirectory() {
  const hostDatabase = process.env.ARI_AGENT_HOST_DB?.trim();
  if (hostDatabase) return path.resolve(path.dirname(hostDatabase), "secrets");
  const dataDirectory = process.env.ARI_DATA_DIR?.trim();
  if (dataDirectory) return path.resolve(dataDirectory, "secrets");
  return path.resolve("storage", "agent-host", "secrets");
}

export class MemorySecretStore implements SecretStore {
  readonly kind = "memory" as const;
  private readonly values = new Map<string, { value: string; createdAt: number }>();
  available() { return true; }
  async set(reference: string, value: string) { assertReference(reference); this.values.set(reference, { value, createdAt: Date.now() }); }
  async get(reference: string) { assertReference(reference); return this.values.get(reference)?.value; }
  async has(reference: string) { assertReference(reference); return this.values.has(reference); }
  async delete(reference: string) { assertReference(reference); this.values.delete(reference); }
  async cleanupPending(maxAgeMs: number) {
    const now = Date.now();
    for (const [reference, item] of this.values) {
      if (reference.startsWith("ari:provider:setup:") && now - item.createdAt > maxAgeMs) this.values.delete(reference);
    }
  }
}

function assertReference(reference: string) {
  if (!/^ari:(?:provider|forge|tool|browser):[a-zA-Z0-9:_-]{1,240}$/.test(reference)) {
    throw new Error("Invalid credential reference.");
  }
}

function invokeDpapi(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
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
    let errorText = "";
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { errorText += chunk.toString("utf8").slice(0, 500); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(`Credential protection failed (${code}): ${errorText || "PowerShell error"}`));
      else resolve(Buffer.concat(output).toString("utf8").trim());
    });
    child.stdin.end(input);
  });
}

declare global {
  var __ariSecretStore: SecretStore | undefined;
}

export const secretStore = globalThis.__ariSecretStore ?? new WindowsDpapiSecretStore();
if (process.env.NODE_ENV !== "production") globalThis.__ariSecretStore = secretStore;
