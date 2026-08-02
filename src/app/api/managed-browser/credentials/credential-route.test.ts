import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(async () => undefined),
  available: vi.fn(() => true),
  set: vi.fn(async (_reference: string, _value: string) => undefined),
  has: vi.fn(async (_reference: string) => false),
  delete: vi.fn(async (_reference: string) => undefined),
}));

vi.mock("@/server/runtime", () => ({ ariRuntime: { initialize: mocks.initialize } }));
vi.mock("@/server/request-security", () => ({ assertLoopbackSameOrigin: vi.fn() }));
vi.mock("@/server/secrets/store", () => ({ secretStore: { available: mocks.available, set: mocks.set, has: mocks.has, delete: mocks.delete } }));

import { DELETE, GET, PUT } from "./route";

describe("managed Browser credential route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports only whether the exact package/origin binding exists", async () => {
    mocks.has.mockResolvedValueOnce(true);
    const response = await GET(new Request(`http://127.0.0.1/api/managed-browser/credentials?packageDigestSha256=${"a".repeat(64)}&origin=${encodeURIComponent("https://docs.example")}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ configured: true });
    expect(mocks.has).toHaveBeenCalledWith(expect.stringMatching(/^ari:browser:[a-f0-9]{64}$/u));
  });

  it("stores a bounded envelope under an opaque reference and never echoes the credential", async () => {
    const credential = "browser-route-canary";
    const response = await PUT(new Request("http://127.0.0.1/api/managed-browser/credentials", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packageDigestSha256: "a".repeat(64), origin: "https://docs.example", cookieName: "ari_session", credential }),
    }));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toBe('{"configured":true}');
    expect(body).not.toContain(credential);
    const [reference, envelope] = mocks.set.mock.calls[0]!;
    expect(reference).toMatch(/^ari:browser:[a-f0-9]{64}$/u);
    expect(reference).not.toContain("docs.example");
    expect(JSON.parse(envelope)).toMatchObject({ kind: "cookie", origin: "https://docs.example", name: "ari_session", value: credential });
  });

  it("deletes only the deterministic package/origin reference", async () => {
    const response = await DELETE(new Request("http://127.0.0.1/api/managed-browser/credentials", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packageDigestSha256: "a".repeat(64), origin: "https://docs.example" }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ configured: false });
    expect(mocks.delete).toHaveBeenCalledWith(expect.stringMatching(/^ari:browser:[a-f0-9]{64}$/u));
  });
});
