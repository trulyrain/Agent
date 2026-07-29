import { createHash } from "node:crypto";
import path from "node:path";
import { inspect } from "node:util";

import { AgentHostError } from "../errors";
import type {
  SafeTerminalLaunchSpec,
  TerminalProcessHandle,
  TerminalProcessOutputSink,
  TerminalProcessSupervisor,
} from "./terminal-supervisor";

const DEFAULT_MAX_ENTRIES = 128;
const HARD_MAX_ENTRIES = 1_024;
const DEFAULT_TTL_MS = 30_000;
const HARD_MAX_TTL_MS = 60_000;
const MAX_CANONICAL_WORKSPACE_BYTES = 32 * 1024;
const TERMINAL_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

type RealpathResolver = (candidate: string) => Promise<string> | string;

export interface TerminalWorkspaceClaimRegistryOptions {
  canonicalWorkspaceRoot: string;
  realpath: RealpathResolver;
  clock?: () => number;
  maxEntries?: number;
  ttlMs?: number;
}

export interface IssueTerminalWorkspaceClaimInput {
  launch: SafeTerminalLaunchSpec;
  workspacePath: string;
}

export interface TerminalWorkspaceClaimReceipt {
  schemaVersion: 1;
  terminalSessionId: string;
  generation: number;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
  expiresAtMs: number;
}

export interface TerminalWorkspaceClaimStageResult {
  receipt: TerminalWorkspaceClaimReceipt;
  replayed: boolean;
}

export interface TerminalCanonicalWorkspaceProof {
  terminalSessionId: string;
  generation: number;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  canonicalWorkspace: string;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
}

export interface ClaimedTerminalProcessSupervisor {
  available(): boolean;
  start(
    launch: SafeTerminalLaunchSpec,
    workspace: TerminalWorkspaceClaim,
    sink: TerminalProcessOutputSink,
  ): Promise<TerminalProcessHandle>;
}

interface TerminalLaunchBinding {
  terminalSessionId: string;
  generation: number;
  projectId: string;
  workspaceBindingId: string;
  workspaceBindingRevision: number;
  shellProfileId: string;
  relativeCwd: string;
  columns: number;
  rows: number;
}

interface TerminalWorkspaceClaimEntry {
  binding: TerminalLaunchBinding;
  canonicalWorkspace?: string;
  canonicalWorkspaceHash: string;
  canonicalWorkspaceByteCount: number;
  expiresAtMs: number;
  state: "issued" | "consuming" | "consumed";
}

/**
 * Opaque one-shot transfer of a canonical managed workspace to the terminal
 * process boundary. The absolute path is never serializable or inspectable.
 */
export class TerminalWorkspaceClaim {
  #workspace: TerminalCanonicalWorkspaceProof | undefined;

  constructor(workspace: TerminalCanonicalWorkspaceProof) {
    this.#workspace = new OpaqueTerminalCanonicalWorkspaceProof(workspace);
  }

  takeCanonicalWorkspace(): TerminalCanonicalWorkspaceProof {
    const workspace = this.#workspace;
    if (!workspace) {
      throw claimError(
        "terminal_workspace_claim_consumed",
        "The terminal workspace claim has already been consumed.",
        409,
      );
    }
    this.#workspace = undefined;
    return workspace;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "TerminalWorkspaceClaim {}";
  }
}

class OpaqueTerminalCanonicalWorkspaceProof
  implements TerminalCanonicalWorkspaceProof
{
  readonly #proof: TerminalCanonicalWorkspaceProof;

  constructor(proof: TerminalCanonicalWorkspaceProof) {
    this.#proof = Object.freeze({ ...proof });
    Object.freeze(this);
  }

  get terminalSessionId(): string {
    return this.#proof.terminalSessionId;
  }

  get generation(): number {
    return this.#proof.generation;
  }

  get workspaceBindingId(): string {
    return this.#proof.workspaceBindingId;
  }

  get workspaceBindingRevision(): number {
    return this.#proof.workspaceBindingRevision;
  }

  get canonicalWorkspace(): string {
    return this.#proof.canonicalWorkspace;
  }

  get canonicalWorkspaceHash(): string {
    return this.#proof.canonicalWorkspaceHash;
  }

  get canonicalWorkspaceByteCount(): number {
    return this.#proof.canonicalWorkspaceByteCount;
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "TerminalCanonicalWorkspaceProof {}";
  }
}

