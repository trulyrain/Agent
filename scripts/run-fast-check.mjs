import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import path from "node:path";

const npmCli =
  process.env.npm_execpath ??
  path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
const steps = [
  ["secrets", ["run", "check:secrets"]],
  ["typecheck", ["run", "typecheck"]],
  ["agent-host", ["run", "build:agent-host"]],
  ["lint", ["run", "lint"]],
  ["changed-tests", ["run", "test:changed"]],
];
const measurements = [];
const started = performance.now();

for (const [name, args] of steps) {
  const stepStarted = performance.now();
  const result = spawnSync(process.execPath, [npmCli, ...args], {
    cwd: process.cwd(),
    stdio: "inherit",
    windowsHide: true,
  });
  const durationMs = Math.round(performance.now() - stepStarted);
  measurements.push({ name, durationMs, ok: result.status === 0 });
  if (result.status !== 0) {
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    report(false);
    process.exit(result.status ?? 1);
  }
}

report(true);

function report(ok) {
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      profile: "fast",
      ok,
      totalMs: Math.round(performance.now() - started),
      steps: measurements,
    })}\n`,
  );
}
