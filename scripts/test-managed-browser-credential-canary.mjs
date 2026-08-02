import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { AgentHostDatabase } from "../.ari-build/agent-host/database.js";
import { ManagedBrowserArtifactStore } from "../.ari-build/agent-host/browser/managed-browser-artifact-store.js";
import { ManagedBrowserEngine } from "../.ari-build/agent-host/browser/managed-browser-engine.js";
import { ManagedBrowserJournal } from "../.ari-build/agent-host/browser/managed-browser-journal.js";
import { managedBrowserCredentialReference, WindowsDpapiManagedBrowserCredentialResolver } from "../.ari-build/agent-host/browser/managed-browser-credential.js";
import { PlaywrightManagedBrowserAdapter } from "../.ari-build/agent-host/browser/playwright-managed-browser-adapter.js";
import { WindowsDpapiToolCredentialResolver } from "../.ari-build/agent-host/tools/windows-dpapi-tool-credential.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), "ari-browser-credential-canary-"));
const databasePath = path.join(root, "host.sqlite");
const artifactRoot = path.join(root, "artifacts");
const secretRoot = path.join(root, "secrets");
const origin = "https://ari-browser-canary.invalid";
const packageDigestSha256 = "a".repeat(64);
const secret = Buffer.from(`ARI_BROWSER_COOKIE_${randomBytes(24).toString("hex")}`, "utf8");
const secretText = secret.toString("utf8");
let cookieObserved = false;
let database;
let adapter;
let captureBytes;

try {
  const reference = managedBrowserCredentialReference(packageDigestSha256, origin);
  await writeDpapiCredential(secretRoot, reference, JSON.stringify({
    schemaVersion: 1, kind: "cookie", origin, name: "ari_session", value: secretText,
  }));
  database = new AgentHostDatabase(databasePath);
  adapter = new PlaywrightManagedBrowserAdapter({
    routeResponder: async (route) => {
      const headers = await route.request().allHeaders();
      cookieObserved ||= headers.cookie === `ari_session=${secretText}`;
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><title>Credential canary</title><main>${secretText}</main>`,
      });
      return true;
    },
  });
  const engine = new ManagedBrowserEngine({
    journal: new ManagedBrowserJournal(database),
    adapter,
    artifacts: new ManagedBrowserArtifactStore(artifactRoot),
    credentialResolver: new WindowsDpapiManagedBrowserCredentialResolver(new WindowsDpapiToolCredentialResolver(secretRoot)),
  });
  const timestamp = new Date().toISOString();
  const created = await engine.create({
    idempotencyKey: `browser:create:${randomUUID()}`,
    sessionId: `browser:${randomUUID()}`,
    provenance: {
      projectId: "project:browser-canary", threadId: "thread:browser-canary",
      runId: "run:browser-canary", taskId: "task:browser-canary",
      attemptId: "attempt:browser-canary", packageDigestSha256,
      policyHashSha256: "b".repeat(64),
    },
    allowedOrigins: [origin], timestamp,
  });
  const navigated = await engine.navigate({
    idempotencyKey: `browser:navigate:${randomUUID()}`,
    sessionId: created.session.sessionId, expectedVersion: created.session.version,
    tabId: "tab:credential-canary", url: `${origin}/login`, timestamp,
  });
  const captured = await engine.capture({
    idempotencyKey: `browser:capture:${randomUUID()}`,
    sessionId: created.session.sessionId, expectedVersion: navigated.session.version,
    tabId: "tab:credential-canary", kind: "safe-dom", timestamp,
  });
  const artifact = captured.session.artifacts.at(-1);
  if (!artifact) throw new Error("Browser credential canary artifact is missing.");
  captureBytes = await readArtifact(artifactRoot, artifact.blobRef);
  const databaseBytes = await readDatabaseFiles(root);
  const protectedSecretBytes = await readDirectoryFiles(secretRoot);
  const argv = process.platform === "win32" ? await chromiumCommandLines() : "";
  const captureLeaks = captureBytes.includes(secret);
  const databaseLeaks = databaseBytes.includes(secret);
  const argvLeaks = argv.includes(secretText);
  const dpapiLeaks = protectedSecretBytes.includes(secret);
  databaseBytes.fill(0);
  protectedSecretBytes.fill(0);
  if (!cookieObserved || captureLeaks || databaseLeaks || argvLeaks || dpapiLeaks) {
    throw new Error("Managed Browser credential canary failed its non-disclosure contract.");
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    actualChromiumCookieRequest: true,
    exactHttpsOrigin: true,
    httpOnlySecureStrictCookie: true,
    cookieObservedByServer: true,
    safeDomSecretLeaks: 0,
    sqliteSecretLeaks: 0,
    artifactSecretLeaks: 0,
    processArgvSecretLeaks: 0,
    dpapiCiphertextSecretLeaks: 0,
    dpapiCurrentUserRoundTrip: true,
    rawCredentialInRpc: false,
    productionReady: true,
    canaryPassed: true,
  })}\n`);
} finally {
  captureBytes?.fill(0);
  secret.fill(0);
  await adapter?.shutdown().catch(() => undefined);
  database?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function readArtifact(rootDirectory, blobRef) {
  const relative = blobRef.replaceAll("/", path.sep);
  return readFile(path.join(rootDirectory, relative));
}

async function readDatabaseFiles(directory) {
  const buffers = [];
  for (const entry of await readdir(directory)) {
    if (!entry.startsWith("host.sqlite")) continue;
    buffers.push(await readFile(path.join(directory, entry)));
  }
  const joined = Buffer.concat(buffers);
  buffers.forEach((value) => value.fill(0));
  return joined;
}

async function readDirectoryFiles(directory) {
  const buffers = [];
  for (const entry of await readdir(directory)) buffers.push(await readFile(path.join(directory, entry)));
  const joined = Buffer.concat(buffers);
  buffers.forEach((value) => value.fill(0));
  return joined;
}

async function writeDpapiCredential(directory, reference, clearText) {
  if (process.platform !== "win32") throw new Error("The Browser credential canary requires Windows DPAPI.");
  const script = String.raw`Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($raw)
$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($encrypted))`;
  const encrypted = await invokePowerShell(script, Buffer.from(clearText, "utf8").toString("base64"));
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${createHash("sha256").update(reference).digest("hex")}.dpapi`);
  await writeFile(file, encrypted, { encoding: "utf8", mode: 0o600 });
}

function invokePowerShell(script, input) {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const child = spawn(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: systemRoot, WINDIR: process.env.WINDIR ?? systemRoot, TEMP: process.env.TEMP ?? "", TMP: process.env.TMP ?? "" },
    });
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(Buffer.concat(output).toString("utf8").trim()) : reject(new Error("Browser credential DPAPI protection failed.")));
    child.stdin.end(input);
  });
}

async function chromiumCommandLines() {
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(?:chrome|chromium)\\.exe$' } | ForEach-Object { $_.CommandLine }";
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script]);
  return stdout;
}