/**
 * Bounded memory-only bridge between the server-owned workspace snapshot and
 * the Host-owned terminal process boundary.
 */
export class TerminalWorkspaceClaimRegistry {
  readonly #canonicalWorkspaceRoot: string;
  readonly #realpath: RealpathResolver;
  readonly #clock: () => number;
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #entries = new Map<string, TerminalWorkspaceClaimEntry>();

  constructor(options: TerminalWorkspaceClaimRegistryOptions) {
    assertSafeAbsolutePath(options.canonicalWorkspaceRoot);
    assertBoundedInteger(
      options.maxEntries ?? DEFAULT_MAX_ENTRIES,
      1,
      HARD_MAX_ENTRIES,
    );
    assertBoundedInteger(
      options.ttlMs ?? DEFAULT_TTL_MS,
      1,
      HARD_MAX_TTL_MS,
    );
    if (typeof options.realpath !== "function") {
      throw claimError(
        "terminal_workspace_claim_config_invalid",
        "The terminal workspace claim registry is not configured correctly.",
        500,
      );
    }
    this.#canonicalWorkspaceRoot = options.canonicalWorkspaceRoot;
    this.#realpath = options.realpath;
    this.#clock = options.clock ?? Date.now;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  get size(): number {
    this.#pruneExpired(this.#now());
    return this.#entries.size;
  }

  async issue(
    input: IssueTerminalWorkspaceClaimInput,
  ): Promise<TerminalWorkspaceClaimReceipt> {
    return (await this.issueWithResult(input)).receipt;
  }

  async issueWithResult(
    input: IssueTerminalWorkspaceClaimInput,
  ): Promise<TerminalWorkspaceClaimStageResult> {
    const now = this.#now();
    this.#pruneExpired(now);
    assertLaunch(input.launch);
    const initiallyExisting = this.#entries.has(
      input.launch.terminalSessionId,
    );
    if (!initiallyExisting && this.#entries.size >= this.#maxEntries) {
      throw claimError(
        "terminal_workspace_claim_capacity",
        "The terminal workspace claim registry is at capacity.",
        503,
      );
    }

