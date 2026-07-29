import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentHostClient,
  type AgentHostClientError,
} from "@/server/agent-host/client";

import { AgentHostDatabase } from "./database";
import { AgentHostServer } from "./server";
import {
  TERMINAL_STAGE_ENDPOINT,
  type TerminalStageDiscardParams,
} from "./terminal/terminal-stage-envelope";
import type { SafeTerminalLaunchSpec } from "./terminal/terminal-supervisor";
import { TerminalWorkspaceClaimRegistry } from "./terminal/terminal-workspace-claim";

const TOKEN = "terminal-stage-server-token-000000000000000000000";
const resources: Array<{
  server?: AgentHostServer;
  database?: AgentHostDatabase;
  directory?: string;
}> = [];

afterEach(async () => {
  while (resources.length > 0) {
    const resource = resources.pop();
    if (!resource) continue;
    if (resource.server) await resource.server.close();
    resource.database?.close();
    if (resource.directory) {
      await rm(resource.directory, { recursive: true, force: true });
    }
  }
});

describe("AgentHostServer terminal workspace staging", () => {
  it("authenticates an exact one-shot stage replay without returning the private path", async () => {
    const fixture = await runningTerminalStageServer();
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    const first = await client.stageTerminalWorkspace(
      fixture.launch,
      fixture.workspace,
    );
    const replay = await client.stageTerminalWorkspace(
      structuredClone(fixture.launch),
      fixture.workspace,
    );

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(fixture.claims.size).toBe(1);
    expect(JSON.stringify({ first, replay })).not.toContain(
      fixture.workspace,
    );
    expect(JSON.stringify({ first, replay })).not.toContain(
      fixture.root,
    );
  });

  it("discards only an exact launch and rejects revision drift", async () => {
    const fixture = await runningTerminalStageServer();
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });
    await client.stageTerminalWorkspace(
      fixture.launch,
      fixture.workspace,
    );

    await expect(
      client.discardTerminalStage({
        schemaVersion: 1,
        launch: {
          ...fixture.launch,
          workspaceBindingRevision:
            fixture.launch.workspaceBindingRevision + 1,
        },
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_mismatch",
      status: 409,
    } satisfies Partial<AgentHostClientError>);
    expect(fixture.claims.size).toBe(1);

    const exact: TerminalStageDiscardParams = {
      schemaVersion: 1,
      launch: fixture.launch,
    };
    await expect(client.discardTerminalStage(exact)).resolves.toEqual({
      discarded: true,
    });
    await expect(client.discardTerminalStage(exact)).resolves.toEqual({
      discarded: false,
    });
    expect(fixture.claims.size).toBe(0);
  });

  it("rejects unauthenticated staging and a sibling project root", async () => {
    const fixture = await runningTerminalStageServer();
    const sibling = path.join(
      fixture.root,
      "projects",
      "project-terminal-stage-sibling",
    );
    await mkdir(sibling, { recursive: true });
    const siblingReal = await realpath(sibling);
    const client = new AgentHostClient({
      baseUrl: fixture.server.url,
      token: TOKEN,
    });

    await expect(
      client.stageTerminalWorkspace(fixture.launch, siblingReal),
    ).rejects.toMatchObject({
      code: "terminal_workspace_project_mismatch",
      status: 403,
    } satisfies Partial<AgentHostClientError>);
    const unauthenticated = await fetch(
      `${fixture.server.url}${TERMINAL_STAGE_ENDPOINT}`,
      { method: "POST" },
    );
    expect(unauthenticated.status).toBe(401);
    expect(fixture.claims.size).toBe(0);
  });
});

async function runningTerminalStageServer() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-stage-http-"),
  );
  const managedRoot = path.join(directory, "managed-workspaces");
  const projectId = "project-terminal-stage";
  const workspacePath = path.join(
    managedRoot,
    "projects",
    projectId,
  );
  await mkdir(workspacePath, { recursive: true });
  const root = await realpath(managedRoot);
  const workspace = await realpath(workspacePath);
  const claims = new TerminalWorkspaceClaimRegistry({
    canonicalWorkspaceRoot: root,
    realpath,
    ttlMs: 60_000,
  });
  const database = new AgentHostDatabase(
    path.join(directory, "host.db"),
  );
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-terminal-stage-http",
    port: 0,
    leaseTtlMs: 60_000,
    terminalWorkspaceClaims: claims,
  });
  resources.push({ server, database, directory });
  await server.start();
  const launch: SafeTerminalLaunchSpec = {
    terminalSessionId: "terminal-stage-http-one",
    generation: 1,
    projectId,
    workspaceBindingId: "workspace-terminal-stage",
    workspaceBindingRevision: 3,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  };
  return { server, database, claims, root, workspace, launch };
}
