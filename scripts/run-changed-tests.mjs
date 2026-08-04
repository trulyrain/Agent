import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const changed = new Set([
  ...gitLines(["diff", "--name-only", "--diff-filter=ACMRD", "HEAD"]),
  ...gitLines(["ls-files", "--others", "--exclude-standard"]),
]);
const fullSuiteInputs = new Set([
  "package.json",
  "package-lock.json",
  "vitest.config.ts",
]);
const normalized = [...changed].map((file) => file.replaceAll("\\", "/"));
const relevant = normalized.filter(
  (file) => file.startsWith("src/") && /\.(?:ts|tsx)$/u.test(file),
);
const testInputs = normalized.filter(
  (file) => relevant.includes(file) || fullSuiteInputs.has(file),
);
const cachePath = path.join(root, ".cache", "changed-tests-success.json");
const fingerprint = changedFingerprint(testInputs);

if (testInputs.length === 0) {
  process.stdout.write(
    `${JSON.stringify({ schemaVersion: 1, changedFiles: changed.size, testMode: "none" })}\n`,
  );
  process.exit(0);
}

if (
  !process.env.CI &&
  !process.argv.includes("--force") &&
  successfulFingerprint() === fingerprint
) {
  process.stdout.write(
    `${JSON.stringify({ schemaVersion: 1, changedFiles: changed.size, testMode: "cache-hit" })}\n`,
  );
  process.exit(0);
}

if (
  testInputs.some(
    (file) => fullSuiteInputs.has(file) || !existsSync(path.join(root, file)),
  )
) {
  runVitest(["run", "--maxWorkers=2", "--testTimeout=60000"]);
} else if (relevant.length > 100) {
  runVitest(["run", "--maxWorkers=2", "--testTimeout=60000"]);
} else {
  runVitest([
    "related",
    "--run",
    "--maxWorkers=2",
    "--testTimeout=60000",
    ...relevant.map((file) => path.resolve(root, file)),
  ]);
}

function gitLines(args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || "Unable to inspect changed files.\n");
    process.exit(result.status ?? 1);
  }
  return result.stdout.split(/\r?\n/u).filter(Boolean);
}

function runVitest(args) {
  const executable = path.join(root, "node_modules", "vitest", "vitest.mjs");
  const result = spawnSync(process.execPath, [executable, ...args], {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status === 0 && !process.env.CI) {
    mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      `${JSON.stringify({ schemaVersion: 1, fingerprint })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
  process.exit(result.status ?? 1);
}

function changedFingerprint(files) {
  const hash = createHash("sha256");
  hash.update(`${process.platform}/${process.arch}/${process.version}`, "utf8");
  const inputs = new Set([
    ...files,
    "vitest.config.ts",
    "package-lock.json",
    "scripts/run-changed-tests.mjs",
  ]);
  for (const file of [...inputs].sort()) {
    hash.update(file, "utf8");
    const absolute = path.join(root, file);
    hash.update(existsSync(absolute) ? readFileSync(absolute) : Buffer.from("<deleted>"));
  }
  return hash.digest("hex");
}

function successfulFingerprint() {
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return parsed.schemaVersion === 1 && typeof parsed.fingerprint === "string"
      ? parsed.fingerprint
      : undefined;
  } catch {
    return undefined;
  }
}
