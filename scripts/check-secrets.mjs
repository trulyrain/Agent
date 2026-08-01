import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const scanRoots = [
  "src",
  "docs",
  "tests",
  "scripts",
  ".codex",
  ".next/static",
];
const rootFiles = [
  ".env.example",
  ".gitignore",
  "AGENTS.md",
  "README.md",
  "eslint.config.mjs",
  "next.config.ts",
  "package.json",
  "package-lock.json",
  "playwright.fast.config.ts",
  "playwright.config.ts",
  "tsconfig.json",
  "vitest.config.ts",
];

const rules = [
  { label: "OpenAI-like token", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { label: "private key header", regex: /-----BEGIN[ A-Z]*PRIVATE KEY-----/g },
  { label: "URL-embedded credential", regex: /https?:\/\/[^\s/@:]+:[^\s/@]+@/g },
];

const allowedFixtures = new Map([
  [
    "src/server/security.test.ts",
    new Set([
      "sk-" + "example123456789",
      "https://" + "user:pass@",
    ]),
  ],
  ["src/server/store.test.ts", new Set(["sk-" + "test-diagnostic-secret-123456"])],
]);

const files = new Set(rootFiles.map((file) => path.join(root, file)));
for (const entry of scanRoots) {
  await collectFiles(path.join(root, entry), files);
}

const findings = [];
for (const filePath of [...files].sort()) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") continue;
    throw error;
  }

  const relative = path.relative(root, filePath).replaceAll("\\", "/");
  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    for (const match of text.matchAll(rule.regex)) {
      const value = match[0];
      if (allowedFixtures.get(relative)?.has(value)) continue;
      findings.push({
        file: relative,
        line: lineAt(text, match.index ?? 0),
        label: rule.label,
      });
    }
  }
}

if (findings.length > 0) {
  console.error(`Secret scan failed with ${findings.length} candidate(s). Values are intentionally hidden.`);
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line} (${finding.label})`);
  }
  process.exitCode = 1;
} else {
  console.log("Secret scan passed: no non-fixture credential candidates found.");
}

async function collectFiles(directory, target) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return;
    throw error;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) await collectFiles(candidate, target);
    else if (entry.isFile()) target.add(candidate);
  }
}

function lineAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}
