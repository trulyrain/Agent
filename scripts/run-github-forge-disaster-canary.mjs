import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const canaryRoot = path.join(repositoryRoot, ".ari-build", "github-disaster-canary");
const databasePath = path.join(canaryRoot, "agent-host.db");
const ariStorePath = path.join(canaryRoot, "ari.json");
const repositoryPath = path.join(canaryRoot, "repository");
const token = "g".repeat(48);
const connectionId = "forge:canary:github-host-crash";
const projectId = "project-github-disaster-canary";
const runId = "run-github-disaster-canary";
const expectedProtocolVersion = 9;

if (process.argv.includes("--child")) {
  await childMain();
} else {
  await parentMain();
}

async function parentMain() {
  const input = parseArguments(process.argv.slice(2));
  let credential = await githubCredential();
  const git = await attestedGit();
  let first;
  let second;
  try {
    await assertRemoteBranch(input, false);
    await rm(canaryRoot, { recursive: true, force: true });
    await mkdir(canaryRoot, { recursive: true });
    await cloneRepository(git.path, input, repositoryPath);
    await assertCommit(git.path, repositoryPath, input.sourceSha);
    await writeFile(ariStorePath, `${JSON.stringify({
      version: 4,
      forgeConnections: [{
        schemaVersion: 1,
        id: connectionId,
        revision: 1,
        displayName: "GitHub disaster canary",
        enabled: true,
        managedBy: "system",
        kind: "github",
        baseUrl: "https://github.com",
        secretRef: {
          kind: "windows-dpapi",
          reference: "memory-only-github-canary",
        },
        secretConfigured: true,
        health: "ready",
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
      }],
    })}\n`, { encoding: "utf8", mode: 0o600 });

    const pushParams = await forgeParams({
      actionId: "github-disaster-canary-push",
      projectId,
      runId,
      connectionId,
      timestamp: input.timestamp,
      action: {
        kind: "push",
        repositoryExternalId: input.repository,
        branch: input.canaryBranch,
        sourceSha: input.sourceSha,
        protectedBranch: false,
      },
    });

    first = await startChild({ credential, git, crashAfterPush: true });
    await stage(first.url, pushParams);
    let transportLost = false;
    try {
      await rpc(first.url, "forge.action.execute", pushParams);
    } catch {
      transportLost = true;
    }
    assert.equal(transportLost, true);
    const crash = await waitForExit(first.child);
    assert.equal(crash.code, 86);
    await assertRemoteBranch(input, true);
    await archiveDeadWriterMarker(first.child.pid);

    second = await startChild({ credential, git, crashAfterPush: false });
    const recovered = await rpc(second.url, "forge.action.execute", pushParams);
    assert.equal(recovered.action.state, "applied");
    assert.equal(recovered.action.externalObjectId, input.canaryBranch);
    const replay = await rpc(second.url, "forge.action.execute", pushParams);
    assert.deepEqual(replay.action, recovered.action);

    const revokedBranch = `${input.canaryBranch}-revoked`;
    const revokedParams = await forgeParams({
      actionId: "github-disaster-canary-revoked-push",
      projectId,
      runId,
      connectionId,
      timestamp: input.timestamp,
      action: {
        kind: "push",
        repositoryExternalId: input.repository,
        branch: revokedBranch,
        sourceSha: input.sourceSha,
        protectedBranch: false,
      },
    });
    await stage(second.url, revokedParams);
    await controlCredential(second.child, "revoke");
    let credentialRemovalBlocked = false;
    try {
      await rpc(second.url, "forge.action.execute", revokedParams);
    } catch (error) {
      credentialRemovalBlocked = error instanceof Error &&
        error.message.includes("forge_credential_unavailable");
    }
    assert.equal(credentialRemovalBlocked, true);
    await assertRemoteBranch({ ...input, canaryBranch: revokedBranch }, false);

    await controlCredential(second.child, "restore", credential);
    const draftParams = await forgeParams({
      actionId: "github-disaster-canary-draft-pr",
      projectId,
      runId,
      connectionId,
      timestamp: input.timestamp,
      action: {
        kind: "draft-change-request",
        repositoryExternalId: input.repository,
        sourceBranch: input.canaryBranch,
        targetBranch: input.baseBranch,
        title: "Ari disaster recovery canary",
        description: "Bounded Host crash recovery canary. No merge is requested.",
        targetProtected: true,
      },
    });
    const draft = await rpc(second.url, "forge.action.execute", draftParams);
    assert.equal(draft.action.state, "applied");
    const draftReplay = await rpc(second.url, "forge.action.execute", draftParams);
    assert.deepEqual(draftReplay.action, draft.action);
    const changeRequestId = String(draft.action.externalObjectId);
    assert.match(changeRequestId, /^\d+$/u);

    second.child.send({ type: "shutdown" });
    const stopped = await waitForExit(second.child);
    assert.equal(stopped.code, 0);
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      forgeKind: "github",
      repository: input.repository,
      branch: input.canaryBranch,
      sourceSha: input.sourceSha,
      hostCrashes: 1,
      recoveredState: recovered.action.state,
      replayStable: true,
      duplicateRemotePushes: 0,
      credentialRemovalBlocked,
      revokedBranchCreated: false,
      draftChangeRequest: Number(changeRequestId),
      draftUrl: `https://github.com/${input.repository}/pull/${changeRequestId}`,
      credentialTransport: "parent-memory-to-child-ipc",
      credentialPersisted: false,
      productionReady: false,
    })}\n`);
  } finally {
    credential = "";
    await stopChild(first?.child);
    await stopChild(second?.child);
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

async function childMain() {
  const bootstrap = await waitForBootstrap();
  let credential = bootstrap.credential;
  const { AgentHostDatabase } = await import("../.ari-build/agent-host/database.js");
  const { ForgeHostRuntime } = await import("../.ari-build/agent-host/forge/forge-host-runtime.js");
  const { GitPushStageRegistry } = await import("../.ari-build/agent-host/forge/git-push-stage.js");
  const { AgentHostServer } = await import("../.ari-build/agent-host/server.js");
  const { TrustedGitExecutor } = await import("../.ari-build/agent-host/workspace/trusted-git-executor.js");
  const database = new AgentHostDatabase(databasePath);
  const orchestration = database.orchestrationJournalV8();
  if (!orchestration.snapshot(runId)) {
    orchestration.createRun({
      runId,
      projectId,
      threadId: "thread-github-disaster-canary",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      timestamp: bootstrap.timestamp,
    });
  }
  const staging = new GitPushStageRegistry();
  const executor = await TrustedGitExecutor.create({
    executablePath: bootstrap.gitPath,
    expectedSha256: bootstrap.gitSha256,
    environment: process.env,
  });
  const forgeRuntime = new ForgeHostRuntime(database, {
    ariStorePath,
    secretStore: { get: async () => credential || undefined },
    gitPush: {
      staging,
      executor,
      ...(bootstrap.crashAfterPush
        ? { afterPush: () => process.exit(86) }
        : {}),
    },
  });
  const server = new AgentHostServer({
    database,
    token,
    hostId: randomUUID(),
    port: bootstrap.port,
    forgeRuntime,
  });
  process.on("message", (message) => {
    if (message?.type === "credential-control") {
      credential = message.operation === "restore" ? message.credential : "";
      process.send?.({ type: "credential-control-complete", nonce: message.nonce });
      return;
    }
    if (message?.type !== "shutdown") return;
    credential = "";
    void server.close().then(() => {
      database.close();
      process.exit(0);
    });
  });
  await server.start();
  process.send?.({ type: "ready", url: server.url });
}

async function startChild({ credential, git, crashAfterPush }) {
  const port = await availablePort();
  const child = fork(fileURLToPath(import.meta.url), ["--child"], {
    silent: true,
    env: { NODE_ENV: "production" },
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("github_disaster_child_timeout")), 30_000);
    child.on("message", (message) => {
      if (message?.type !== "ready") return;
      clearTimeout(timer);
      resolve(message);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`github_disaster_child_early_exit:${code}:${signal}`));
    });
  });
  child.send({
    type: "bootstrap",
    credential,
    gitPath: git.path,
    gitSha256: git.sha256,
    crashAfterPush,
    port,
    timestamp: new Date().toISOString(),
  });
  return { child, ...(await ready) };
}

function waitForBootstrap() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("github_disaster_bootstrap_timeout")), 10_000);
    process.once("message", (message) => {
      clearTimeout(timer);
      if (
        message?.type !== "bootstrap" ||
        typeof message.credential !== "string" ||
        message.credential.length < 1 ||
        typeof message.gitPath !== "string" ||
        !/^[a-f0-9]{64}$/u.test(message.gitSha256) ||
        !Number.isInteger(message.port)
      ) return reject(new Error("github_disaster_bootstrap_invalid"));
      resolve(message);
    });
  });
}

async function controlCredential(child, operation, credential = "") {
  const nonce = randomUUID();
  const complete = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("credential_control_timeout")), 5_000);
    const listener = (message) => {
      if (message?.type !== "credential-control-complete" || message.nonce !== nonce) return;
      clearTimeout(timer);
      child.off("message", listener);
      resolve();
    };
    child.on("message", listener);
  });
  child.send({ type: "credential-control", operation, credential, nonce });
  await complete;
}

async function forgeParams(input) {
  const { forgePayloadHash } = await import("../.ari-build/agent-host/forge/forge-write-contract.js");
  return {
    protocolVersion: 1,
    actionId: input.actionId,
    projectId: input.projectId,
    runId: input.runId,
    connectionId: input.connectionId,
    connectionRevision: 1,
    action: input.action,
    approval: {
      approvalId: `${input.actionId}-approval`,
      actionKind: input.action.kind,
      payloadHash: forgePayloadHash(input.action),
      riskLevel: "R2",
      approvedBy: "local-user",
      approvedAt: input.timestamp,
      expiresAt: new Date(Date.parse(input.timestamp) + 30 * 60_000).toISOString(),
    },
    idempotencyKey: `${input.runId}:${input.actionId}`,
    timestamp: input.timestamp,
  };
}

async function stage(baseUrl, params) {
  const response = await timedFetch(`${baseUrl}/internal/forge/git-push-stage`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/vnd.ari.forge-git-push-stage+json",
    },
    body: JSON.stringify({
      protocolVersion: 1,
      actionId: params.actionId,
      projectId: params.projectId,
      runId: params.runId,
      connectionId: params.connectionId,
      connectionRevision: params.connectionRevision,
      forgeKind: "github",
      action: params.action,
      repositoryPath,
    }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(JSON.stringify(payload).includes(repositoryPath), false);
}

async function rpc(baseUrl, method, params) {
  const response = await timedFetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      protocolVersion: expectedProtocolVersion,
      requestId: randomUUID(),
      method,
      params,
      ...(method === "forge.action.execute" ? { idempotencyKey: params.idempotencyKey } : {}),
    }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(`forge_disaster_rpc_failed:${response.status}:${payload.error?.code}`);
  }
  return payload.result;
}

async function timedFetch(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function githubCredential() {
  const result = await execFileAsync("gh.exe", ["auth", "token", "--hostname", "github.com"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  const credential = result.stdout.trim();
  if (!credential) throw new Error("github_canary_credential_unavailable");
  return credential;
}

async function attestedGit() {
  const result = await execFileAsync("where.exe", ["git.exe"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  const executable = path.resolve(result.stdout.split(/\r?\n/u).find(Boolean));
  const bytes = await readFile(executable);
  try {
    return { path: executable, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    bytes.fill(0);
  }
}

async function cloneRepository(git, input, destination) {
  await execFileAsync(git, ["clone", "--no-checkout", `https://github.com/${input.repository}.git`, destination], {
    cwd: canaryRoot,
    encoding: "buffer",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: safeGitEnvironment(),
  });
}

