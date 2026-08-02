import type { ManagedBrowserAdapter, ManagedBrowserCookieCredential, ManagedBrowserCredentialResolver } from "./managed-browser-adapter";
import type { ManagedBrowserArtifactStore } from "./managed-browser-artifact-store";
import type { ManagedBrowserJournal } from "./managed-browser-journal";
import type { ManagedBrowserCaptureParams, ManagedBrowserCloseParams, ManagedBrowserCreateParams, ManagedBrowserNavigateParams } from "./managed-browser-protocol";

export class ManagedBrowserEngine {
  constructor(private readonly options: { journal: ManagedBrowserJournal; adapter?: ManagedBrowserAdapter; artifacts?: ManagedBrowserArtifactStore; credentialResolver?: ManagedBrowserCredentialResolver; timeoutMs?: number }) {}
  async create(input: ManagedBrowserCreateParams) {
    if (!this.options.adapter) throw new Error("Managed Browser adapter is unavailable.");
    const controller = this.controller();
    let credentials: readonly ManagedBrowserCookieCredential[] = [];
    try {
      credentials = this.options.credentialResolver
        ? await this.options.credentialResolver.resolve({ provenance: input.provenance, allowedOrigins: input.allowedOrigins })
        : [];
      await this.options.adapter.open({ sessionId: input.sessionId, allowedOrigins: input.allowedOrigins, credentials, signal: controller.signal });
      return this.options.journal.create(input);
    } catch (error) {
      await this.options.adapter.close({ sessionId: input.sessionId }).catch(() => undefined);
      throw error;
    } finally {
      controller.clear();
      for (const credential of credentials) Buffer.from(credential.value.buffer, credential.value.byteOffset, credential.value.byteLength).fill(0);
    }
  }
  async navigate(input: ManagedBrowserNavigateParams) { const session = this.options.journal.get(input.sessionId); if (!session || session.version !== input.expectedVersion || session.state !== "active") throw new Error("Managed Browser session changed."); const url = new URL(input.url); if (url.protocol !== "https:" || url.username || url.password || url.hash || !session.allowedOrigins.includes(url.origin)) throw new Error("Managed Browser navigation origin is blocked."); if (!this.options.adapter) throw new Error("Managed Browser adapter is unavailable."); const controller = this.controller(); try { const result = await this.options.adapter.navigate({ sessionId: input.sessionId, tabId: input.tabId, url: input.url, signal: controller.signal }); return this.options.journal.navigated({ ...input, origin: url.origin, path: `${url.pathname}${url.search}`, title: result.title }); } catch (error) { await this.failActive(input.sessionId, input.expectedVersion, input.idempotencyKey, input.timestamp, "navigation_failed"); throw error; } finally { controller.clear(); } }
  async capture(input: ManagedBrowserCaptureParams) { if (!this.options.adapter || !this.options.artifacts) throw new Error("Managed Browser capture is unavailable."); const controller = this.controller(); try { const capture = await this.options.adapter.capture({ sessionId: input.sessionId, tabId: input.tabId, kind: input.kind, signal: controller.signal }); const stored = await this.options.artifacts.put(capture.bytes); return this.options.journal.captured({ ...input, ...stored, mediaType: capture.mediaType }); } catch (error) { await this.failActive(input.sessionId, input.expectedVersion, input.idempotencyKey, input.timestamp, "capture_failed"); throw error; } finally { controller.clear(); } }
  async close(input: ManagedBrowserCloseParams) { await this.options.adapter?.close({ sessionId: input.sessionId }); return this.options.journal.close(input); }
  recover(timestamp: string) { return this.options.journal.recover(timestamp); }
  async shutdown() { await this.options.adapter?.shutdown?.(); }
  private async failActive(sessionId: string, expectedVersion: number, idempotencyKey: string, timestamp: string, failureCode: "navigation_failed" | "capture_failed") { const current = this.options.journal.get(sessionId); if (current?.state === "active" && current.version === expectedVersion) this.options.journal.fail({ idempotencyKey: `${idempotencyKey}:fail`, sessionId, expectedVersion, timestamp, failureCode }); await Promise.resolve(this.options.adapter?.close({ sessionId })).catch(() => undefined); }
  private controller() { const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), Math.min(30_000, this.options.timeoutMs ?? 30_000)); return Object.assign(controller, { clear: () => clearTimeout(timer) }); }
}
