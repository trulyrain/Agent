import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const canaryRoot = path.join(
  repositoryRoot,
  ".ari-build",
  "forge-push-host-crash",
);
const databasePath = path.join(canaryRoot, "agent-host.db");
const ariStorePath = path.join(canaryRoot, "ari.json");
const repositoryPath = path.join(canaryRoot, "repository");
const remoteStatePath = path.join(canaryRoot, "remote-state.json");
const credentialStatePath = path.join(canaryRoot, "credential-state.json");
const connectionId = "forge:test:push-host-crash";
const projectId = "project-push-host-crash";
const runId = "run-push-host-crash";
const actionId = "action-push-host-crash";
const token = "h".repeat(48);
const timestamp = "2026-07-27T05:00:00.000Z";
const sourceSha = "b".repeat(40);
const expectedProtocolVersion = 9;
const action = {
  kind: "push",
  repositoryExternalId: "example/repository",
  branch: "ari/push-host-crash",
  sourceSha,
  protectedBranch: false,
};

if (process.argv.includes("--child")) {
  await childMain();
} else {
  await parentMain();
}

async function childMain() {
  const { AgentHostDatabase } = await import(
    "../.ari-build/agent-host/database.js"
  );
  const { ForgeHostRuntime } = await import(
    "../.ari-build/agent-host/forge/forge-host-runtime.js"
  );
  const { GitPushStageRegistry } = await import(
    "../.ari-build/agent-host/forge/git-push-stage.js"
  );
  const { AgentHostServer } = await import(
    "../.ari-build/agent-host/server.js"
  );
  const database = new AgentHostDatabase(databasePath);
  const orchestration = database.orchestrationJournalV8();
  if (!orchestration.snapshot(runId)) {
    orchestration.createRun({
      runId,
      projectId,
      threadId: "thread-push-host-crash",
      requestHash: "a".repeat(64),
      policySnapshotHash: "c".repeat(64),
      timestamp,
    });
  }
  const staging = new GitPushStageRegistry();
  const executor = {
    run: async () => ({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }),
    push: async (input) => {
      const state = JSON.parse(
        await readFile(remoteStatePath, "utf8"),
      );
      const current = state.branches[input.branch];
      if (current && current !== input.sourceSha) {
        throw new Error("synthetic remote lease conflict");
      }
      if (!current) {
        state.branches[input.branch] = input.sourceSha;
        state.createCalls += 1;
      }
      await writeFile(
        remoteStatePath,
        `${JSON.stringify(state)}\n`,
        "utf8",
      );
    },
  };
  const fetchImpl = async (input, init) => {
    const url = new URL(String(input));
    if (
      init?.method === "GET" &&
      url.pathname.includes("/git/ref/heads/")
    ) {
      const state = JSON.parse(
        await readFile(remoteStatePath, "utf8"),
      );
      const sha = state.branches[action.branch];
      return new Response(
        JSON.stringify(
          sha
            ? { object: { sha } }
            : { message: "not found" },
        ),
        {
          status: sha ? 200 : 404,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return new Response(JSON.stringify({ message: "unexpected" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  };
  const crashAfterPush = process.env.ARI_TEST_CRASH_AFTER_PUSH === "1";
  const forgeRuntime = new ForgeHostRuntime(database, {
    ariStorePath,
    secretStore: {
      get: async () => {
        const state = JSON.parse(await readFile(credentialStatePath, "utf8"));
        return state.available ? "test-only-crash-canary-token" : undefined;
      },
    },
    fetchImpl,
    gitPush: {
      staging,
      executor,
      ...(crashAfterPush
        ? {
            afterPush: () => {
              process.exit(86);
            },
          }
        : {}),
    },
  });
  const server = new AgentHostServer({
    database,
    token,
    hostId: randomUUID(),
    port: Number(process.env.ARI_TEST_HOST_PORT),
    forgeRuntime,
  });
  await server.start();
  process.on("message", (message) => {
    if (message !== "shutdown") return;
    void server.close().then(() => {
      database.close();
      process.exit(0);
    });
  });
  process.send?.({ type: "ready", url: server.url });
}

async function parentMain() {
  await rm(canaryRoot, { recursive: true, force: true });
  await mkdir(repositoryPath, { recursive: true });
  await writeFile(
    ariStorePath,
    `${JSON.stringify({
      version: 4,
      forgeConnections: [
        {
          schemaVersion: 1,
          id: connectionId,
          revision: 1,
          displayName: "Synthetic GitHub",
          enabled: true,
          managedBy: "system",
          kind: "github",
          baseUrl: "https://github.com",
          secretRef: {
            kind: "windows-dpapi",
            reference: "test-only-forge-secret-ref",
          },
          secretConfigured: true,
          health: "ready",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    })}\n`,
    "utf8",
  );
  await writeFile(
    remoteStatePath,
    `${JSON.stringify({ branches: {}, createCalls: 0 })}\n`,
    "utf8",
  );
  await writeFile(
    credentialStatePath,
    `${JSON.stringify({ available: true })}\n`,
    "utf8",
  );
  const { forgePayloadHash } = await import(
    "../.ari-build/agent-host/forge/forge-write-contract.js"
  );
  const params = {
    protocolVersion: 1,
    actionId,
    projectId,
    runId,
    connectionId,
    connectionRevision: 1,
    action,
    approval: {
      approvalId: "approval-push-host-crash",
      actionKind: "push",
      payloadHash: forgePayloadHash(action),
      riskLevel: "R2",
      approvedBy: "local-user",
      approvedAt: "2026-07-27T04:59:00.000Z",
      expiresAt: "2026-07-27T05:10:00.000Z",
    },
    idempotencyKey: "run-push-host-crash:forge:push",
    timestamp,
  };

  let first;
  let second;
  try {
    first = await startChild(true);
    await stage(first.url, params);
    let disconnected = false;
    try {
      await rpc(first.url, "forge.action.execute", params);
    } catch {
      disconnected = true;
    }
    assert.equal(disconnected, true);
    const firstExit = await waitForExit(first.child);
    assert.equal(firstExit.code, 86);
    let remote = JSON.parse(await readFile(remoteStatePath, "utf8"));
    assert.equal(remote.branches[action.branch], sourceSha);
    assert.equal(remote.createCalls, 1);
    await archiveDeadWriterMarker(first.child.pid);

    second = await startChild(false);
    const recovered = await rpc(
      second.url,
      "forge.action.execute",
      params,
    );
    assert.equal(recovered.action.state, "applied");
    assert.equal(recovered.action.externalObjectId, action.branch);
    const replay = await rpc(
      second.url,
      "forge.action.execute",
      params,
    );
    assert.deepEqual(replay.action, recovered.action);
    remote = JSON.parse(await readFile(remoteStatePath, "utf8"));
    assert.equal(remote.createCalls, 1);

    await writeFile(
      credentialStatePath,
      `${JSON.stringify({ available: false })}\n`,
      "utf8",
    );
    const revokedAction = {
      ...action,
      branch: "ari/push-after-credential-revocation",
    };
    const revokedParams = {
      ...params,
      actionId: "action-push-after-credential-revocation",
      action: revokedAction,
      approval: {
        ...params.approval,
        approvalId: "approval-push-after-credential-revocation",
        payloadHash: forgePayloadHash(revokedAction),
      },
      idempotencyKey: "run-push-host-crash:forge:push:revoked",
    };
    await stage(second.url, revokedParams);
    let credentialRevocationBlocked = false;
    try {
      await rpc(second.url, "forge.action.execute", revokedParams);
    } catch {
      credentialRevocationBlocked = true;
    }
    assert.equal(credentialRevocationBlocked, true);
    remote = JSON.parse(await readFile(remoteStatePath, "utf8"));
    assert.equal(remote.createCalls, 1);
    assert.equal(remote.branches[revokedAction.branch], undefined);
    second.child.send("shutdown");
    const secondExit = await waitForExit(second.child);
    assert.equal(secondExit.code, 0);

    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: 1,
        hostCrashes: 1,
        remotePushCalls: 1,
        duplicateRemotePushes: 0,
        recoveredState: recovered.action.state,
        replayStable: true,
        credentialRevocationBlocked,
        credentialInRpc: false,
        repositoryPathInRpc: false,
        syntheticOnly: true,
        realProviderCalls: 0,
        productionReady: false,
      })}\n`,
    );
  } finally {
    await stopChild(first?.child);
    await stopChild(second?.child);
    await rm(canaryRoot, { recursive: true, force: true });
  }
}

async function startChild(crashAfterPush) {
  const port = await availablePort();
  const child = fork(fileURLToPath(import.meta.url), ["--child"], {
    silent: true,
    env: {
      ...process.env,
      ARI_TEST_HOST_PORT: String(port),
      ARI_TEST_CRASH_AFTER_PUSH: crashAfterPush ? "1" : "0",
    },
  });
  const diagnostic = [];
  child.stdout?.on("data", (chunk) => {
    diagnostic.push(String(chunk).slice(0, 1_000));
    process.stderr.write(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    diagnostic.push(String(chunk).slice(0, 1_000));
    process.stderr.write(chunk);
  });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `forge_push_child_timeout:${diagnostic.join(" ").slice(0, 2_000)}`,
          ),
        ),
      30_000,
    );
    child.once("message", (message) => {
      if (message?.type !== "ready") return;
      clearTimeout(timer);
      resolve(message);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(`forge_push_child_early_exit:${code}:${signal}`),
      );
    });
  });
  return { child, url: ready.url };
}

async function stage(baseUrl, params) {
  const response = await timedFetch(
    `${baseUrl}/internal/forge/git-push-stage`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type":
          "application/vnd.ari.forge-git-push-stage+json",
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
    },
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(
    JSON.stringify(payload).includes(repositoryPath),
    false,
  );
}

async function rpc(baseUrl, method, params) {
  const response = await timedFetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      protocolVersion: expectedProtocolVersion,
      requestId: randomUUID(),
      method,
      params,
      ...(method === "forge.action.execute"
        ? { idempotencyKey: params.idempotencyKey }
        : {}),
    }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(
      `forge_push_rpc_failed:${response.status}:${payload.error?.code}`,
    );
  }
  return payload.result;
}

async function timedFetch(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function archiveDeadWriterMarker(pid) {
  const directory = path.dirname(databasePath);
  const names = await import("node:fs/promises").then(
    ({ readdir }) => readdir(directory),
  );
  const prefix = `${path.basename(databasePath)}.online-writer.${pid}.`;
  const marker = names.find(
    (name) => name.startsWith(prefix) && name.endsWith(".lock"),
  );
  assert.ok(marker);
  const archive = path.join(canaryRoot, "stale-writer-archive");
  await mkdir(archive, { recursive: true });
  await rename(
    path.join(directory, marker),
    path.join(archive, marker),
  );
}

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port =
    typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  assert.ok(port);
  return port;
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) =>
      resolve({ code, signal }),
    );
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill("SIGKILL");
  await waitForExit(child);
}
