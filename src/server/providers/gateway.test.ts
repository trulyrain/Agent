import { describe, expect, it } from "vitest";

import type { ModelResponse, ProviderReadiness } from "@/core/types";
import { ProviderGateway } from "./gateway";
import type {
  CompleteRequest,
  ModelProvider,
  ProviderDescriptor,
  ProviderId,
} from "./types";
import { ProviderError } from "./types";

const request: CompleteRequest = {
  messages: [{ role: "user", content: "test" }],
  role: "main",
  mode: "chat",
  sensitivity: "public",
};

class StubProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  calls = 0;

  constructor(
    id: ProviderId,
    public handler: (request: CompleteRequest) => Promise<ModelResponse>,
  ) {
    this.descriptor = {
      id,
      label: `Stub ${id}`,
      model: "stub-model",
      remote: true,
      costClass: 1,
      maxSensitivity: "public",
      capabilities: new Set(["text"]),
      roles: new Set(["main"]),
      qualityByRole: { main: 1 },
    };
  }

  async readiness(): Promise<ProviderReadiness> {
    return { id: this.descriptor.id, configured: true, ready: true };
  }

  async complete(input: CompleteRequest): Promise<ModelResponse> {
    this.calls += 1;
    return this.handler(input);
  }
}

class StreamingStubProvider extends StubProvider {
  streamCalls = 0;

  async *stream(): AsyncIterable<never> {
    this.streamCalls += 1;
    throw retryableFailure(this.descriptor.id);
  }
}

