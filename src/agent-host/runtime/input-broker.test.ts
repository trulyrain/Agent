import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import {
  RuntimeInputBroker,
  RuntimeInputBrokerError,
  type RuntimeInputBinding,
  type RuntimeInputStageRequest,
} from "./input-broker";

describe("RuntimeInputBroker", () => {
  it("copies caller bytes and consumes its internal Buffer once", async () => {
    const prompt = "안녕하세요 Ari 🌏";
    const binding = promptBinding("runtime-session-unicode", prompt);
    const source = new Uint8Array(promptBytes(prompt));
    const sourceSnapshot = new Uint8Array(source);
    const broker = new RuntimeInputBroker();
    const staged = broker.stage({
      ticket: "ticket-unicode",
      ...binding,
      promptBytes: source,
    });
    let consumedBuffer: Buffer | undefined;

    expect(staged.ticket).toBe("ticket-unicode");
    expect(binding.promptByteCount).toBe(Buffer.byteLength(prompt, "utf8"));
    expect(source).toEqual(sourceSnapshot);
    expect(broker.size).toBe(1);
    expect(broker.totalBytes).toBe(binding.promptByteCount);

    source.fill(0x78);
    const result = await broker.consume(
      "ticket-unicode",
      binding,
      (buffer) => {
        consumedBuffer = buffer;
        expect(Buffer.isBuffer(buffer)).toBe(true);
        expect(buffer.toString("utf8")).toBe(prompt);
        return "stdin-write-complete";
      },
    );

    expect(result).toBe("stdin-write-complete");
    expect(consumedBuffer).toBeDefined();
    expect([...consumedBuffer!]).toEqual(
      Array(binding.promptByteCount).fill(0),
    );
    expect([...source]).toEqual(Array(binding.promptByteCount).fill(0x78));
    expect(broker.size).toBe(0);
    expect(broker.totalBytes).toBe(0);

    await expect(
      broker.consume("ticket-unicode", binding, () => undefined),
    ).rejects.toMatchObject({
      code: "prompt_unavailable",
      status: 410,
    });
  });

  it("fails closed for a missing ticket without echoing prompt-like input", async () => {
    const prompt = "missing-prompt-canary";
    const broker = new RuntimeInputBroker();
    const binding = promptBinding("runtime-session-missing", prompt);
    const error = await captureError(
      broker.consume("ticket-missing", binding, () => undefined),
    );

    expect(error).toBeInstanceOf(RuntimeInputBrokerError);
    expect(error).toMatchObject({
      code: "prompt_not_found",
      status: 404,
    });
    expect(String(error)).not.toContain(prompt);
    expect(JSON.stringify(error)).not.toContain(prompt);
  });

  it.each([
    {
      name: "session",
      mutate: (binding: RuntimeInputBinding) => ({
        ...binding,
        sessionId: "runtime-session-other",
      }),
    },
    {
      name: "hash",
      mutate: (binding: RuntimeInputBinding) => ({
        ...binding,
        promptHash: sha256("different prompt"),
      }),
    },
    {
      name: "byte count",
      mutate: (binding: RuntimeInputBinding) => ({
        ...binding,
        promptByteCount: binding.promptByteCount + 1,
      }),
    },
  ])(
    "zeroizes and retires a ticket on $name binding mismatch",
    async ({ mutate }) => {
      const prompt = "binding-mismatch-canary";
      const binding = promptBinding("runtime-session-binding", prompt);
      const zeroized: Buffer[] = [];
      const broker = new RuntimeInputBroker({
        onZeroizedForTest: ({ buffer }) => zeroized.push(buffer),
      });
      broker.stage({
        ticket: "ticket-binding",
        ...binding,
        promptBytes: promptBytes(prompt),
      });

      await expect(
        broker.consume(
          "ticket-binding",
          mutate(binding),
          () => undefined,
        ),
      ).rejects.toMatchObject({
        code: "prompt_binding_mismatch",
        status: 409,
      });

      expect(zeroized).toHaveLength(1);
      expect([...zeroized[0]]).toEqual(
        Array(binding.promptByteCount).fill(0),
      );
      expect(broker.size).toBe(0);
      await expect(
        broker.consume("ticket-binding", binding, () => undefined),
      ).rejects.toMatchObject({ code: "prompt_unavailable" });
    },
  );

  it("rejects duplicate active and recently retired tickets", async () => {
    const prompt = "duplicate-ticket";
    const binding = promptBinding("runtime-session-duplicate", prompt);
    const request = {
      ticket: "ticket-duplicate",
      ...binding,
      promptBytes: promptBytes(prompt),
    };
    const broker = new RuntimeInputBroker();

    broker.stage(request);
    expect(() => broker.stage(request)).toThrowError(
      expect.objectContaining({
        code: "prompt_ticket_duplicate",
        status: 409,
      }),
    );

    await broker.consume(request.ticket, binding, () => undefined);
    expect(() => broker.stage(request)).toThrowError(
      expect.objectContaining({
        code: "prompt_ticket_duplicate",
        status: 409,
      }),
    );
  });

  it("expires and zeroizes prompts using the injected deterministic clock", async () => {
    let now = 10_000;
    const prompt = "short-lived-prompt";
    const source = promptBytes(prompt);
    const sourceSnapshot = Buffer.from(source);
    const binding = promptBinding("runtime-session-expiry", prompt);
    const zeroized: Buffer[] = [];
    const broker = new RuntimeInputBroker({
      ttlMs: 50,
      clock: () => now,
      onZeroizedForTest: ({ buffer }) => zeroized.push(buffer),
    });
    broker.stage({
      ticket: "ticket-expiry",
      ...binding,
      promptBytes: source,
    });

    now = 10_049;
    expect(broker.sweepExpired()).toBe(0);
    expect(broker.size).toBe(1);
    now = 10_050;
    expect(broker.sweepExpired()).toBe(1);
    expect(broker.size).toBe(0);
    expect(zeroized).toHaveLength(1);
    expect([...zeroized[0]]).toEqual(
      Array(binding.promptByteCount).fill(0),
    );
    expect(source).toEqual(sourceSnapshot);

    await expect(
      broker.consume("ticket-expiry", binding, () => undefined),
    ).rejects.toMatchObject({
      code: "prompt_expired",
      status: 410,
    });
  });

  it("rejects a prompt above the per-prompt byte cap before storing it", () => {
    const prompt = "가나다";
    const binding = promptBinding("runtime-session-oversize", prompt);
    const broker = new RuntimeInputBroker({
      maxPromptBytes: binding.promptByteCount - 1,
      maxTotalBytes: binding.promptByteCount * 2,
    });

    expect(() =>
      broker.stage({
        ticket: "ticket-oversize",
        ...binding,
        promptBytes: promptBytes(prompt),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "prompt_too_large",
        status: 413,
      }),
    );
    expect(broker.size).toBe(0);
    expect(broker.totalBytes).toBe(0);
  });

  it("enforces the aggregate byte cap without evicting existing prompts", () => {
    const first = "12345";
    const second = "6789";
    const third = "abc";
    const broker = new RuntimeInputBroker({
      maxPromptBytes: 8,
      maxTotalBytes: 10,
    });

    broker.stage({
      ticket: "ticket-total-a",
      ...promptBinding("runtime-session-total-a", first),
      promptBytes: promptBytes(first),
    });
    broker.stage({
      ticket: "ticket-total-b",
      ...promptBinding("runtime-session-total-b", second),
      promptBytes: promptBytes(second),
    });
    expect(() =>
      broker.stage({
        ticket: "ticket-total-c",
        ...promptBinding("runtime-session-total-c", third),
        promptBytes: promptBytes(third),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "prompt_broker_capacity_exceeded",
        status: 503,
      }),
    );

    expect(broker.size).toBe(2);
    expect(broker.totalBytes).toBe(9);
  });

  it("explicitly discards and zeroizes an entry idempotently", () => {
    const prompt = "discard-me";
    const source = promptBytes(prompt);
    const sourceSnapshot = Buffer.from(source);
    const binding = promptBinding("runtime-session-discard", prompt);
    const zeroized: Buffer[] = [];
    const broker = new RuntimeInputBroker({
      onZeroizedForTest: ({ buffer }) => zeroized.push(buffer),
    });
    broker.stage({
      ticket: "ticket-discard",
      ...binding,
      promptBytes: source,
    });

    expect(broker.discard("ticket-discard")).toBe(true);
    expect(broker.discard("ticket-discard")).toBe(false);
    expect(zeroized).toHaveLength(1);
    expect([...zeroized[0]]).toEqual(
      Array(binding.promptByteCount).fill(0),
    );
    expect(source).toEqual(sourceSnapshot);
    expect(broker.totalBytes).toBe(0);
  });

  it("clear zeroizes every prompt and resets active and retired state", async () => {
    const promptA = "clear-a";
    const promptB = "clear-bb";
    const sourceA = promptBytes(promptA);
    const sourceB = promptBytes(promptB);
    const sourceSnapshotA = Buffer.from(sourceA);
    const sourceSnapshotB = Buffer.from(sourceB);
    const bindingA = promptBinding("runtime-session-clear-a", promptA);
    const bindingB = promptBinding("runtime-session-clear-b", promptB);
    const zeroized: Array<{ ticket: string; buffer: Buffer }> = [];
    const broker = new RuntimeInputBroker({
      onZeroizedForTest: ({ ticket, buffer }) =>
        zeroized.push({ ticket, buffer }),
    });
    broker.stage({
      ticket: "ticket-clear-a",
      ...bindingA,
      promptBytes: sourceA,
    });
    broker.stage({
      ticket: "ticket-clear-b",
      ...bindingB,
      promptBytes: sourceB,
    });
    await broker.consume("ticket-clear-a", bindingA, () => undefined);

    expect(broker.clear()).toEqual({
      clearedEntries: 1,
      clearedBytes: bindingB.promptByteCount,
    });
    expect(broker.size).toBe(0);
    expect(broker.totalBytes).toBe(0);
    expect(zeroized.map(({ ticket }) => ticket).sort()).toEqual([
      "ticket-clear-a",
      "ticket-clear-b",
    ]);
    for (const { buffer } of zeroized) {
      expect([...buffer]).toEqual(Array(buffer.byteLength).fill(0));
    }
    expect(sourceA).toEqual(sourceSnapshotA);
    expect(sourceB).toEqual(sourceSnapshotB);

    expect(() =>
      broker.stage({
        ticket: "ticket-clear-a",
        ...bindingA,
        promptBytes: promptBytes(promptA),
      }),
    ).not.toThrow();
  });

  it("zeroizes the Buffer even when the consumer fails", async () => {
    const prompt = "consumer-failure-canary";
    const binding = promptBinding("runtime-session-consumer-error", prompt);
    const broker = new RuntimeInputBroker();
    let consumedBuffer: Buffer | undefined;
    broker.stage({
      ticket: "ticket-consumer-error",
      ...binding,
      promptBytes: promptBytes(prompt),
    });

    await expect(
      broker.consume("ticket-consumer-error", binding, (buffer) => {
        consumedBuffer = buffer;
        throw new Error("safe consumer failure");
      }),
    ).rejects.toThrow("safe consumer failure");
    expect(consumedBuffer).toBeDefined();
    expect([...consumedBuffer!]).toEqual(
      Array(binding.promptByteCount).fill(0),
    );
    expect(broker.size).toBe(0);
  });

  it("rejects immutable string input generically without echoing it", () => {
    const prompt = "immutable-string-input-canary";
    const binding = promptBinding("runtime-session-string-input", prompt);
    const request = {
      ticket: "ticket-string-input",
      ...binding,
      promptBytes: prompt,
    } as unknown as RuntimeInputStageRequest;

    const error = captureSyncError(() =>
      new RuntimeInputBroker().stage(request),
    );

    expect(error).toBeInstanceOf(RuntimeInputBrokerError);
    expect(error).toMatchObject({
      code: "prompt_input_invalid",
      status: 400,
    });
    expect(String(error)).not.toContain(prompt);
    expect(JSON.stringify(error)).not.toContain(prompt);
  });
});

function promptBinding(
  sessionId: string,
  prompt: string,
): RuntimeInputBinding {
  const bytes = promptBytes(prompt);
  return {
    sessionId,
    promptHash: sha256(prompt),
    promptByteCount: bytes.byteLength,
  };
}

function promptBytes(prompt: string): Buffer {
  return Buffer.from(prompt, "utf8");
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    throw new Error("Expected the promise to reject.");
  } catch (error) {
    return error;
  }
}

function captureSyncError(action: () => unknown): unknown {
  try {
    action();
    throw new Error("Expected the action to throw.");
  } catch (error) {
    return error;
  }
}