    assertSafeAbsolutePath(input.workspacePath);
    const canonicalRoot = await this.#resolveCanonical(
      this.#canonicalWorkspaceRoot,
    );
    const canonicalWorkspace = await this.#resolveCanonical(
      input.workspacePath,
    );
    assertInsideCanonicalRoot(canonicalRoot, canonicalWorkspace);
    assertExactManagedProjectWorkspace(
      canonicalRoot,
      canonicalWorkspace,
      input.launch.projectId,
    );

    const committedAt = this.#now();
    this.#pruneExpired(committedAt);
    const proof = canonicalWorkspaceProof(
      input.launch,
      canonicalWorkspace,
    );
    const existing = this.#entries.get(
      input.launch.terminalSessionId,
    );
    if (existing) {
      if (
        existing.state !== "issued" ||
        !existing.canonicalWorkspace ||
        !sameLaunchBinding(existing.binding, input.launch) ||
        existing.canonicalWorkspaceHash !==
          proof.canonicalWorkspaceHash ||
        existing.canonicalWorkspaceByteCount !==
          proof.canonicalWorkspaceByteCount ||
        !sameCanonicalPath(
          existing.canonicalWorkspace,
          canonicalWorkspace,
        )
      ) {
        throw claimError(
          "terminal_workspace_claim_mismatch",
          "The terminal workspace claim retry does not match.",
          409,
        );
      }
      return {
        receipt: receiptFromEntry(
          input.launch,
          existing,
        ),
        replayed: true,
      };
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw claimError(
        "terminal_workspace_claim_capacity",
        "The terminal workspace claim registry is at capacity.",
        503,
      );
    }

    const expiresAtMs = expirationFrom(committedAt, this.#ttlMs);
    this.#entries.set(input.launch.terminalSessionId, {
      binding: launchBinding(input.launch),
      canonicalWorkspace,
      canonicalWorkspaceHash: proof.canonicalWorkspaceHash,
      canonicalWorkspaceByteCount: proof.canonicalWorkspaceByteCount,
      expiresAtMs,
      state: "issued",
    });
    return {
      receipt: Object.freeze({
        schemaVersion: 1,
        terminalSessionId: input.launch.terminalSessionId,
        generation: input.launch.generation,
        workspaceBindingId: input.launch.workspaceBindingId,
        workspaceBindingRevision:
          input.launch.workspaceBindingRevision,
        canonicalWorkspaceHash: proof.canonicalWorkspaceHash,
        canonicalWorkspaceByteCount:
          proof.canonicalWorkspaceByteCount,
        expiresAtMs,
      }),
      replayed: false,
    };
  }

  discard(launch: SafeTerminalLaunchSpec): boolean {
    this.#pruneExpired(this.#now());
    const entry = this.#entries.get(launch.terminalSessionId);
    if (!entry || entry.state !== "issued" || !entry.canonicalWorkspace) {
      return false;
    }
    if (!sameLaunchBinding(entry.binding, launch)) {
      throw claimError(
        "terminal_workspace_claim_mismatch",
        "The terminal workspace claim does not match this launch.",
        409,
      );
    }
    this.#entries.delete(launch.terminalSessionId);
    entry.canonicalWorkspace = undefined;
    return true;
  }

  async consume(
    launch: SafeTerminalLaunchSpec,
  ): Promise<TerminalWorkspaceClaim> {
    assertLaunch(launch);
    const entry = this.#entries.get(launch.terminalSessionId);
    if (!entry) {
      throw claimError(
        "terminal_workspace_claim_missing",
        "No terminal workspace claim exists for this session.",
        404,
      );
    }
    if (entry.expiresAtMs <= this.#now()) {
      this.#entries.delete(launch.terminalSessionId);
      entry.canonicalWorkspace = undefined;
      throw claimError(
        "terminal_workspace_claim_expired",
        "The terminal workspace claim has expired.",
        410,
      );
    }
    if (entry.state !== "issued" || !entry.canonicalWorkspace) {
      throw claimError(
        "terminal_workspace_claim_consumed",
        "The terminal workspace claim has already been consumed.",
        409,
      );
    }
    if (!sameLaunchBinding(entry.binding, launch)) {
      throw claimError(
        "terminal_workspace_claim_mismatch",
        "The terminal workspace claim does not match this launch.",
        409,
      );
    }

    entry.state = "consuming";
    const issuedWorkspace = entry.canonicalWorkspace;
    try {
      const canonicalRoot = await this.#resolveCanonical(
        this.#canonicalWorkspaceRoot,
      );
      const canonicalWorkspace = await this.#resolveCanonical(
        issuedWorkspace,
      );
      assertInsideCanonicalRoot(canonicalRoot, canonicalWorkspace);
      assertExactManagedProjectWorkspace(
        canonicalRoot,
        canonicalWorkspace,
        launch.projectId,
      );
      if (!sameCanonicalPath(issuedWorkspace, canonicalWorkspace)) {
        throw claimError(
          "terminal_workspace_changed",
          "The terminal workspace changed after claim issuance.",
          409,
        );
      }
      const proof = canonicalWorkspaceProof(launch, canonicalWorkspace);
      if (
        proof.canonicalWorkspaceHash !== entry.canonicalWorkspaceHash ||
        proof.canonicalWorkspaceByteCount !==
          entry.canonicalWorkspaceByteCount
      ) {
        throw claimError(
          "terminal_workspace_changed",
          "The terminal workspace changed after claim issuance.",
          409,
        );
      }
      if (entry.expiresAtMs <= this.#now()) {
        throw claimError(
          "terminal_workspace_claim_expired",
          "The terminal workspace claim has expired.",
          410,
        );
      }
      entry.state = "consumed";
      entry.canonicalWorkspace = undefined;
      return new TerminalWorkspaceClaim(proof);
    } catch (error) {
      entry.state = "consumed";
      entry.canonicalWorkspace = undefined;
      if (error instanceof AgentHostError) throw error;
      throw claimError(
        "terminal_workspace_invalid",
        "The terminal workspace could not be verified.",
        400,
      );
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  toJSON(): { kind: "terminal-workspace-claim-registry"; size: number } {
    return {
      kind: "terminal-workspace-claim-registry",
      size: this.size,
    };
  }

  async #resolveCanonical(candidate: string): Promise<string> {
    let canonical: string;
    try {
      canonical = await this.#realpath(candidate);
    } catch {
      throw claimError(
        "terminal_workspace_invalid",
        "The terminal workspace could not be verified.",
        400,
      );
    }
    assertSafeAbsolutePath(canonical);
    return canonical;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw claimError(
        "terminal_workspace_claim_config_invalid",
        "The terminal workspace claim registry clock is invalid.",
        500,
      );
    }
    return now;
  }

  #pruneExpired(now: number): void {
    for (const [sessionId, entry] of this.#entries) {
      if (entry.expiresAtMs <= now) {
        entry.canonicalWorkspace = undefined;
        this.#entries.delete(sessionId);
      }
    }
  }
}

