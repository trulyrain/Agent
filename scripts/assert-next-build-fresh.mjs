import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const marker = path.join(root, ".next", "BUILD_ID");
let build;
try {
  build = await stat(marker);
} catch {
  fail("Next production build is missing. Run npm run test:e2e:prepare first.");
}

const inputs = [
  path.join(root, "src"),
  path.join(root, "tests", "e2e"),
  path.join(root, "next.config.ts"),
  path.join(root, "tsconfig.json"),
  path.join(root, "package.json"),
  path.join(root, "package-lock.json"),
];
let latest = { path: "", mtimeMs: 0 };
for (const input of inputs) await inspect(input);
if (latest.mtimeMs > build.mtimeMs) {
  fail(
    `Next production build is stale (${path.relative(root, latest.path)} is newer). Run npm run test:e2e:prepare first.`,
  );
}
process.stdout.write(
  `${JSON.stringify({ schemaVersion: 1, buildFresh: true, buildMtimeMs: build.mtimeMs })}\n`,
);

async function inspect(candidate) {
  const metadata = await stat(candidate);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(candidate, { withFileTypes: true })) {
      await inspect(path.join(candidate, entry.name));
    }
    return;
  }
  if (metadata.mtimeMs > latest.mtimeMs) {
    latest = { path: candidate, mtimeMs: metadata.mtimeMs };
  }
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}
