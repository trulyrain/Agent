import path from "node:path";

import { AgentHostError } from "../errors";
import type {
  CodexEntrypointDescriptor,
  CodexEntrypointVerifier,
  VerifiedCodexEntrypoint,
} from "./entrypoint-identity";
import { RuntimeStageCoordinator } from "./stage-coordinator";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./supervisor";
import { RuntimePreSpawnError } from "./supervisor";

const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const MAX_ENVIRONMENT_VALUE_BYTES = 32 * 1024;
const MAX_ENVIRONMENT_TOTAL_BYTES = 128 * 1024;
export const DEFAULT_CODEX_RUNTIME_LIMIT_MS = 30 * 60 * 1_000;
export const DEFAULT_CODEX_STDIN_TIMEOUT_MS = 15_000;
export const DEFAULT_CODEX_STDOUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CODEX_STDERR_BYTES = 8 * 1024 * 1024;
export const DEFAULT_CODEX_OUTPUT_CHUNK_BYTES = 1024 * 1024;
export const DEFAULT_CODEX_OUTPUT_SINK_TIMEOUT_MS = 15_000;
export const DEFAULT_CODEX_OUTPUT_DRAIN_TIMEOUT_MS = 5_000;
const HARD_CODEX_RUNTIME_LIMIT_MS = 6 * 60 * 60 * 1_000;
const HARD_CODEX_STDIN_TIMEOUT_MS = 5 * 60 * 1_000;
const HARD_CODEX_STDOUT_BYTES = 512 * 1024 * 1024;
const HARD_CODEX_STDERR_BYTES = 64 * 1024 * 1024;
const HARD_CODEX_OUTPUT_CHUNK_BYTES = 4 * 1024 * 1024;
const HARD_CODEX_OUTPUT_TIMEOUT_MS = 5 * 60 * 1_000;
const SAFE_REASONING = new Set([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const ALLOWED_ENVIRONMENT = new Set([
  "APPDATA",
  "CODEX_HOME",
  "COMSPEC",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOCALAPPDATA",
  "LOGNAME",
  "PATH",
  "PATHEXT",
  "PROGRAMDATA",
  "SHELL",
  "SYSTEMROOT",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "USER",
  "USERPROFILE",
  "WINDIR",
]);

export interface CodexProcessInput {
  writeAndClose(prompt: Buffer): Promise<void>;
}

export interface SpawnedCodexProcess {
  processId: number;
  stdin: CodexProcessInput;
  stdout: AsyncIterable<Uint8Array | string>;
  stderr: AsyncIterable<Uint8Array | string>;
  /**
   * Closes both output producers and resolves only when neither iterator can
   * yield another chunk. Implementations must serialize retries.
   */
  closeOutput(): Promise<void>;
  /**
   * Resolves only after the bound process-tree controller proves that no
   * process remains in the tree. It is retryable and must never infer success
   * from the root PID alone.
   */
  confirmTreeEmpty(): Promise<void>;
  completion: Promise<RuntimeProcessExit>;
  /**
   * Bound tree controller established before the spawner returns. Success
   * means the root and every descendant are terminated.
   */
  terminateTree(): Promise<void>;
}

export interface CodexSpawnRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  environment: Readonly<Record<string, string>>;
  shell: false;
  detached: boolean;
}

/**
 * Atomic process-tree ownership boundary. Throwing must mean no child was
 * created. Returning must mean terminateTree already owns the complete tree.
 * Windows production must create suspended, assign a KILL_ON_JOB_CLOSE Job
 * Object, then resume. PID-only taskkill implementations are not accepted.
 */
export type CodexProcessSpawner = (
  request: CodexSpawnRequest,
) => SpawnedCodexProcess;

export interface CodexJsonlRuntimeSupervisorOptions {
  runtimeStaging: RuntimeStageCoordinator;
  entrypointVerifier: CodexEntrypointVerifier;
  executable: string;
  trustedRoots: readonly string[];
  prefixArgs?: readonly string[];
  entrypointArgIndex?: number;
  packageRoot?: string;
  expectedPackageName?: string;
  executionClosureFiles?: readonly string[];
  environment?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  spawnProcess: CodexProcessSpawner;
  cancelConfirmationMs?: number;
  runtimeLimitMs?: number;
  stdinTimeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxOutputChunkBytes?: number;
  outputSinkTimeoutMs?: number;
  outputDrainTimeoutMs?: number;
}

export class CodexJsonlRuntimeSupervisor
  implements RuntimeProcessSupervisor
{
  readonly runtimeStaging: RuntimeStageCoordinator;
  readonly #entrypointVerifier: CodexEntrypointVerifier;
  readonly #entrypointDescriptor: CodexEntrypointDescriptor;
  readonly #environment: Readonly<Record<string, string>>;
  readonly #platform: NodeJS.Platform;
  readonly #spawnProcess: CodexProcessSpawner;
  readonly #cancelConfirmationMs: number;
  readonly #runtimeLimitMs: number;
  readonly #stdinTimeoutMs: number;
  readonly #maxStdoutBytes: number;
  readonly #maxStderrBytes: number;
  readonly #maxOutputChunkBytes: number;
  readonly #outputSinkTimeoutMs: number;
  readonly #outputDrainTimeoutMs: number;

  constructor(options: CodexJsonlRuntimeSupervisorOptions) {
    if (!(options.runtimeStaging instanceof RuntimeStageCoordinator)) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    const platform = options.platform ?? process.platform;
    assertAbsoluteExecutable(options.executable, platform);
    assertPrefixArgs(options.prefixArgs ?? []);
    if (
      !Array.isArray(options.trustedRoots) ||
      options.trustedRoots.length < 1 ||
      options.trustedRoots.length > 8
    ) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    for (const root of options.trustedRoots) {
      assertAbsoluteExecutable(root, platform);
    }
    if (
      (options.entrypointArgIndex !== undefined &&
        (!Number.isSafeInteger(options.entrypointArgIndex) ||
          options.entrypointArgIndex < 0 ||
          options.entrypointArgIndex >=
            (options.prefixArgs?.length ?? 0))) ||
      (options.packageRoot !== undefined &&
        (options.entrypointArgIndex === undefined ||
          options.expectedPackageName === undefined ||
          !options.executionClosureFiles?.length)) ||
      (options.expectedPackageName !== undefined &&
        options.packageRoot === undefined) ||
      (options.executionClosureFiles !== undefined &&
        (options.executionClosureFiles.length < 1 ||
          options.executionClosureFiles.length > 64))
    ) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    if (options.packageRoot !== undefined) {
      assertAbsoluteExecutable(options.packageRoot, platform);
    }
    for (const candidate of options.executionClosureFiles ?? []) {
      assertAbsoluteExecutable(candidate, platform);
    }
    if (
      !options.entrypointVerifier ||
      typeof options.entrypointVerifier.verify !== "function"
    ) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    if (typeof options.spawnProcess !== "function") {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    const cancelConfirmationMs = options.cancelConfirmationMs ?? 5_000;
    assertBoundedSupervisorInteger(cancelConfirmationMs, 60_000);
    const runtimeLimitMs =
      options.runtimeLimitMs ?? DEFAULT_CODEX_RUNTIME_LIMIT_MS;
    const stdinTimeoutMs =
      options.stdinTimeoutMs ?? DEFAULT_CODEX_STDIN_TIMEOUT_MS;
    const maxStdoutBytes =
      options.maxStdoutBytes ?? DEFAULT_CODEX_STDOUT_BYTES;
    const maxStderrBytes =
      options.maxStderrBytes ?? DEFAULT_CODEX_STDERR_BYTES;
    const maxOutputChunkBytes =
      options.maxOutputChunkBytes ?? DEFAULT_CODEX_OUTPUT_CHUNK_BYTES;
    const outputSinkTimeoutMs =
      options.outputSinkTimeoutMs ??
      DEFAULT_CODEX_OUTPUT_SINK_TIMEOUT_MS;
    const outputDrainTimeoutMs =
      options.outputDrainTimeoutMs ??
      DEFAULT_CODEX_OUTPUT_DRAIN_TIMEOUT_MS;
    assertBoundedSupervisorInteger(
      runtimeLimitMs,
      HARD_CODEX_RUNTIME_LIMIT_MS,
    );
    assertBoundedSupervisorInteger(
      stdinTimeoutMs,
      HARD_CODEX_STDIN_TIMEOUT_MS,
    );
    assertBoundedSupervisorInteger(
      maxStdoutBytes,
      HARD_CODEX_STDOUT_BYTES,
    );
    assertBoundedSupervisorInteger(
      maxStderrBytes,
      HARD_CODEX_STDERR_BYTES,
    );
    assertBoundedSupervisorInteger(
      maxOutputChunkBytes,
      HARD_CODEX_OUTPUT_CHUNK_BYTES,
    );
    assertBoundedSupervisorInteger(
      outputSinkTimeoutMs,
      HARD_CODEX_OUTPUT_TIMEOUT_MS,
    );
    assertBoundedSupervisorInteger(
      outputDrainTimeoutMs,
      HARD_CODEX_OUTPUT_TIMEOUT_MS,
    );

    this.runtimeStaging = options.runtimeStaging;
    this.#entrypointVerifier = options.entrypointVerifier;
    this.#entrypointDescriptor = Object.freeze({
      executable: options.executable,
      prefixArgs: Object.freeze([...(options.prefixArgs ?? [])]),
      platform,
      trustedRoots: Object.freeze([...options.trustedRoots]),
      ...(options.entrypointArgIndex === undefined
        ? {}
        : { entrypointArgIndex: options.entrypointArgIndex }),
      ...(options.packageRoot === undefined
        ? {}
        : { packageRoot: options.packageRoot }),
      ...(options.expectedPackageName === undefined
        ? {}
        : { expectedPackageName: options.expectedPackageName }),
      ...(options.executionClosureFiles === undefined
        ? {}
        : {
            executionClosureFiles: Object.freeze([
              ...options.executionClosureFiles,
            ]),
          }),
    });
    this.#environment = Object.freeze(
      allowlistedEnvironment(options.environment ?? process.env, platform),
    );
    this.#platform = platform;
    this.#spawnProcess = options.spawnProcess;
    this.#cancelConfirmationMs = cancelConfirmationMs;
    this.#runtimeLimitMs = runtimeLimitMs;
    this.#stdinTimeoutMs = stdinTimeoutMs;
    this.#maxStdoutBytes = maxStdoutBytes;
    this.#maxStderrBytes = maxStderrBytes;
    this.#maxOutputChunkBytes = maxOutputChunkBytes;
    this.#outputSinkTimeoutMs = outputSinkTimeoutMs;
    this.#outputDrainTimeoutMs = outputDrainTimeoutMs;
  }

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    let spawnBoundaryCrossed = false;
    let spawnedChild: SpawnedCodexProcess | undefined;
    let spawnedControl:
      | ReturnType<typeof processControl>
      | undefined;
    let spawnedProcessId = -1;
    try {
      assertLaunchPolicy(launch);
      return await this.runtimeStaging.consume(
        launch,
        async (prompt, claim) => {
        let entrypoint: VerifiedCodexEntrypoint;
        try {
          entrypoint = assertVerifiedEntrypoint(
            await this.#entrypointVerifier.verify(
              this.#entrypointDescriptor,
            ),
            this.#platform,
          );
        } catch {
          throw supervisorError(
            "runtime_entrypoint_identity_invalid",
            "The Codex runtime entrypoint identity could not be verified.",
            503,
          );
        }
        const workspace = claim.takeCanonicalWorkspace();
        const cwd = workspace.canonicalWorkspace;
        try {
          sink.registerSensitiveInput({
            promptBytes: prompt,
            workspace,
          });
        } catch {
          throw supervisorError(
            "runtime_output_redaction_failed",
            "The runtime output redaction boundary could not be established.",
            503,
          );
        }
        const args = codexArguments(
          entrypoint.prefixArgs,
          launch.resolvedModel,
          launch.resolvedReasoning,
          launch.toolGrant ?? [],
        );

        let child: SpawnedCodexProcess;
        try {
          child = this.#spawnProcess({
            executable: entrypoint.executable,
            args,
            cwd,
            environment: this.#environment,
            shell: false,
            detached: this.#platform !== "win32",
          });
          spawnedChild = child;
          spawnBoundaryCrossed = true;
        } catch {
          throw supervisorError(
            "runtime_process_start_failed",
            "The Codex runtime process could not be started.",
            503,
          );
        }

        const control = processControl({
          child,
          sink,
          confirmationMs: this.#cancelConfirmationMs,
          runtimeLimitMs: this.#runtimeLimitMs,
          maxStdoutBytes: this.#maxStdoutBytes,
          maxStderrBytes: this.#maxStderrBytes,
          maxOutputChunkBytes: this.#maxOutputChunkBytes,
          outputSinkTimeoutMs: this.#outputSinkTimeoutMs,
          outputDrainTimeoutMs: this.#outputDrainTimeoutMs,
        });
        spawnedControl = control;
        const processId = child.processId;
        spawnedProcessId = processId;
        try {
          await withTimeout(
            child.stdin.writeAndClose(prompt),
            this.#stdinTimeoutMs,
          );
        } catch {
          // Spawn has crossed the ownership boundary. Never reject from this
          // point: even a tree-empty result can still have pipe producers
          // draining into the sink. The startupFailure handle keeps the Host
          // responsible until control.completion proves tree and output
          // closure.
          void control
            .terminateAutomatically("stdin-failure")
            .catch(() => undefined);
          return {
            processId,
            startupFailure: processFailure(
              "runtime_stdin_failed",
              "The Codex runtime input could not be delivered.",
            ),
            completion: control.completion.then((exit) =>
              processFailure(
                "runtime_stdin_failed",
                "The Codex runtime input could not be delivered.",
                exit.exitCode,
              ),
            ),
            cancel: () => control.terminate("cancel"),
          };
        }

        return {
          processId,
          completion: control.completion,
          cancel: control.terminate,
        };
        },
      );
    } catch (error) {
      if (spawnBoundaryCrossed) {
        const recovery = spawnedControl
          ? postControlRecoveryHandle(
              spawnedControl,
              spawnedProcessId,
            )
          : postSpawnRecoveryHandle(
              spawnedChild,
              this.#cancelConfirmationMs,
            );
        if (recovery) return recovery;
        throw new AgentHostError(
          "runtime_process_ownership_unknown",
          "The Codex runtime crossed the process creation boundary without returning a controllable ownership handle.",
          503,
        );
      }
      if (error instanceof RuntimePreSpawnError) throw error;
      if (error instanceof AgentHostError) {
        throw new RuntimePreSpawnError(
          error.code,
          error.message,
          error.status,
        );
      }
      throw new RuntimePreSpawnError(
        "runtime_process_start_failed",
        "The Codex runtime process could not be started.",
        503,
      );
    }
  }

  toJSON(): { kind: "codex-jsonl-runtime-supervisor"; available: true } {
    return { kind: "codex-jsonl-runtime-supervisor", available: true };
  }
}