function receiptFromEntry(
  launch: SafeTerminalLaunchSpec,
  entry: TerminalWorkspaceClaimEntry,
): TerminalWorkspaceClaimReceipt {
  return Object.freeze({
    schemaVersion: 1,
    terminalSessionId: launch.terminalSessionId,
    generation: launch.generation,
    workspaceBindingId: launch.workspaceBindingId,
    workspaceBindingRevision: launch.workspaceBindingRevision,
    canonicalWorkspaceHash: entry.canonicalWorkspaceHash,
    canonicalWorkspaceByteCount:
      entry.canonicalWorkspaceByteCount,
    expiresAtMs: entry.expiresAtMs,
  });
}

/**
 * Production supervisor boundary: a process-capable implementation cannot be
 * reached until the exact one-shot workspace claim has been consumed.
 */
export class TerminalWorkspaceClaimingSupervisor
  implements TerminalProcessSupervisor
{
  constructor(
    private readonly claims: TerminalWorkspaceClaimRegistry,
    private readonly supervisor: ClaimedTerminalProcessSupervisor,
  ) {
    if (
      !(claims instanceof TerminalWorkspaceClaimRegistry) ||
      !supervisor ||
      typeof supervisor.available !== "function" ||
      typeof supervisor.start !== "function"
    ) {
      throw claimError(
        "terminal_workspace_claim_config_invalid",
        "The claimed terminal supervisor is not configured correctly.",
        500,
      );
    }
  }

  available(): boolean {
    return this.supervisor.available();
  }

  async start(
    launch: SafeTerminalLaunchSpec,
    sink: TerminalProcessOutputSink,
  ): Promise<TerminalProcessHandle> {
    const claim = await this.claims.consume(launch);
    return this.supervisor.start(launch, claim, sink);
  }
}

function launchBinding(
  launch: SafeTerminalLaunchSpec,
): TerminalLaunchBinding {
  return {
    terminalSessionId: launch.terminalSessionId,
    generation: launch.generation,
    projectId: launch.projectId,
    workspaceBindingId: launch.workspaceBindingId,
    workspaceBindingRevision: launch.workspaceBindingRevision,
    shellProfileId: launch.shellProfileId,
    relativeCwd: launch.relativeCwd,
    columns: launch.dimensions.columns,
    rows: launch.dimensions.rows,
  };
}

