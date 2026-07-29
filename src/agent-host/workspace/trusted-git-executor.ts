import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { AgentHostError } from "../errors";

const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface TrustedGitExecutorOptions {
  executablePath: string;
  expectedSha256: string;
  environment?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface TrustedGitCommand {
  cwd: string;
  args: readonly string[];
  allowExitCodes?: readonly number[];
  maxOutputBytes?: number;
}

export interface TrustedGitResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface TrustedGitPushCommand {
  cwd: string;
  remoteUrl: string;
  branch: string;
  sourceSha: string;
  expectedRemoteSha?: string;
  username: "x-access-token" | "oauth2";
  credential: string;
}

/**
 * Fixed-identity local Git boundary. Callers cannot override the executable,
 * environment, shell, credential helper, stdin or output bounds.
 */
export class TrustedGitExecutor {
  private constructor(
    readonly executablePath: string,
    readonly executableSha256: string,
    private readonly environment: NodeJS.ProcessEnv,
    private readonly timeoutMs: number,
  ) {}

  static async create(
    options: TrustedGitExecutorOptions,
  ): Promise<TrustedGitExecutor> {
    if (
      !path.isAbsolute(options.executablePath) ||
      !SHA256.test(options.expectedSha256) ||
      !Number.isSafeInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) ||
      (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) < 1 ||
      (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) > 5 * 60_000
    ) {
      throw executorError("git_executor_configuration_invalid");
    }
    const canonical = await realpath(options.executablePath);
    if (!samePath(canonical, path.resolve(options.executablePath))) {
      throw executorError("git_executor_identity_invalid");
    }
    const bytes = await readFile(canonical);
    let observed: string;
    try {
      observed = createHash("sha256").update(bytes).digest("hex");
    } finally {
      bytes.fill(0);
    }
    if (observed !== options.expectedSha256) {
      throw executorError("git_executor_identity_invalid");
    }
    return new TrustedGitExecutor(
      canonical,
      observed,
      safeGitEnvironment(options.environment ?? process.env),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }

  async run(command: TrustedGitCommand): Promise<TrustedGitResult> {
    assertCommand(command);
    const cwd = await realpath(command.cwd);
    const maximum = command.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    return new Promise((resolve, reject) => {
      execFile(
        this.executablePath,
        [...command.args],
        {
          cwd,
          env: this.environment,
          encoding: "buffer",
          windowsHide: true,
          timeout: this.timeoutMs,
          maxBuffer: maximum,
          shell: false,
        },
        (error, stdout, stderr) => {
          const exitCode =
            typeof (error as NodeJS.ErrnoException | null)?.code ===
            "number"
              ? Number((error as NodeJS.ErrnoException).code)
              : error
                ? 1
                : 0;
          const result = {
            exitCode,
            stdout: Buffer.from(stdout),
            stderr: Buffer.from(stderr),
          };
          if (
            error &&
            !(command.allowExitCodes ?? []).includes(exitCode)
          ) {
            result.stdout.fill(0);
            result.stderr.fill(0);
            reject(executorError("git_command_failed", error));
            return;
          }
          resolve(result);
        },
      );
    });
  }

  /**
   * Runs one non-interactive HTTPS push in a credential-isolated child.
   *
   * The credential is never placed in argv, a repository config, or a
   * returned buffer. It exists only in the short-lived Git process
   * environment as an in-memory extra header. The destination URL and
   * compare-and-swap refspec are validated and built here rather than by an
   * Agent or browser caller.
   */
  async push(command: TrustedGitPushCommand): Promise<void> {
    assertPushCommand(command);
    const cwd = await realpath(command.cwd);
    const remote = new URL(command.remoteUrl);
    const authorizationBytes = Buffer.from(
      `${command.username}:${command.credential}`,
      "utf8",
    );
    let authorization =
      `Authorization: Basic ${authorizationBytes.toString("base64")}`;
    authorizationBytes.fill(0);
    const target = `refs/heads/${command.branch}`;
    const lease = `--force-with-lease=${target}:${command.expectedRemoteSha ?? ""}`;
    const args = [
      "push",
      "--porcelain",
      "--no-verify",
      lease,
      remote.href,
      `${command.sourceSha}:${target}`,
    ];
    const environment = {
      ...this.environment,
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: authorization,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "credential.helper",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: "protocol.file.allow",
      GIT_CONFIG_VALUE_3: "never",
    };
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          this.executablePath,
          args,
          {
            cwd,
            env: environment,
            encoding: "buffer",
            windowsHide: true,
            timeout: this.timeoutMs,
            maxBuffer: MAX_OUTPUT_BYTES,
            shell: false,
          },
          (error, stdout, stderr) => {
            const stdoutBytes = Buffer.from(stdout);
            const stderrBytes = Buffer.from(stderr);
            stdoutBytes.fill(0);
            stderrBytes.fill(0);
            if (error) {
              reject(executorError("git_push_failed"));
              return;
            }
            resolve();
          },
        );
      });
    } finally {
      environment.GIT_CONFIG_VALUE_0 = "";
      authorization = "";
    }
  }
}

function safeGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    NODE_ENV: source.NODE_ENV ?? "production",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    LC_ALL: "C",
    LANG: "C",
  };
  for (const name of [
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "ComSpec",
    "COMSPEC",
    "TEMP",
    "TMP",
  ]) {
    const value = source[name];
    if (value) environment[name] = value;
  }
  return Object.freeze(environment);
}

function assertCommand(command: TrustedGitCommand): void {
  if (
    !path.isAbsolute(command.cwd) ||
    !Array.isArray(command.args) ||
    command.args.length < 1 ||
    command.args.length > 64 ||
    command.args.some(
      (argument) =>
        typeof argument !== "string" ||
        argument.length < 1 ||
        argument.length > 32_768 ||
        argument.includes("\0"),
    ) ||
    !Number.isSafeInteger(command.maxOutputBytes ?? MAX_OUTPUT_BYTES) ||
    (command.maxOutputBytes ?? MAX_OUTPUT_BYTES) < 1 ||
    (command.maxOutputBytes ?? MAX_OUTPUT_BYTES) > MAX_OUTPUT_BYTES
  ) {
    throw executorError("git_command_invalid");
  }
}

function assertPushCommand(command: TrustedGitPushCommand): void {
  let remote: URL;
  try {
    remote = new URL(command.remoteUrl);
  } catch {
    throw executorError("git_push_command_invalid");
  }
  if (
    !path.isAbsolute(command.cwd) ||
    remote.protocol !== "https:" ||
    remote.username ||
    remote.password ||
    remote.search ||
    remote.hash ||
    command.remoteUrl.length > 4_096 ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(command.sourceSha) ||
    (command.expectedRemoteSha !== undefined &&
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(
        command.expectedRemoteSha,
      )) ||
    !isGitBranch(command.branch) ||
    !["x-access-token", "oauth2"].includes(command.username) ||
    typeof command.credential !== "string" ||
    command.credential.length < 1 ||
    command.credential.length > 16_384 ||
    /[\0\r\n]/u.test(command.credential)
  ) {
    throw executorError("git_push_command_invalid");
  }
}

function isGitBranch(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 240 &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.includes("..") &&
    !value.includes("@{") &&
    !value.includes("//") &&
    !/[\u0000-\u001f\u007f ~^:?*[\\]/u.test(value)
  );
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function executorError(code: string, cause?: unknown): AgentHostError {
  return new AgentHostError(
    code,
    "The trusted local Git operation could not be completed.",
    code.endsWith("_failed") ? 503 : 500,
    cause ? { cause } : undefined,
  );
}
