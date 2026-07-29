import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { TrustedGitExecutor } from "./trusted-git-executor";

const exec = promisify(execFile);
const roots: string[] = [];
let gitPath = "";
let gitHash = "";

beforeAll(async () => {
  const located =
    process.platform === "win32"
      ? await exec("where.exe", ["git.exe"])
      : await exec("which", ["git"]);
  gitPath = located.stdout.trim().split(/\r?\n/u)[0]!;
  gitHash = createHash("sha256")
    .update(await readFile(gitPath))
    .digest("hex");
});

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("TrustedGitExecutor credential-isolated push", () => {
  it("keeps the credential out of argv, errors, and repository config", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ari-trusted-push-"),
    );
    roots.push(root);
    await runGit(root, ["init", "-b", "main"]);
    await runGit(root, ["config", "user.name", "Ari Test"]);
    await runGit(root, ["config", "user.email", "ari@example.invalid"]);
    await writeFile(path.join(root, "README.md"), "push boundary\n");
    await runGit(root, ["add", "README.md"]);
    await runGit(root, ["commit", "-m", "initial"]);
    const sourceSha = (
      await runGit(root, ["rev-parse", "HEAD"])
    ).trim();
    const executor = await TrustedGitExecutor.create({
      executablePath: gitPath,
      expectedSha256: gitHash,
      timeoutMs: 15_000,
    });
    const credential = "test-only-push-token-must-not-persist";

    let captured: unknown;
    try {
      await executor.push({
        cwd: root,
        remoteUrl: "https://127.0.0.1:9/example/repository.git",
        branch: "ari/test",
        sourceSha,
        username: "oauth2",
        credential,
      });
    } catch (error) {
      captured = error;
    }
    expect(captured).toMatchObject({ code: "git_push_failed" });
    expect(JSON.stringify(captured)).not.toContain(credential);
    expect(
      await readFile(path.join(root, ".git", "config"), "utf8"),
    ).not.toContain(credential);
  }, 120_000);
});

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await exec(gitPath, args, {
    cwd,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL:
        process.platform === "win32" ? "NUL" : "/dev/null",
    },
  });
  return result.stdout;
}
