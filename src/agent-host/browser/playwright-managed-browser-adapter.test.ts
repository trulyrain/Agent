import { describe, expect, it, vi } from "vitest";

import { PlaywrightManagedBrowserAdapter } from "./playwright-managed-browser-adapter";

describe("AC-09 production Playwright Browser adapter", () => {
  it("blocks unregistered origins before navigation and closes all owned resources", async () => {
    const fixture = browserFixture();
    const adapter = new PlaywrightManagedBrowserAdapter({ launch: async () => fixture.browser as never });
    await adapter.open({ sessionId: "browser:one", allowedOrigins: ["https://docs.example"], signal: new AbortController().signal });
    await expect(adapter.navigate({ sessionId: "browser:one", tabId: "tab:one", url: "https://attacker.example/", signal: new AbortController().signal })).rejects.toThrow(/origin/iu);
    expect(fixture.context.newPage).not.toHaveBeenCalled();
    await adapter.shutdown();
    expect(fixture.context.close).toHaveBeenCalledTimes(1);
    expect(fixture.browser.close).toHaveBeenCalledTimes(1);
  });

  it("redacts safe DOM output and blocks cross-origin subresources", async () => {
    const fixture = browserFixture();
    const adapter = new PlaywrightManagedBrowserAdapter({ launch: async () => fixture.browser as never, sensitiveValues: () => ["canary-secret"] });
    await adapter.open({ sessionId: "browser:two", allowedOrigins: ["https://docs.example"], signal: new AbortController().signal });
    await adapter.navigate({ sessionId: "browser:two", tabId: "tab:two", url: "https://docs.example/page", signal: new AbortController().signal });
    const capture = await adapter.capture({ sessionId: "browser:two", tabId: "tab:two", kind: "safe-dom", signal: new AbortController().signal });
    expect(Buffer.from(capture.bytes).toString("utf8")).toContain("[redacted]");
    expect(Buffer.from(capture.bytes).toString("utf8")).not.toContain("canary-secret");

    const route = { request: () => ({ url: () => "https://cdn.example/asset.js" }), continue: vi.fn(), abort: vi.fn() };
    await fixture.routeHandler!(route);
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(route.continue).not.toHaveBeenCalled();
    await adapter.shutdown();
  });

  it("drops owned sessions when the Browser process disconnects", async () => {
    const fixture = browserFixture();
    const adapter = new PlaywrightManagedBrowserAdapter({ launch: async () => fixture.browser as never });
    await adapter.open({ sessionId: "browser:crash", allowedOrigins: ["https://docs.example"], signal: new AbortController().signal });
    fixture.disconnect();
    await expect(adapter.navigate({ sessionId: "browser:crash", tabId: "tab:crash", url: "https://docs.example/", signal: new AbortController().signal })).rejects.toThrow(/unavailable/iu);
    expect(fixture.context.close).toHaveBeenCalledTimes(1);
  });

  it("injects an HttpOnly exact-origin cookie and redacts its value from projections", async () => {
    const fixture = browserFixture();
    fixture.page.evaluate.mockResolvedValueOnce('{"text":"browser-cookie-canary"}');
    const adapter = new PlaywrightManagedBrowserAdapter({ launch: async () => fixture.browser as never });
    const credential = Buffer.from("browser-cookie-canary", "utf8");
    await adapter.open({
      sessionId: "browser:credential",
      allowedOrigins: ["https://docs.example"],
      credentials: [{ kind: "cookie", origin: "https://docs.example", name: "ari_session", value: credential }],
      signal: new AbortController().signal,
    });
    credential.fill(0);
    expect(fixture.context.addCookies).toHaveBeenCalledWith([expect.objectContaining({
      name: "ari_session",
      value: "browser-cookie-canary",
      url: "https://docs.example/",
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    })]);
    await adapter.navigate({ sessionId: "browser:credential", tabId: "tab:credential", url: "https://docs.example/", signal: new AbortController().signal });
    const capture = await adapter.capture({ sessionId: "browser:credential", tabId: "tab:credential", kind: "safe-dom", signal: new AbortController().signal });
    expect(Buffer.from(capture.bytes).toString("utf8")).not.toContain("browser-cookie-canary");
    expect(Buffer.from(capture.bytes).toString("utf8")).toContain("[redacted]");
    await adapter.close({ sessionId: "browser:credential" });
  });
});

function browserFixture() {
  let routeHandler: ((route: never) => Promise<void>) | undefined;
  let disconnected: (() => void) | undefined;
  const page = {
    goto: vi.fn(async () => undefined),
    url: vi.fn(() => "https://docs.example/page"),
    title: vi.fn(async () => "Docs"),
    screenshot: vi.fn(async () => Buffer.from("png")),
    evaluate: vi.fn(async () => '{"text":"canary-secret"}'),
    isClosed: vi.fn(() => false),
    close: vi.fn(async () => undefined),
    on: vi.fn(),
  };
  const context = {
    route: vi.fn(async (_pattern, handler) => { routeHandler = handler; }),
    addCookies: vi.fn(async () => undefined),
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => undefined),
  };
  const browser = {
    isConnected: vi.fn(() => true),
    newContext: vi.fn(async () => context),
    on: vi.fn((event, handler) => { if (event === "disconnected") disconnected = handler; }),
    close: vi.fn(async () => undefined),
  };
  return { browser, context, page, disconnect: () => disconnected?.(), get routeHandler() { return routeHandler as ((route: typeof routeFixture) => Promise<void>) | undefined; } };
}

const routeFixture = { request: () => ({ url: () => "https://example.com" }), continue: async () => undefined, abort: async () => undefined };