async function assertCommit(git, repository, sha) {
  await execFileAsync(git, ["cat-file", "-e", `${sha}^{commit}`], {
    cwd: repository,
    encoding: "buffer",
    windowsHide: true,
    timeout: 10_000,
    env: safeGitEnvironment(),
  });
}

function safeGitEnvironment() {
  return {
    NODE_ENV: "production",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    ...Object.fromEntries(["SystemRoot", "WINDIR", "ComSpec", "TEMP", "TMP"].flatMap(
      (name) => process.env[name] ? [[name, process.env[name]]] : [],
    )),
  };
}

async function assertRemoteBranch(input, expected) {
  const reference = `refs/heads/${input.canaryBranch}`;
  const result = await execFileAsync(
    "git.exe",
    ["ls-remote", "--heads", `https://github.com/${input.repository}.git`, reference],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 64 * 1024,
      env: safeGitEnvironment(),
    },
  );
  const remote = result.stdout.trim();
  if (expected) {
    assert.equal(remote, `${input.sourceSha}\t${reference}`);
  } else {
    assert.equal(remote, "");
  }
}

async function archiveDeadWriterMarker(pid) {
  const names = await readdir(path.dirname(databasePath));
  const prefix = `${path.basename(databasePath)}.online-writer.${pid}.`;
  const marker = names.find((name) => name.startsWith(prefix) && name.endsWith(".lock"));
  assert.ok(marker);
  const archive = path.join(canaryRoot, "stale-writer-archive");
  await mkdir(archive, { recursive: true });
  await rename(path.join(path.dirname(databasePath), marker), path.join(archive, marker));
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.ok(port);
  return port;
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await waitForExit(child);
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || !value || value.startsWith("--") || values.has(name)) {
      throw new Error("github_disaster_canary_arguments_invalid");
    }
    values.set(name, value);
  }
  const exact = ["--repository", "--source-sha", "--base-branch", "--canary-branch", "--plan-hash"];
  if (values.size !== exact.length || exact.some((name) => !values.has(name))) {
    throw new Error("github_disaster_canary_exact_plan_required");
  }
  const input = {
    repository: values.get("--repository"),
    sourceSha: values.get("--source-sha"),
    baseBranch: values.get("--base-branch"),
    canaryBranch: values.get("--canary-branch"),
    planHash: values.get("--plan-hash"),
    timestamp: new Date().toISOString(),
  };
  assert.match(input.repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
  assert.match(input.sourceSha, /^[a-f0-9]{40}$/u);
  assert.equal(input.baseBranch, "main");
  assert.match(input.canaryBranch, /^ari\/canary\/[a-z0-9][a-z0-9._-]{0,80}$/u);
  assert.match(input.planHash, /^[a-f0-9]{64}$/u);
  const plan = {
    schemaVersion: 1,
    forgeKind: "github",
    origin: "https://github.com",
    repositoryExternalId: input.repository,
    sourceSha: input.sourceSha,
    baseBranch: input.baseBranch,
    canaryBranch: input.canaryBranch,
    reviewMode: "draft",
    crashPoint: "after-remote-write-before-local-applied",
    credentialRecoveryPlan: "user-revoke-then-replace",
  };
  assert.equal(createHash("sha256").update(JSON.stringify(plan)).digest("hex"), input.planHash);
  return input;
}
