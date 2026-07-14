import { describe, expect, it } from "vitest";

import {
  childProcessEnvironment,
  redactText,
  validateProviderBaseUrl,
} from "./security";

describe("provider URL policy", () => {
  it("allows HTTPS private endpoints and loopback HTTP", () => {
    expect(validateProviderBaseUrl("https://private.example/llm", "local")).toMatchObject({
      ok: true,
      remote: true,
    });
    expect(validateProviderBaseUrl("http://127.0.0.1:11434/v1", "local")).toMatchObject({
      ok: true,
      remote: false,
    });
  });

  it("rejects insecure remote URLs, embedded credentials, query, and fragments", () => {
    expect(validateProviderBaseUrl("http://private.example/llm", "local").ok).toBe(false);
    expect(validateProviderBaseUrl("https://user:pass@private.example/llm", "local").ok).toBe(false);
    expect(validateProviderBaseUrl("https://private.example/llm?key=value", "local").ok).toBe(false);
    expect(validateProviderBaseUrl("https://private.example/llm#fragment", "local").ok).toBe(false);
  });

  it("pins cloud credentials to official origins", () => {
    expect(validateProviderBaseUrl("https://api.openai.com/v1", "openai").ok).toBe(true);
    expect(validateProviderBaseUrl("https://proxy.example/v1", "openai").ok).toBe(false);
    expect(
      validateProviderBaseUrl(
        "https://generativelanguage.googleapis.com/v1beta",
        "gemini",
      ).ok,
    ).toBe(true);
  });
});

describe("secret boundaries", () => {
  it("redacts exact and common credential forms", () => {
    const canary = "canary-value-that-must-not-escape";
    const source = `authorization: Bearer abcdefghijklmnop api_key=${canary} sk-example123456789`;
    const redacted = redactText(source, [canary]);
    expect(redacted).not.toContain(canary);
    expect(redacted).not.toContain("abcdefghijklmnop");
    expect(redacted).not.toContain("sk-example123456789");
  });

  it("does not inherit provider credentials into child processes", () => {
    const env = childProcessEnvironment({
      PATH: "C:\\tools",
      TEMP: "C:\\temp",
      OPENAI_API_KEY: "openai-canary",
      GEMINI_API_KEY: "gemini-canary",
      LOCAL_LLM_API_KEY: "local-canary",
    });
    expect(env.PATH).toBe("C:\\tools");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.LOCAL_LLM_API_KEY).toBeUndefined();
  });
});