function postControlRecoveryHandle(
  control: ReturnType<typeof processControl>,
  processId: number,
): RuntimeProcessHandle {
  const failure = processFailure(
    "runtime_process_ownership_unknown",
    "The Codex runtime was terminated after an invalid post-spawn control boundary.",
  );
  void control
    .terminateAutomatically("tree-recovery")
    .catch(() => undefined);
  return {
    processId,
    startupFailure: failure,
    completion: control.completion.then(() => failure),
    cancel: () => control.terminate("cancel"),
  };
}

function postSpawnRecoveryHandle(
  child: SpawnedCodexProcess | undefined,
  confirmationMs: number,
): RuntimeProcessHandle | undefined {
  if (!child) return undefined;
  const terminateTree = boundChildMethod(child, "terminateTree");
  const confirmTreeEmpty = boundChildMethod(
    child,
    "confirmTreeEmpty",
  );
  const closeOutput = boundChildMethod(child, "closeOutput");
  if (!terminateTree || !confirmTreeEmpty || !closeOutput) {
    return undefined;
  }
  let processId = -1;
  try {
    if (
      Number.isSafeInteger(child.processId) &&
      child.processId > 0
    ) {
      processId = child.processId;
    }
  } catch {
    processId = -1;
  }
  const retryDelayMs = Math.min(
    Math.max(Math.floor(confirmationMs / 10), 10),
    250,
  );
  const retryUntilConfirmed = async (
    operation: () => Promise<void>,
  ): Promise<void> => {
    while (true) {
      try {
        await operation();
        return;
      } catch {
        await retryDelay(retryDelayMs);
      }
    }
  };
  const recovery = (async (): Promise<RuntimeProcessExit> => {
    await retryUntilConfirmed(terminateTree);
    await retryUntilConfirmed(confirmTreeEmpty);
    await retryUntilConfirmed(closeOutput);
    return processFailure(
      "runtime_process_ownership_unknown",
      "The Codex runtime was terminated after an invalid post-spawn control boundary.",
    );
  })();
  return {
    processId,
    startupFailure: processFailure(
      "runtime_process_ownership_unknown",
      "The Codex runtime returned an invalid post-spawn control boundary.",
    ),
    completion: recovery,
    cancel: () => withTimeout(recovery, confirmationMs).then(() => undefined),
  };
}

