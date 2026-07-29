import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import pty from "node-pty";

const MAX_OUTPUT_BYTES = 64 * 1024;
const TIMEOUT_MS = 20_000;

if (process.platform !== "win32") {
  throw new Error("The ConPTY canary is supported only on Windows.");
}

const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
if (!systemRoot || !path.isAbsolute(systemRoot)) {
  throw new Error("The Windows system root is unavailable.");
}

const executable = path.join(
  systemRoot,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const executableInfo = await stat(executable);
if (!executableInfo.isFile()) {
  throw new Error("The fixed PowerShell executable is unavailable.");
}

const workspace = await mkdtemp(
  path.join(os.tmpdir(), "ari-conpty-canary-"),
);
let terminal;
let terminalExited = false;
try {
  const canonicalWorkspace = await realpath(workspace);
  const marker = `ARI_CONPTY_CANARY_OK_${randomBytes(8).toString("hex")}`;
  const output = [];
  let outputBytes = 0;

  terminal = pty.spawn(
    executable,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$line=[Console]::In.ReadLine(); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Write-Output $line; exit 0",
    ],
    {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: canonicalWorkspace,
      env: minimalWindowsEnvironment(systemRoot, canonicalWorkspace),
      useConpty: true,
    },
  );

  const completion = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("The ConPTY canary timed out."));
    }, TIMEOUT_MS);
    terminal.onData((chunk) => {
      const bytes = Buffer.byteLength(chunk, "utf8");
      outputBytes += bytes;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        clearTimeout(timeout);
        reject(new Error("The ConPTY canary output exceeded its bound."));
        return;
      }
      output.push(chunk);
    });
    terminal.onExit((event) => {
      terminalExited = true;
      clearTimeout(timeout);
      resolve(event);
    });
  });

  terminal.resize(100, 30);
  terminal.write(`${marker}\r\n`);

  const exit = await completion;
  const transcript = output.join("");
  if (exit.exitCode !== 0 || !transcript.includes(marker)) {
    throw new Error("The ConPTY canary did not return its expected marker.");
  }

  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      architecture: process.arch,
      nodeVersion: process.version,
      nodePtyLoaded: true,
      conptyInputVerified: true,
      conptyResizeVerified: true,
      boundedOutputVerified: true,
      exitCode: exit.exitCode,
      nodeProcessNaturalCleanupVerified: false,
      treeEmptyProof: false,
      productionReady: false,
    })}\n`,
  );
} finally {
  if (terminal && !terminalExited) {
    try {
      terminal.kill();
    } catch {
      // The timed-out canary may already be exiting.
    }
  }
  await rm(workspace, { recursive: true, force: true });
}

// node-pty's Windows transport may retain a helper handle after onExit. This
// ABI-only canary does not claim natural Host cleanup; production activation
// remains blocked on the Runtime Broker Job Object/ConPTY boundary.
process.exit(0);

function minimalWindowsEnvironment(systemRoot, temporaryDirectory) {
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: path.join(systemRoot, "System32", "cmd.exe"),
    TEMP: temporaryDirectory,
    TMP: temporaryDirectory,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TERM: "xterm-256color",
  };
}
