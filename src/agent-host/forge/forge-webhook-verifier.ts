import {
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";

import { AgentHostError } from "../errors";
import { DurableForgeJournalV8 } from "./durable-forge-journal-v8";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export class ForgeWebhookVerifier {
  constructor(
    private readonly journal: DurableForgeJournalV8,
    private readonly options: {
      connectionId: string;
      connectionRevision: number;
      resolveSecret: () => Promise<string>;
      toleranceMs?: number;
      now?: () => number;
    },
  ) {}

  async accept(input: {
    deliveryId: string;
    eventKind: string;
    occurredAtMs: number;
    signature: string;
    body: Uint8Array;
  }): Promise<"accepted" | "duplicate"> {
    const now = (this.options.now ?? Date.now)();
    const tolerance = this.options.toleranceMs ?? 5 * 60_000;
    if (
      !input.deliveryId ||
      input.deliveryId.length > 500 ||
      !input.eventKind ||
      input.eventKind.length > 200 ||
      !Number.isSafeInteger(input.occurredAtMs) ||
      Math.abs(now - input.occurredAtMs) > tolerance ||
      input.body.byteLength > MAX_BODY_BYTES
    ) {
      throw rejected("forge_webhook_invalid");
    }
    const secret = await this.options.resolveSecret();
    if (!secret) throw rejected("forge_webhook_secret_unavailable", 503);
    const signed = Buffer.concat([
      Buffer.from(`${input.occurredAtMs}.`, "utf8"),
      Buffer.from(input.body),
    ]);
    const expected = createHmac("sha256", secret)
      .update(signed)
      .digest();
    const suppliedHex = input.signature.replace(/^sha256=/u, "");
    let supplied: Buffer;
    try {
      supplied = Buffer.from(suppliedHex, "hex");
    } catch {
      throw rejected("forge_webhook_signature_invalid");
    }
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      throw rejected("forge_webhook_signature_invalid");
    }
    const deliveryIdHash = createHash("sha256")
      .update(input.deliveryId, "utf8")
      .digest("hex");
    const bodyHash = createHash("sha256")
      .update(input.body)
      .digest("hex");
    return this.journal.webhookReceived({
      deliveryIdHash,
      connectionId: this.options.connectionId,
      connectionRevision: this.options.connectionRevision,
      eventKind: input.eventKind,
      payloadHash: bodyHash,
      occurredAtMs: input.occurredAtMs,
      receivedAtMs: now,
      timestamp: new Date(now).toISOString(),
    });
  }
}

function rejected(code: string, status = 401): AgentHostError {
  return new AgentHostError(code, "The Forge webhook was rejected.", status);
}