function boundChildMethod(
  child: SpawnedCodexProcess,
  name: "terminateTree" | "confirmTreeEmpty" | "closeOutput",
): (() => Promise<void>) | undefined {
  try {
    const method = child[name];
    return typeof method === "function"
      ? method.bind(child)
      : undefined;
  } catch {
    return undefined;
  }
}

function codexArguments(
  prefixArgs: readonly string[],
  model: string,
  reasoning: SafeRuntimeLaunchSpec["resolvedReasoning"],
  toolGrant: readonly "web-search"[],
): readonly string[] {
  const args = [
    ...prefixArgs,
    "exec",
    "--json",
    "--ephemeral",
    "--color",
    "never",
    "--sandbox",
    "read-only",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "-c",
    toolGrant.includes("web-search")
      ? 'web_search="live"'
      : 'web_search="disabled"',
    "--model",
    model,
    ...(reasoning === "auto"
      ? []
      : ["-c", `model_reasoning_effort="${reasoning}"`]),
    "-",
  ];
  if (args.length > 48 || args.some((arg) => Buffer.byteLength(arg) > 4_096)) {
    throw supervisorError(
      "runtime_launch_invalid",
      "The Codex runtime launch configuration is invalid.",
      400,
    );
  }
  return Object.freeze(args);
}

