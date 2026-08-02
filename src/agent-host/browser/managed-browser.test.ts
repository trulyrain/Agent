import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "../database";
import type { ManagedBrowserAdapter } from "./managed-browser-adapter";
import { ManagedBrowserArtifactStore } from "./managed-browser-artifact-store";
import { ManagedBrowserEngine } from "./managed-browser-engine";
import { ManagedBrowserJournal } from "./managed-browser-journal";

const databases: AgentHostDatabase[] = [];
const roots: string[] = [];
const NOW = "2026-08-02T03:00:00.000Z";

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("AC-09D managed Browser boundary", () => {
  it("stores only origin and hashes while persisting a content-addressed capture", async () => {
    const fixture = setup();
    const adapter: ManagedBrowserAdapter = {
      open: vi.fn(),
      navigate: vi.fn(async () => ({ title: "Private title" })),
      capture: vi.fn(async () => ({ mediaType: "image/png" as const, bytes: Buffer.from("fixture-png") })),
      close: vi.fn(),
    };
    const engine = new ManagedBrowserEngine({ journal: fixture.journal, adapter, artifacts: new ManagedBrowserArtifactStore(fixture.artifacts) });
    const created = await engine.create(createInput());
    const navigated = await engine.navigate({ idempotencyKey: "browser:navigate:0001", sessionId: created.session.sessionId, expectedVersion: 1, tabId: "tab:main", url: "https://docs.example/private/path?query=internal", timestamp: NOW });
    const captured = await engine.capture({ idempotencyKey: "browser:capture:0001", sessionId: created.session.sessionId, expectedVersion: navigated.session.version, tabId: "tab:main", kind: "screenshot", timestamp: NOW });
    expect(captured.session).toMatchObject({ state: "active", artifacts: [{ mediaType: "image/png", byteCount: 11 }] });
    const durable = JSON.stringify(fixture.database.aggregateState("managed-browser-session", created.session.sessionId));
    expect(durable).toContain("https://docs.example");
    expect(durable).not.toContain("private/path");
    expect(durable).not.toContain("query=internal");
    expect(durable).not.toContain("Private title");
  });

  it("blocks origin drift before adapter navigation and interrupts active sessions on restart", async () => {
    const fixture = setup();
    const adapter: ManagedBrowserAdapter = { open: vi.fn(), navigate: vi.fn(), capture: vi.fn(), close: vi.fn() };
    const engine = new ManagedBrowserEngine({ journal: fixture.journal, adapter });
    await engine.create(createInput());
    await expect(engine.navigate({ idempotencyKey: "browser:navigate:blocked", sessionId: "browser:fixture", expectedVersion: 1, tabId: "tab:main", url: "https://attacker.example/", timestamp: NOW })).rejects.toThrow(/origin/iu);
    expect(adapter.navigate).not.toHaveBeenCalled();
    expect(engine.recover("2026-08-02T03:01:00.000Z")).toMatchObject([{ state: "interrupted", failureCode: "host_restarted" }]);
  });

  it("fails and closes a durable session when Browser navigation crashes", async () => {
    const fixture = setup();
    const adapter: ManagedBrowserAdapter = {
      open: vi.fn(),
      navigate: vi.fn(async () => { throw new Error("browser disconnected"); }),
      capture: vi.fn(),
      close: vi.fn(),
    };
    const engine = new ManagedBrowserEngine({ journal: fixture.journal, adapter });
    await engine.create(createInput());
    await expect(engine.navigate({ idempotencyKey: "browser:navigate:crash", sessionId: "browser:fixture", expectedVersion: 1, tabId: "tab:main", url: "https://docs.example/page", timestamp: NOW })).rejects.toThrow(/disconnected/iu);
    expect(fixture.journal.get("browser:fixture")).toMatchObject({ state: "failed", failureCode: "navigation_failed" });
    expect(adapter.close).toHaveBeenCalledWith({ sessionId: "browser:fixture" });
  });

  it("resolves credentials only in Host memory and zeroes the resolver-owned bytes", async () => {
    const fixture = setup();
    const secret = Buffer.from("browser-resolver-canary", "utf8");
    const adapter: ManagedBrowserAdapter = {
      open: vi.fn(), navigate: vi.fn(), capture: vi.fn(), close: vi.fn(),
    };
    const engine = new ManagedBrowserEngine({
      journal: fixture.journal,
      adapter,
      credentialResolver: {
        resolve: vi.fn(async () => [{ kind: "cookie" as const, origin: "https://docs.example", name: "ari_session", value: secret }]),
      },
    });
    await engine.create(createInput());
    expect(adapter.open).toHaveBeenCalledWith(expect.objectContaining({
      credentials: [expect.objectContaining({ name: "ari_session" })],
    }));
    expect(secret.every((value) => value === 0)).toBe(true);
    const durable = JSON.stringify(fixture.database.aggregateState("managed-browser-session", "browser:fixture"));
    expect(durable).not.toContain("browser-resolver-canary");
    expect(durable).not.toContain("ari_session");
  });
});

function setup() {
  const root = path.join(os.tmpdir(), `ari-browser-${randomUUID()}`);
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.db"));
  databases.push(database);
  return { database, journal: new ManagedBrowserJournal(database), artifacts: path.join(root, "artifacts") };
}

function createInput() {
  return {
    idempotencyKey: "browser:create:0001",
    sessionId: "browser:fixture",
    provenance: { projectId: "project:fixture", threadId: "thread:fixture", runId: "run:fixture", taskId: "task:fixture", attemptId: "attempt:fixture", packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
    allowedOrigins: ["https://docs.example"],
    timestamp: NOW,
  };
}