function sameLaunchBinding(
  binding: TerminalLaunchBinding,
  launch: SafeTerminalLaunchSpec,
): boolean {
  return (
    binding.terminalSessionId === launch.terminalSessionId &&
    binding.generation === launch.generation &&
    binding.projectId === launch.projectId &&
    binding.workspaceBindingId === launch.workspaceBindingId &&
    binding.workspaceBindingRevision === launch.workspaceBindingRevision &&
    binding.shellProfileId === launch.shellProfileId &&
    binding.relativeCwd === launch.relativeCwd &&
    binding.columns === launch.dimensions.columns &&
    binding.rows === launch.dimensions.rows
  );
}

function canonicalWorkspaceProof(
  launch: SafeTerminalLaunchSpec,
  canonicalWorkspace: string,
): TerminalCanonicalWorkspaceProof {
  const canonicalWorkspaceByteCount = Buffer.byteLength(
    canonicalWorkspace,
    "utf8",
  );
  return {
    terminalSessionId: launch.terminalSessionId,
    generation: launch.generation,
    workspaceBindingId: launch.workspaceBindingId,
    workspaceBindingRevision: launch.workspaceBindingRevision,
    canonicalWorkspace,
    canonicalWorkspaceHash: createHash("sha256")
      .update(canonicalWorkspace, "utf8")
      .digest("hex"),
    canonicalWorkspaceByteCount,
  };
}

function assertLaunch(launch: SafeTerminalLaunchSpec): void {
  if (
    !TERMINAL_IDENTIFIER.test(launch.terminalSessionId) ||
    !TERMINAL_IDENTIFIER.test(launch.projectId) ||
    !TERMINAL_IDENTIFIER.test(launch.workspaceBindingId) ||
    !TERMINAL_IDENTIFIER.test(launch.shellProfileId) ||
    !Number.isSafeInteger(launch.generation) ||
    launch.generation < 1 ||
    !Number.isSafeInteger(launch.workspaceBindingRevision) ||
    launch.workspaceBindingRevision < 1
  ) {
    throw claimError(
      "terminal_workspace_claim_invalid",
      "The terminal workspace claim binding is invalid.",
      400,
    );
  }
}

function assertSafeAbsolutePath(candidate: string): void {
  if (
    typeof candidate !== "string" ||
    !path.isAbsolute(candidate) ||
    /[\0\r\n]/u.test(candidate) ||
    Buffer.byteLength(candidate, "utf8") > MAX_CANONICAL_WORKSPACE_BYTES ||
    Buffer.from(candidate, "utf8").toString("utf8") !== candidate
  ) {
    throw claimError(
      "terminal_workspace_invalid",
      "The terminal workspace path is invalid.",
      400,
    );
  }
}

function assertInsideCanonicalRoot(
  canonicalRoot: string,
  canonicalWorkspace: string,
): void {
  const relative = path.relative(canonicalRoot, canonicalWorkspace);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw claimError(
      "terminal_workspace_outside_root",
      "The terminal workspace is outside the configured workspace root.",
      403,
    );
  }
}

function assertExactManagedProjectWorkspace(
  canonicalRoot: string,
  canonicalWorkspace: string,
  projectId: string,
): void {
  const expectedWorkspace = path.join(
    canonicalRoot,
    "projects",
    projectId,
  );
  if (!sameCanonicalPath(expectedWorkspace, canonicalWorkspace)) {
    throw claimError(
      "terminal_workspace_project_mismatch",
      "The terminal workspace is not the authorized managed project root.",
      403,
    );
  }
}

function sameCanonicalPath(left: string, right: string): boolean {
  return path.relative(left, right) === "";
}

function assertBoundedInteger(
  value: number,
  minimum: number,
  maximum: number,
): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw claimError(
      "terminal_workspace_claim_config_invalid",
      "The terminal workspace claim registry is not configured correctly.",
      500,
    );
  }
}

function expirationFrom(now: number, ttlMs: number): number {
  const expiresAtMs = now + ttlMs;
  if (!Number.isSafeInteger(expiresAtMs)) {
    throw claimError(
      "terminal_workspace_claim_config_invalid",
      "The terminal workspace claim registry clock is invalid.",
      500,
    );
  }
  return expiresAtMs;
}

function claimError(
  code: string,
  message: string,
  status: number,
): AgentHostError {
  return new AgentHostError(code, message, status);
}