function processControl(input: {
  child: SpawnedCodexProcess;
  sink: RuntimeOutputSink;
  confirmationMs: number;
  runtimeLimitMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  maxOutputChunkBytes: number;
  outputSinkTimeoutMs: number;
  outputDrainTimeoutMs: number;
}): {
  completion: Promise<RuntimeProcessExit>;
  terminate: (
    reason?: "cancel" | "stdin-failure",
  ) => Promise<void>;
  terminateAutomatically: (
    reason:
      | "runtime-limit"
      | "output-failure"
      | "stdin-failure"
      | "tree-recovery",
  ) => Promise<void>;
} {
  let exited = false;
  let terminationReason:
    | "cancel"
    | "runtime-limit"
    | "output-failure"
    | "stdin-failure"
    | "tree-recovery"
    | undefined;
  let terminationConfirmed = false;
  const rootCompletion = input.child.completion.then(
    (exit) => sanitizedExit(exit),
    () => processFailure(),
  );
  let resolveTreeEmpty!: () => void;
  const treeEmpty = new Promise<void>((resolve) => {
    resolveTreeEmpty = resolve;
  });
  const markTreeEmpty = (): void => {
    if (exited) return;
    exited = true;
    resolveTreeEmpty();
  };

  let terminationController: Promise<void> | undefined;
  let termination: Promise<void> | undefined;
  const terminateFor = (
    reason: NonNullable<typeof terminationReason>,
  ): Promise<void> => {
    if (exited) return Promise.resolve();
    if (!terminationController) {
      terminationReason ??= reason;
      const controller = (async () => {
        await input.child.terminateTree();
        await input.child.confirmTreeEmpty();
        markTreeEmpty();
        terminationConfirmed = true;
      })();
      terminationController = controller;
      void controller.then(
        () => {
          if (terminationController === controller) {
            terminationController = undefined;
            termination = undefined;
          }
        },
        () => {
          if (terminationController === controller) {
            terminationController = undefined;
            termination = undefined;
            terminationConfirmed = false;
          }
        },
      );
      termination = withTimeout(
        controller,
        input.confirmationMs,
      ).catch(() => {
        if (exited) return;
        throw supervisorError(
          "runtime_cancel_failed",
          "The Codex runtime process tree did not confirm termination.",
          503,
        );
      });
    }
    return termination!;
  };

  let automaticRetryTimer: NodeJS.Timeout | undefined;
  const retryDelayMs = Math.min(
    Math.max(Math.floor(input.confirmationMs / 10), 10),
    250,
  );
  const terminateAutomatically = (
    reason:
      | "runtime-limit"
      | "output-failure"
      | "stdin-failure"
      | "tree-recovery",
  ): Promise<void> => {
    const attempt = terminateFor(reason);
    void attempt.catch(() => {
      const controller = terminationController;
      void (controller
        ? controller.catch(() => undefined)
        : Promise.resolve()
      ).then(() => {
        if (exited || automaticRetryTimer) return;
        automaticRetryTimer = setTimeout(() => {
          automaticRetryTimer = undefined;
          void terminateAutomatically(reason).catch(() => undefined);
        }, retryDelayMs);
        automaticRetryTimer.unref();
      });
    });
    return attempt;
  };

  const processCompletion = (async (): Promise<RuntimeProcessExit> => {
    const first = await Promise.race([
      rootCompletion.then((exit) => ({
        kind: "root" as const,
        exit,
      })),
      treeEmpty.then(() => ({ kind: "tree-empty" as const })),
    ]);
    if (first.kind === "tree-empty") {
      return processFailure(
        "runtime_process_completion_unavailable",
        "The Codex runtime process tree became empty without authoritative root completion metadata.",
      );
    }
    const exit = first.exit;
    if (!exited) {
      try {
        await withTimeout(
          input.child.confirmTreeEmpty(),
          input.confirmationMs,
        );
        markTreeEmpty();
      } catch {
        void terminateAutomatically("tree-recovery").catch(
          () => undefined,
        );
      }
    }
    await treeEmpty;
    return exit;
  })();

  let outputClosure: Promise<void> | undefined;
  const closeOutputUntilConfirmed = (): Promise<void> => {
    outputClosure ??= (async () => {
      while (true) {
        try {
          await input.child.closeOutput();
          return;
        } catch {
          await retryDelay(retryDelayMs);
        }
      }
    })();
    return outputClosure;
  };

  const pumpOutput = async (
    stream: AsyncIterable<Uint8Array | string>,
    sink: (chunk: Uint8Array | string) => Promise<void>,
    bounds: {
      maxBytes: number;
      maxChunkBytes: number;
      sinkTimeoutMs: number;
    },
  ): Promise<RuntimeProcessExit | undefined> => {
    try {
      await pump(stream, sink, bounds);
      return undefined;
    } catch (error) {
      await terminateAutomatically("output-failure").catch(() => undefined);
      await closeOutputUntilConfirmed();
      if (error instanceof RuntimeOutputLimitError) {
        return processFailure(
          "runtime_output_limit_exceeded",
          "The Codex runtime output exceeded its safety limit.",
        );
      }
      return processFailure(
        "runtime_output_failed",
        "The Codex runtime output could not be persisted.",
      );
    }
  };
  const output = Promise.all([
    pumpOutput(input.child.stdout, input.sink.stdout, {
      maxBytes: input.maxStdoutBytes,
      maxChunkBytes: input.maxOutputChunkBytes,
      sinkTimeoutMs: input.outputSinkTimeoutMs,
    }),
    pumpOutput(input.child.stderr, input.sink.stderr, {
      maxBytes: input.maxStderrBytes,
      maxChunkBytes: input.maxOutputChunkBytes,
      sinkTimeoutMs: input.outputSinkTimeoutMs,
    }),
  ]).then((results) => results.find((result) => result !== undefined));

  const enforceRuntimeLimit = (): void => {
    void terminateAutomatically("runtime-limit").catch(() => undefined);
  };
  const runtimeTimer = setTimeout(
    enforceRuntimeLimit,
    input.runtimeLimitMs,
  );
  runtimeTimer.unref();

  const completion = (async (): Promise<RuntimeProcessExit> => {
    try {
      const exit = await processCompletion;
      let outputFailure: RuntimeProcessExit | undefined;
      try {
        outputFailure = await withTimeout(
          output,
          input.outputDrainTimeoutMs,
        );
      } catch {
        await closeOutputUntilConfirmed();
        await output;
        outputFailure = processFailure(
          "runtime_output_drain_timeout",
          "The Codex runtime output did not drain before its safety deadline.",
        );
      }
      if (outputFailure) return outputFailure;
      if (terminationReason) {
        await termination?.catch(() => undefined);
        if (terminationReason === "runtime-limit") {
          return processFailure(
            "runtime_time_limit_exceeded",
            "The Codex runtime exceeded its execution time limit.",
            124,
          );
        }
        if (terminationReason === "cancel" && terminationConfirmed) {
          return {
            exitCode: 130,
            failureCode: "runtime_cancelled",
            sanitizedFailureDetail:
              "The Codex runtime process was cancelled.",
          };
        }
        if (terminationReason === "tree-recovery") {
          return processFailure(
            "runtime_process_tree_recovered",
            "The Codex runtime root exited before its process tree was empty.",
          );
        }
      }
      return exit;
    } finally {
      clearTimeout(runtimeTimer);
      if (automaticRetryTimer) clearTimeout(automaticRetryTimer);
    }
  })();

  return {
    completion,
    terminate: (reason = "cancel") => terminateFor(reason),
    terminateAutomatically,
  };
}

