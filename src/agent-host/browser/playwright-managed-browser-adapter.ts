import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";

import { redactText } from "../../server/security";
import type { ManagedBrowserAdapter } from "./managed-browser-adapter";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const SAFE_DOM_EXPRESSION = `(() => {
  const clean = (value, maximum) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, maximum);
  const text = clean(document.body && document.body.innerText, 1000000);
  const headings = Array.from(document.querySelectorAll("h1,h2,h3")).slice(0, 200).map((node) => clean(node.textContent, 500));
  const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 500).map((node) => ({ text: clean(node.textContent, 300), href: String(node.href || "") }));
  return JSON.stringify({ title: clean(document.title, 500), text, headings, links });
})()`;

type Session = {
  context: BrowserContext;
  allowedOrigins: ReadonlySet<string>;
  pages: Map<string, Page>;
};

export class PlaywrightManagedBrowserAdapter implements ManagedBrowserAdapter {
  readonly #sessions = new Map<string, Session>();
  #browser: Browser | undefined;
  #launchAttempt: Promise<Browser> | undefined;

  constructor(private readonly options: {
    launch?: () => Promise<Browser>;
    sensitiveValues?: () => readonly (string | undefined)[];
  } = {}) {}

  async open(input: { sessionId: string; allowedOrigins: readonly string[]; signal: AbortSignal }): Promise<void> {
    if (this.#sessions.has(input.sessionId)) throw new Error("Managed Browser session already exists.");
    const allowedOrigins = new Set(input.allowedOrigins.map(exactHttpsOrigin));
    if (allowedOrigins.size !== input.allowedOrigins.length) throw new Error("Managed Browser origins must be unique.");
    assertActive(input.signal);
    const browser = await this.browser();
    const context = await abortable(input.signal, () => browser.newContext({
      acceptDownloads: false,
      serviceWorkers: "block",
      ignoreHTTPSErrors: false,
      javaScriptEnabled: true,
      permissions: [],
    }));
    try {
      await context.route("**/*", (route) => this.route(route, allowedOrigins));
      this.#sessions.set(input.sessionId, { context, allowedOrigins, pages: new Map() });
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  async navigate(input: { sessionId: string; tabId: string; url: string; signal: AbortSignal }): Promise<{ title: string }> {
    const session = this.session(input.sessionId);
    const target = new URL(input.url);
    if (target.protocol !== "https:" || target.username || target.password || target.hash || !session.allowedOrigins.has(target.origin)) {
      throw new Error("Managed Browser navigation origin is blocked.");
    }
    const page = await this.page(session, input.tabId, input.signal);
    await abortable(input.signal, () => page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 25_000 }), () => page.close());
    const final = new URL(page.url());
    if (final.protocol !== "https:" || !session.allowedOrigins.has(final.origin)) {
      await page.close().catch(() => undefined);
      session.pages.delete(input.tabId);
      throw new Error("Managed Browser navigation redirected outside the allowed origins.");
    }
    return { title: redactText((await page.title()).slice(0, 500), this.options.sensitiveValues?.()) };
  }

  async capture(input: { sessionId: string; tabId: string; kind: "screenshot" | "safe-dom"; signal: AbortSignal }) {
    const session = this.session(input.sessionId);
    const page = session.pages.get(input.tabId);
    if (!page || page.isClosed()) throw new Error("Managed Browser tab is unavailable.");
    assertActive(input.signal);
    if (input.kind === "screenshot") {
      const bytes = Buffer.from(await abortable(input.signal, () => page.screenshot({ type: "png", fullPage: false, animations: "disabled" })));
      if (bytes.byteLength > MAX_CAPTURE_BYTES) { bytes.fill(0); throw new Error("Managed Browser screenshot is oversized."); }
      return { mediaType: "image/png" as const, bytes };
    }
    const projection = await abortable(input.signal, () => page.evaluate<string>(SAFE_DOM_EXPRESSION));
    const safe = redactText(projection, this.options.sensitiveValues?.());
    const bytes = Buffer.from(safe, "utf8");
    if (bytes.byteLength > MAX_CAPTURE_BYTES) { bytes.fill(0); throw new Error("Managed Browser DOM projection is oversized."); }
    return { mediaType: "text/plain" as const, bytes };
  }

  async close(input: { sessionId: string }): Promise<void> {
    const session = this.#sessions.get(input.sessionId);
    if (!session) return;
    this.#sessions.delete(input.sessionId);
    session.pages.clear();
    await session.context.close();
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.context.close()));
    const browser = this.#browser;
    this.#browser = undefined;
    this.#launchAttempt = undefined;
    await browser?.close();
  }

  private async browser(): Promise<Browser> {
    if (this.#browser?.isConnected()) return this.#browser;
    const attempt = this.#launchAttempt ?? (this.options.launch?.() ?? chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }));
    this.#launchAttempt = attempt;
    try {
      const browser = await attempt;
      browser.on("disconnected", () => {
        if (this.#browser === browser) this.#browser = undefined;
        const sessions = [...this.#sessions.values()];
        this.#sessions.clear();
        for (const session of sessions) void session.context.close().catch(() => undefined);
      });
      this.#browser = browser;
      return browser;
    } finally {
      if (this.#launchAttempt === attempt) this.#launchAttempt = undefined;
    }
  }

  private session(sessionId: string): Session {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error("Managed Browser session is unavailable.");
    return session;
  }

  private async page(session: Session, tabId: string, signal: AbortSignal): Promise<Page> {
    const existing = session.pages.get(tabId);
    if (existing && !existing.isClosed()) return existing;
    const page = await abortable(signal, () => session.context.newPage());
    page.on("dialog", (dialog) => void dialog.dismiss());
    page.on("download", (download) => void download.cancel());
    page.on("popup", (popup) => void popup.close());
    session.pages.set(tabId, page);
    return page;
  }

  private async route(route: Route, allowedOrigins: ReadonlySet<string>): Promise<void> {
    try {
      const url = new URL(route.request().url());
      if (url.protocol === "https:" && allowedOrigins.has(url.origin)) await route.continue();
      else await route.abort("blockedbyclient");
    } catch {
      await route.abort("blockedbyclient");
    }
  }
}

function exactHttpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Managed Browser origin is invalid.");
  }
  return value;
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Managed Browser operation was aborted.", "AbortError");
}

async function abortable<T>(signal: AbortSignal, action: () => Promise<T>, onAbort?: () => Promise<unknown>): Promise<T> {
  assertActive(signal);
  let listener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => { void onAbort?.().catch(() => undefined); reject(new DOMException("Managed Browser operation was aborted.", "AbortError")); };
    signal.addEventListener("abort", listener, { once: true });
  });
  try { return await Promise.race([action(), aborted]); }
  finally { if (listener) signal.removeEventListener("abort", listener); }
}