describe("ProviderGateway circuit breaker", () => {
  it("isolates a thrown readiness check from healthy providers", async () => {
    const broken = new StubProvider("broken-readiness", async () => response("broken-readiness"));
    broken.readiness = async () => {
      throw new Error("adapter readiness failed");
    };
    const healthy = new StubProvider("healthy-readiness", async () => response("healthy-readiness"));
    const gateway = new ProviderGateway([broken, healthy]);

    await expect(gateway.readiness()).resolves.toEqual([
      {
        id: "broken-readiness",
        configured: false,
        ready: false,
        reason: "Provider readiness check failed.",
      },
      { id: "healthy-readiness", configured: true, ready: true },
    ]);
    await expect(gateway.complete("healthy-readiness", request)).resolves.toMatchObject({
      provider: "healthy-readiness",
    });
  });

  it("times out a hung readiness check without hiding healthy providers", async () => {
    const hung = new StubProvider("hung-readiness", async () => response("hung-readiness"));
    hung.readiness = async () => new Promise<ProviderReadiness>(() => undefined);
    const healthy = new StubProvider("healthy-after-timeout", async () => response("healthy-after-timeout"));
    const gateway = new ProviderGateway([hung, healthy], { readinessTimeoutMs: 10 });

    await expect(gateway.readiness()).resolves.toEqual([
      {
        id: "hung-readiness",
        configured: false,
        ready: false,
        reason: "Provider readiness check timed out.",
      },
      { id: "healthy-after-timeout", configured: true, ready: true },
    ]);
  });

  it("rejects a model outside the adapter readiness catalog before invocation", async () => {
    const provider = new StubProvider("catalog-guard", async () => response("catalog-guard"));
    provider.readiness = async () => ({
      id: provider.descriptor.id,
      configured: true,
      ready: true,
      models: ["stub-model"],
    });
    const gateway = new ProviderGateway([provider]);

    await expect(
      gateway.complete("catalog-guard", { ...request, model: "unregistered-model" }),
    ).rejects.toMatchObject({ code: "invalid_model" });
    expect(provider.calls).toBe(0);
  });

  it("opens one provider after three consecutive retryable provider failures", async () => {
    const failing = new StubProvider("failing", async () => {
      throw retryableFailure("failing");
    });
    const healthy = new StubProvider("healthy", async () => response("healthy"));
    const gateway = new ProviderGateway([failing, healthy]);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(gateway.complete("failing", request)).rejects.toMatchObject({
        code: "network_error",
      });
    }

    await expect(gateway.complete("failing", request)).rejects.toMatchObject({
      code: "circuit_open",
      retryable: true,
    });
    expect(failing.calls).toBe(3);
    expect(gateway.circuitSnapshot("failing")).toMatchObject({
      state: "open",
      consecutiveFailures: 3,
    });

    await expect(gateway.complete("healthy", request)).resolves.toMatchObject({
      provider: "healthy",
    });
    expect(healthy.calls).toBe(1);
  });

  it("resets consecutive failures after a successful call", async () => {
    const outcomes = ["fail", "fail", "success", "fail", "fail", "fail"];
    const provider = new StubProvider("reset", async () => {
      const outcome = outcomes.shift();
      if (outcome === "success") return response("reset");
      throw retryableFailure("reset");
    });
    const gateway = new ProviderGateway([provider]);

    await expect(gateway.complete("reset", request)).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(gateway.complete("reset", request)).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(gateway.complete("reset", request)).resolves.toMatchObject({
      provider: "reset",
    });
    expect(gateway.circuitSnapshot("reset")).toEqual({
      providerId: "reset",
      state: "closed",
      consecutiveFailures: 0,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(gateway.complete("reset", request)).rejects.toMatchObject({
        code: "network_error",
      });
    }
    await expect(gateway.complete("reset", request)).rejects.toMatchObject({
      code: "circuit_open",
    });
    expect(provider.calls).toBe(6);
  });

  it("does not count externally aborted requests", async () => {
    const provider = new StubProvider("abort", async () => {
      throw new ProviderError({
        provider: "abort",
        code: "aborted",
        message: "Request was aborted.",
        retryable: true,
      });
    });
    const gateway = new ProviderGateway([provider]);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const controller = new AbortController();
      controller.abort();
      await expect(
        gateway.complete("abort", { ...request, signal: controller.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
    }

    expect(provider.calls).toBe(4);
    expect(gateway.circuitSnapshot("abort").consecutiveFailures).toBe(0);
  });

  it("does not count ordinary 4xx or non-retryable policy failures", async () => {
    const fourHundred = new StubProvider("four-hundred", async () => {
      throw new ProviderError({
        provider: "four-hundred",
        code: "http_400",
        message: "Bad request.",
        retryable: false,
        status: 400,
      });
    });
    const policy = new StubProvider("policy", async () => {
      throw new ProviderError({
        provider: "policy",
        code: "sensitivity_policy",
        message: "Not allowed.",
        retryable: false,
      });
    });
    const gateway = new ProviderGateway([fourHundred, policy]);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(gateway.complete("four-hundred", request)).rejects.toMatchObject({
        code: "http_400",
      });
      await expect(gateway.complete("policy", request)).rejects.toMatchObject({
        code: "sensitivity_policy",
      });
    }

    expect(fourHundred.calls).toBe(4);
    expect(policy.calls).toBe(4);
    expect(gateway.circuitSnapshot("four-hundred").consecutiveFailures).toBe(0);
    expect(gateway.circuitSnapshot("policy").consecutiveFailures).toBe(0);
  });

  it("counts retryable timeout and rate-limit responses", async () => {
    for (const status of [408, 429]) {
      const id = `retryable-${status}`;
      const provider = new StubProvider(id, async () => {
        throw new ProviderError({
          provider: id,
          code: `http_${status}`,
          message: "Temporary provider response.",
          retryable: true,
          status,
        });
      });
      const gateway = new ProviderGateway([provider]);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(gateway.complete(id, request)).rejects.toMatchObject({
          code: `http_${status}`,
        });
      }
      expect(gateway.circuitSnapshot(id).state).toBe("open");
    }
  });

  it("closes an open circuit after the configured duration", async () => {
    let now = 1_000;
    let shouldFail = true;
    const provider = new StubProvider("clock", async () => {
      if (shouldFail) throw retryableFailure("clock");
      return response("clock");
    });
    const gateway = new ProviderGateway([provider], {
      failureThreshold: 3,
      openDurationMs: 60_000,
      now: () => now,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(gateway.complete("clock", request)).rejects.toBeInstanceOf(
        ProviderError,
      );
    }
    expect(gateway.circuitSnapshot("clock")).toMatchObject({
      state: "open",
      openUntil: 61_000,
    });

    now = 61_000;
    shouldFail = false;
    await expect(gateway.complete("clock", request)).resolves.toMatchObject({
      provider: "clock",
    });
    expect(gateway.circuitSnapshot("clock").state).toBe("closed");
  });

  it("allows diagnostics to reset a provider circuit explicitly", async () => {
    const provider = new StubProvider("diagnostic", async () => {
      throw retryableFailure("diagnostic");
    });
    const gateway = new ProviderGateway([provider], { failureThreshold: 1 });

    await expect(gateway.complete("diagnostic", request)).rejects.toBeInstanceOf(
      ProviderError,
    );
    expect(gateway.circuitSnapshot("diagnostic").state).toBe("open");

    gateway.resetCircuit("diagnostic");
    expect(gateway.circuitSnapshot("diagnostic")).toEqual({
      providerId: "diagnostic",
      state: "closed",
      consecutiveFailures: 0,
    });
  });

  it("applies the same circuit policy to streaming failures", async () => {
    const provider = new StreamingStubProvider("stream", async () =>
      response("stream"),
    );
    const gateway = new ProviderGateway([provider]);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(consume(gateway.stream("stream", request))).rejects.toMatchObject({
        code: "network_error",
      });
    }
    await expect(consume(gateway.stream("stream", request))).rejects.toMatchObject({
      code: "circuit_open",
    });
    expect(provider.streamCalls).toBe(3);
  });
});

function retryableFailure(provider: ProviderId): ProviderError {
  return new ProviderError({
    provider,
    code: "network_error",
    message: "Temporary network failure.",
    retryable: true,
  });
}

function response(provider: ProviderId): ModelResponse {
  return {
    id: crypto.randomUUID(),
    provider,
    model: "stub-model",
    text: "ok",
    finishReason: "stop",
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      estimatedCostUsd: 0,
    },
  };
}

async function consume(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of iterable) {
    // Consume the provider stream so errors are observed by the gateway.
  }
}