async function pump(
  stream: AsyncIterable<Uint8Array | string>,
  sink: (chunk: Uint8Array | string) => Promise<void>,
  bounds: {
    maxBytes: number;
    maxChunkBytes: number;
    sinkTimeoutMs: number;
  },
): Promise<void> {
  let observedBytes = 0;
  for await (const chunk of stream) {
    const chunkBytes =
      typeof chunk === "string"
        ? Buffer.byteLength(chunk, "utf8")
        : chunk.byteLength;
    if (
      !Number.isSafeInteger(chunkBytes) ||
      chunkBytes > bounds.maxChunkBytes ||
      observedBytes > bounds.maxBytes - chunkBytes
    ) {
      throw new RuntimeOutputLimitError();
    }
    observedBytes += chunkBytes;
    await withTimeout(sink(chunk), bounds.sinkTimeoutMs);
  }
}

class RuntimeOutputLimitError extends Error {
  constructor() {
    super("runtime_output_limit_exceeded");
    this.name = "RuntimeOutputLimitError";
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("process_exit_confirmation_timeout")),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function retryDelay(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function allowlistedEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let totalBytes = 0;
  for (const [sourceName, value] of Object.entries(source)) {
    const name = platform === "win32" ? sourceName.toUpperCase() : sourceName;
    if (!ALLOWED_ENVIRONMENT.has(name)) continue;
    if (typeof value !== "string" || /[\0\r\n]/u.test(value)) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    const entryBytes =
      Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8");
    if (
      Buffer.byteLength(value, "utf8") > MAX_ENVIRONMENT_VALUE_BYTES ||
      totalBytes + entryBytes > MAX_ENVIRONMENT_TOTAL_BYTES ||
      Object.hasOwn(result, name)
    ) {
      throw supervisorError(
        "runtime_supervisor_config_invalid",
        "The Codex runtime supervisor is not configured correctly.",
        500,
      );
    }
    result[name] = value;
    totalBytes += entryBytes;
  }
  return result;
}

function assertLaunchPolicy(launch: SafeRuntimeLaunchSpec): void {
  if (
    launch.runtimeKind !== "codex-cli" ||
    launch.effectiveSandbox !== "read-only" ||
    !SAFE_MODEL.test(launch.resolvedModel) ||
    !SAFE_REASONING.has(launch.resolvedReasoning)
  ) {
    throw supervisorError(
      "runtime_launch_invalid",
      "The Codex runtime launch configuration is invalid.",
      400,
    );
  }
}

function assertAbsoluteExecutable(
  executable: string,
  platform: NodeJS.Platform,
): void {
  if (typeof executable !== "string") {
    throw supervisorError(
      "runtime_supervisor_config_invalid",
      "The Codex runtime supervisor is not configured correctly.",
      500,
    );
  }
  const isAbsolute =
    platform === "win32"
      ? path.win32.isAbsolute(executable)
      : path.posix.isAbsolute(executable);
  if (
    !isAbsolute ||
    /[\0\r\n]/u.test(executable)
  ) {
    throw supervisorError(
      "runtime_supervisor_config_invalid",
      "The Codex runtime supervisor is not configured correctly.",
      500,
    );
  }
}

function assertVerifiedEntrypoint(
  value: VerifiedCodexEntrypoint,
  platform: NodeJS.Platform,
): VerifiedCodexEntrypoint {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.executable !== "string" ||
    !Array.isArray(value.prefixArgs) ||
    typeof value.identityHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.identityHash) ||
    value.executionIsolation !== "host-private-immutable"
  ) {
    throw supervisorError(
      "runtime_entrypoint_identity_invalid",
      "The Codex runtime entrypoint identity could not be verified.",
      503,
    );
  }
  assertAbsoluteExecutable(value.executable, platform);
  assertPrefixArgs(value.prefixArgs);
  return Object.freeze({
    executable: value.executable,
    prefixArgs: Object.freeze([...value.prefixArgs]),
    identityHash: value.identityHash,
    executionIsolation: value.executionIsolation,
  });
}

