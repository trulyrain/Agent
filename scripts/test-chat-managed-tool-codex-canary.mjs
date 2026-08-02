import { spawn } from "node:child_process";
import path from "node:path";

const vitest = path.join(process.cwd(), "node_modules", "vitest", "vitest.mjs");
const child = spawn(process.execPath, [
  vitest,
  "run",
  "src/server/runtime.managed-tools.test.ts",
  "-t",
  "runs three direct Chat",
  "--testTimeout=600000",
  "--maxWorkers=1",
], {
  cwd: process.cwd(),
  env: { ...process.env, ARI_REAL_CODEX_CHAT_TOOL_CANARY: "1" },
  stdio: "inherit",
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write(`Unable to start the Chat Managed Tool canary: ${error.message}\n`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) process.stderr.write(`Chat Managed Tool canary terminated by ${signal}.\n`);
  process.exitCode = code ?? 1;
});
