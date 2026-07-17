import type {
  CompleteRequest,
  ModelProvider,
  ModelResponse,
  ProviderDescriptor,
  ProviderId,
  ProviderReadiness,
  ReadinessOptions,
  StreamChunk,
} from "./types";
import { ProviderError } from "./types";

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_OPEN_DURATION_MS = 60_000;
const DEFAULT_READINESS_TIMEOUT_MS = 5_000;

interface CircuitState {
  consecutiveFailures: number;
  openUntil?: number;
}

export interface ProviderGatewayOptions {
  failureThreshold?: number;
  openDurationMs?: number;
  readinessTimeoutMs?: number;
  now?: () => number;
}

export interface ProviderCircuitSnapshot {
  providerId: ProviderId;
  state: "closed" | "open";
  consecutiveFailures: number;
  openUntil?: number;
}

export class ProviderGateway {
  private readonly providers = new Map<ProviderId, ModelProvider>();
  private readonly circuits = new Map<ProviderId, CircuitState>();
  private readonly failureThreshold: number;
  private readonly openDurationMs: number;
  private readonly readinessTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    providers: readonly ModelProvider[],
    options: ProviderGatewayOptions = {},
  ) {
    this.failureThreshold = positiveInteger(
      options.failureThreshold,
      DEFAULT_FAILURE_THRESHOLD,
    );
    this.openDurationMs = positiveInteger(
      options.openDurationMs,
      DEFAULT_OPEN_DURATION_MS,
    );
    this.readinessTimeoutMs = positiveInteger(
      options.readinessTimeoutMs,
      DEFAULT_READINESS_TIMEOUT_MS,
    );
    this.now = options.now ?? Date.now;
    for (const provider of providers) {
      const id = provider.descriptor.id;
      if (this.providers.has(id)) {
        throw new Error(`Duplicate provider id '${id}'.`);
      }
      this.providers.set(id, provider);
    }
  }

  descriptors(): ProviderDescriptor[] {
    return [...this.providers.values()].map((provider) => provider.descriptor);
  }

  upsert(provider: ModelProvider): void {
    this.providers.set(provider.descriptor.id, provider);
    this.circuits.delete(provider.descriptor.id);
  }

  remove(id: ProviderId): void {
    this.providers.delete(id);
    this.circuits.delete(id);
  }

  get(id: ProviderId): ModelProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new ProviderError({
        provider: id,
        code: "unknown_provider",
        message: `Unknown provider '${id}'.`,
      });
    }
    return provider;
  }

  async readiness(options: ReadinessOptions = {}): Promise<ProviderReadiness[]> {
    return Promise.all(
      [...this.providers.values()].map(async (provider) => {
        try {
          return await withTimeout(
            provider.readiness(options),
            this.readinessTimeoutMs,
            () => ({
              id: provider.descriptor.id,
              configured: false,
              ready: false,
              reason: "Provider readiness check timed out.",
            }),
          );
        } catch {
          // Readiness is a partial-health boundary. One broken adapter must not
          // prevent diagnostics or routing from observing every other provider.
          return {
            id: provider.descriptor.id,
            configured: false,
            ready: false,
            reason: "Provider readiness check failed.",
          };
        }
      }),
    );
  }

  circuitSnapshot(providerId: ProviderId): ProviderCircuitSnapshot {
    this.get(providerId);
    const state = this.activeCircuit(providerId);
    return {
      providerId,
      state: state?.openUntil ? "open" : "closed",
      consecutiveFailures: state?.consecutiveFailures ?? 0,
      ...(state?.openUntil ? { openUntil: state.openUntil } : {}),
    };
  }

  resetCircuit(providerId: ProviderId): void {
    this.get(providerId);
    this.circuits.delete(providerId);
  }

  async complete(
    providerId: ProviderId,
    request: CompleteRequest,
  ): Promise<ModelResponse> {
    const provider = this.get(providerId);
    this.assertCompatible(provider, request);
    this.assertCircuitClosed(providerId);
    try {
      const readiness = await provider.readiness();
      if (!readiness.ready) {
        throw new ProviderError({
          provider: providerId,
          code: "not_ready",
          message: readiness.reason || `${providerId} is not ready.`,
          retryable: false,
        });
      }
      this.assertModelAvailable(provider, readiness, request.model);
      const response = await provider.complete(request);
      this.recordSuccess(providerId);
      return response;
    } catch (error) {
      this.recordFailure(providerId, error, request.signal);
      throw error;
    }
  }

  async *stream(
    providerId: ProviderId,
    request: CompleteRequest,
  ): AsyncIterable<StreamChunk> {
    const provider = this.get(providerId);
    this.assertCompatible(provider, request);
    this.assertCircuitClosed(providerId);
    try {
      const readiness = await provider.readiness();
      if (!readiness.ready) {
        throw new ProviderError({
          provider: providerId,
          code: "not_ready",
          message: readiness.reason || `${providerId} is not ready.`,
          retryable: false,
        });
      }
      this.assertModelAvailable(provider, readiness, request.model);
      if (provider.stream) {
        yield* provider.stream(request);
      } else {
        const response = await provider.complete(request);
        yield { type: "text-delta", delta: response.text };
        yield { type: "done", response };
      }
      this.recordSuccess(providerId);
    } catch (error) {
      this.recordFailure(providerId, error, request.signal);
      throw error;
    }
  }

  private assertCircuitClosed(providerId: ProviderId): void {
    const state = this.activeCircuit(providerId);
    if (!state?.openUntil) return;

    throw new ProviderError({
      provider: providerId,
      code: "circuit_open",
      message: `${providerId} is temporarily unavailable after repeated failures.`,
      retryable: true,
    });
  }

  private activeCircuit(providerId: ProviderId): CircuitState | undefined {
    const state = this.circuits.get(providerId);
    if (state?.openUntil && this.now() >= state.openUntil) {
      this.circuits.delete(providerId);
      return undefined;
    }
    return state;
  }

  private recordSuccess(providerId: ProviderId): void {
    this.circuits.delete(providerId);
  }

  private recordFailure(
    providerId: ProviderId,
    error: unknown,
    signal?: AbortSignal,
  ): void {
    if (!isCircuitFailure(error, signal)) return;

    const state = this.circuits.get(providerId) ?? { consecutiveFailures: 0 };
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.failureThreshold) {
      state.openUntil = this.now() + this.openDurationMs;
    }
    this.circuits.set(providerId, state);
  }

  private assertCompatible(provider: ModelProvider, request: CompleteRequest): void {
    if (!provider.descriptor.roles.has(request.role)) {
      throw new ProviderError({
        provider: provider.descriptor.id,
        code: "unsupported_role",
        message: `${provider.descriptor.id} does not support role '${request.role}'.`,
      });
    }
    if (
      request.responseFormat === "json" &&
      !provider.descriptor.capabilities.has("json")
    ) {
      throw new ProviderError({
        provider: provider.descriptor.id,
        code: "unsupported_capability",
        message: `${provider.descriptor.id} does not support JSON output.`,
      });
    }
    const sensitivityRank = { public: 0, internal: 1, confidential: 2 } as const;
    if (
      sensitivityRank[request.sensitivity] >
      sensitivityRank[provider.descriptor.maxSensitivity]
    ) {
      throw new ProviderError({
        provider: provider.descriptor.id,
        code: "sensitivity_policy",
        message: `${provider.descriptor.id} is not allowed for '${request.sensitivity}' data.`,
      });
    }
  }

  private assertModelAvailable(
    provider: ModelProvider,
    readiness: ProviderReadiness,
    requestedModel: string | undefined,
  ): void {
    const model = requestedModel ?? provider.descriptor.model;
    if (readiness.models?.length && !readiness.models.includes(model)) {
      throw new ProviderError({
        provider: provider.descriptor.id,
        code: "invalid_model",
        message: `Model '${model}' is not active for provider '${provider.descriptor.id}'.`,
      });
    }
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  fallback: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isCircuitFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (!(error instanceof ProviderError) || !error.retryable) return false;
  if (error.code === "circuit_open") return false;
  if (
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  ) {
    return false;
  }
  return true;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && (value as number) > 0
    ? (value as number)
    : fallback;
}