function assertPrefixArgs(prefixArgs: readonly string[]): void {
  if (
    prefixArgs.length > 16 ||
    prefixArgs.some(
      (arg) =>
        typeof arg !== "string" ||
        !arg ||
        /[\0\r\n]/u.test(arg) ||
        Buffer.byteLength(arg) > 4_096,
    )
  ) {
    throw supervisorError(
      "runtime_supervisor_config_invalid",
      "The Codex runtime supervisor is not configured correctly.",
      500,
    );
  }
}

function assertBoundedSupervisorInteger(
  value: number,
  maximum: number,
): void {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw supervisorError(
      "runtime_supervisor_config_invalid",
      "The Codex runtime supervisor is not configured correctly.",
      500,
    );
  }
}

function sanitizedExit(value: unknown): RuntimeProcessExit {
  let exitCode: unknown;
  let suppliedFailureCode: unknown;
  let suppliedFailureDetail: unknown;
  try {
    if (!value || typeof value !== "object") return processFailure();
    const exit = value as Record<string, unknown>;
    exitCode = exit.exitCode;
    suppliedFailureCode = exit.failureCode;
    suppliedFailureDetail = exit.sanitizedFailureDetail;
  } catch {
    return processFailure();
  }
  if (
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode)
  ) {
    return processFailure();
  }
  if (
    exitCode === 0 &&
    suppliedFailureCode === undefined &&
    suppliedFailureDetail === undefined
  ) {
    return { exitCode: 0 };
  }
  const failureCode =
    typeof suppliedFailureCode === "string" &&
    /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(suppliedFailureCode)
      ? suppliedFailureCode
      : "runtime_process_failed";
  return processFailure(
    failureCode,
    "The Codex runtime process exited unsuccessfully.",
    exitCode === 0 ? -1 : exitCode,
  );
}

function processFailure(
  failureCode = "runtime_process_failed",
  sanitizedFailureDetail = "The Codex runtime process exited unsuccessfully.",
  exitCode = -1,
): RuntimeProcessExit {
  return {
    exitCode:
      Number.isSafeInteger(exitCode) && exitCode !== 0
        ? exitCode
        : -1,
    failureCode,
    sanitizedFailureDetail,
  };
}

function supervisorError(
  code: string,
  message: string,
  status: number,
): AgentHostError {
  return new AgentHostError(code, message, status);
}
