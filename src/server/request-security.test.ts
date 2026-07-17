import { describe, expect, it } from "vitest";
import { assertLoopbackSameOrigin } from "./request-security";

describe("loopback settings mutation boundary", () => {
  it("accepts a same-origin loopback request", () => {
    expect(() => assertLoopbackSameOrigin(new Request("http://127.0.0.1:3100/api/test", { headers: { origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin" } }))).not.toThrow();
    expect(() => assertLoopbackSameOrigin(new Request("http://localhost:3100/api/test", { headers: { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin" } }))).not.toThrow();
  });
  it("rejects remote hosts and cross-origin requests", () => {
    expect(() => assertLoopbackSameOrigin(new Request("https://ari.example/api/test"))).toThrow("loopback");
    expect(() => assertLoopbackSameOrigin(new Request("http://127.0.0.1:3100/api/test", { headers: { origin: "https://attacker.example" } }))).toThrow("Cross-origin");
    expect(() => assertLoopbackSameOrigin(new Request("http://127.0.0.1:3100/api/test", { headers: { origin: "not-a-valid-origin" } }))).toThrow("Cross-origin");
    expect(() => assertLoopbackSameOrigin(new Request("http://localhost:3100/api/test", { headers: { host: "attacker.example", origin: "http://attacker.example" } }))).toThrow("loopback");
    expect(() => assertLoopbackSameOrigin(new Request("http://localhost:3100/api/test", { headers: { host: "127.0.0.1:3100", origin: "http://localhost:3100" } }))).toThrow("Cross-origin");
  });
});
