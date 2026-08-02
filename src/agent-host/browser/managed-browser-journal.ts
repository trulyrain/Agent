import { createHash } from "node:crypto";

import type { AgentHostDatabase } from "../database";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import { managedBrowserSessionSchema, type ManagedBrowserCreateParams, type ManagedBrowserSession } from "./managed-browser-protocol";

const TYPE = "managed-browser-session";

export class ManagedBrowserJournal {
  constructor(private readonly database: AgentHostDatabase) {}
  get(id: string): ManagedBrowserSession | undefined {
    const aggregate = this.database.aggregateState(TYPE, id);
    if (!aggregate) return undefined;
    const parsed = managedBrowserSessionSchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.version !== aggregate.version || parsed.data.state !== aggregate.state) throw new AgentHostIntegrityError("The managed Browser session aggregate is invalid.");
    return parsed.data;
  }
  list(runId?: string) { return this.database.listAggregateStates(TYPE).map((item) => managedBrowserSessionSchema.parse(item.payload)).filter((item) => !runId || item.provenance.runId === runId); }
  create(input: ManagedBrowserCreateParams) {
    const existing = this.get(input.sessionId);
    if (existing) return { session: existing, replayed: true };
    const session = managedBrowserSessionSchema.parse({ schemaVersion: 1, sessionId: input.sessionId, version: 1, provenance: input.provenance, allowedOrigins: [...new Set(input.allowedOrigins)], state: "active", tabs: [], artifacts: [], createdAt: input.timestamp, updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.sessionId, 0, session, "created", {});
  }
  navigated(input: { idempotencyKey: string; sessionId: string; expectedVersion: number; tabId: string; origin: string; path: string; title: string; timestamp: string }) {
    const current = this.requireActive(input.sessionId, input.expectedVersion);
    if (!current.allowedOrigins.includes(input.origin)) throw new AgentHostConflictError("The managed Browser origin is not allowed.");
    const tab = { tabId: input.tabId, origin: input.origin, pathHashSha256: hash(input.path), titleHashSha256: hash(input.title), updatedAt: input.timestamp };
    const next = managedBrowserSessionSchema.parse({ ...current, version: current.version + 1, tabs: [...current.tabs.filter((item) => item.tabId !== input.tabId), tab], updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.sessionId, current.version, next, "navigated", { tabId: input.tabId, origin: input.origin });
  }
  captured(input: { idempotencyKey: string; sessionId: string; expectedVersion: number; tabId: string; kind: "screenshot" | "safe-dom"; blobRef: string; sha256: string; byteCount: number; mediaType: "image/png" | "text/plain"; timestamp: string }) {
    const current = this.requireActive(input.sessionId, input.expectedVersion);
    if (!current.tabs.some((item) => item.tabId === input.tabId)) throw new AgentHostConflictError("The managed Browser tab is unavailable.");
    const artifact = { artifactId: `browser-artifact:${input.sha256.slice(0, 24)}`, tabId: input.tabId, kind: input.kind, blobRef: input.blobRef, sha256: input.sha256, byteCount: input.byteCount, mediaType: input.mediaType, createdAt: input.timestamp };
    const next = managedBrowserSessionSchema.parse({ ...current, version: current.version + 1, artifacts: [...current.artifacts, artifact], updatedAt: input.timestamp });
    return this.commit(input.idempotencyKey, input.sessionId, current.version, next, "captured", { artifactId: artifact.artifactId, sha256: artifact.sha256 });
  }
  close(input: { idempotencyKey: string; sessionId: string; expectedVersion: number; timestamp: string }) { return this.terminal(input, "closed"); }
  fail(input: { idempotencyKey: string; sessionId: string; expectedVersion: number; timestamp: string; state?: "failed" | "interrupted"; failureCode: ManagedBrowserSession["failureCode"] }) { return this.terminal(input, input.state ?? "failed", input.failureCode); }
  recover(timestamp: string) { return this.list().filter((item) => item.state === "active").map((item) => this.fail({ idempotencyKey: `browser-recover:${item.sessionId}:${item.version}`, sessionId: item.sessionId, expectedVersion: item.version, timestamp, state: "interrupted", failureCode: "host_restarted" }).session); }
  private terminal(input: { idempotencyKey: string; sessionId: string; expectedVersion: number; timestamp: string }, state: "closed" | "failed" | "interrupted", failureCode?: ManagedBrowserSession["failureCode"]) { const current = this.requireActive(input.sessionId, input.expectedVersion); const next = managedBrowserSessionSchema.parse({ ...current, version: current.version + 1, state, failureCode, updatedAt: input.timestamp }); return this.commit(input.idempotencyKey, input.sessionId, current.version, next, state, { failureCode: failureCode ?? "none" }); }
  private requireActive(id: string, version: number) { const current = this.get(id); if (!current || current.version !== version || current.state !== "active") throw new AgentHostConflictError("The managed Browser session changed or is not active."); return current; }
  private commit(idempotencyKey: string, id: string, expectedVersion: number, session: ManagedBrowserSession, action: string, eventPayload: Record<string, unknown>) { const snapshot = JSON.parse(JSON.stringify(session)) as ManagedBrowserSession; const result = this.database.transitionState({ aggregateType: TYPE, aggregateId: id, expectedVersion, nextState: session.state, statePayload: snapshot, eventType: `browser.session.${action}`, eventPayload, idempotencyKey, commandPayload: { action, session: snapshot } }); return { session: this.get(id)!, replayed: result.replayed }; }
}

function hash(value: string) { return createHash("sha256").update(value, "utf8").digest("hex"); }
