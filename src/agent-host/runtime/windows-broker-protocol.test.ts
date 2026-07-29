import { describe, expect, it } from "vitest";

import { payloadHash, sha256 } from "../canonical";
import {
  decodeWindowsBrokerRequest,
  decodeWindowsBrokerResponse,
  encodeWindowsBrokerRequest,
  encodeWindowsBrokerResponse,
  FakeWindowsRuntimeBroker,
  issueWindowsBrokerTestRuntimeGate,
  WINDOWS_RUNTIME_BROKER_ABI,
  WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
  WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
  WindowsBrokerProtocolClient,
  WindowsBrokerProtocolError,
  windowsBrokerControllerResultSchema,
  windowsBrokerEmptyProofSchema,
  type WindowsBrokerController,
  type WindowsBrokerDurableArmProof,
  type WindowsBrokerPrepareInput,
  type WindowsBrokerPrepareResult,
  type WindowsBrokerRecoveryClaim,
  type WindowsBrokerTerminateParams,
} from "./windows-broker-protocol";

const BUILD_ID = "a".repeat(64);
const OTHER_BUILD_ID = "b".repeat(64);
const BUNDLE_HASH = "c".repeat(64);
const OTHER_BUNDLE_HASH = "d".repeat(64);
const LAUNCH_IDENTITY_HASH = "e".repeat(64);
const DURABLE_ARM_RECEIPT_HASH = "f".repeat(64);
const DURABLE_RECOVERY_CLAIM_HASH = "1".repeat(64);
const AUTHENTICATED_CHANNEL_BINDING_HASH = "2".repeat(64);
const BROKER_INSTANCE_ID = `broker_${"i".repeat(40)}`;
const CONTROLLER_ID = `controller_${"c".repeat(40)}`;
const ARM_NONCE = "n".repeat(43);
const TEST_BROKER_PROOF_KEY = "fake-broker-proof-key";
const RECOVERY_NONCE = "r".repeat(43);
const OWNER_CREATED_AT = "2026-07-21T01:00:00.000Z";
const ROOT_CREATED_AT = "2026-07-21T01:00:01.000Z";
const COMMITTED_AT = "2026-07-21T01:00:02.000Z";
const RECOVERY_OWNER_CREATED_AT = "2026-07-21T01:00:03.000Z";
const EMPTY_ISSUED_AT = "2026-07-21T01:00:04.000Z";
const TEST_RUNTIME_GATE = issueWindowsBrokerTestRuntimeGate();

describe("Windows Runtime Broker protocol v1 wire boundary", () => {
  it("round-trips a strict, bounded describe request", () => {
    const request = describeRequest();
    const encoded = encodeWindowsBrokerRequest(request);

    expect(encoded.byteLength).toBeLessThanOrEqual(
      WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
    );
    expect(decodeWindowsBrokerRequest(encoded)).toEqual(request);
  });

  it.each([
    ["malformed JSON", Buffer.from("{", "utf8"), "protocol_invalid"],
    [
      "invalid UTF-8",
      Uint8Array.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d]),
      "protocol_invalid",
    ],
    [
      "oversized frame",
      Buffer.alloc(WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES + 1, 0x20),
      "protocol_frame_too_large",
    ],
  ] as const)("rejects a %s without parsing a controller request", (_name, frame, code) => {
    expectProtocolCode(() => decodeWindowsBrokerRequest(frame), code);
  });

  it("rejects an oversized fake ingress before copying or dispatching it", async () => {
    const fixture = brokerFixture();
    await expectProtocolRejection(
      fixture.dispatch(
        Buffer.alloc(WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES + 1, 0x20),
      ),
      "protocol_frame_too_large",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(0);
    expect(fixture.broker.retainedCommandCountForTest).toBe(0);
  });

  it("rejects version, ABI, unknown-field, and unbounded identifier drift", () => {
    const request = describeRequest();
    expectProtocolCode(
      () => decodeWindowsBrokerRequest(jsonFrame({ ...request, protocolVersion: 2 })),
      "protocol_version_mismatch",
    );
    expectProtocolCode(
      () => decodeWindowsBrokerRequest(jsonFrame({ ...request, abi: "ari.wrong.v1" })),
      "broker_abi_mismatch",
    );
    expectProtocolCode(
      () => decodeWindowsBrokerRequest(jsonFrame({ ...request, unexpected: true })),
      "protocol_invalid",
    );
    expectProtocolCode(
      () =>
        decodeWindowsBrokerRequest(
          jsonFrame({ ...request, requestId: `request-${"x".repeat(200)}` }),
        ),
      "protocol_invalid",
    );
  });

  it("rejects a resume frame that omits its durable arm proof before dispatch", async () => {
    const fixture = brokerFixture();
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const rawResume = {
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: "request-resume-without-proof",
      method: "controller.resume",
      params: {
        operationId: "resume-without-proof",
        controllerId: prepared.controller.controllerId,
        armNonce: prepared.armNonce,
      },
    };

    await expectProtocolRejection(
      fixture.dispatch(jsonFrame(rawResume)),
      "protocol_invalid",
    );
    expect(fixture.broker.syntheticResumeCount).toBe(0);
  });

  it("rejects executable, argv, environment, and prompt fields at prepare ingress", async () => {
    const fixture = brokerFixture();
    const request = {
      protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
      abi: WINDOWS_RUNTIME_BROKER_ABI,
      requestId: "request-smuggled-launch-input",
      method: "controller.prepare-and-bind",
      params: {
        ...prepareInput(),
        expectedBrokerInstanceId: BROKER_INSTANCE_ID,
        expectedBuildId: BUILD_ID,
        executable: "C:\\untrusted.exe",
        argv: ["secret"],
        environment: { TOKEN: "secret" },
        prompt: "secret",
      },
    };

    await expectProtocolRejection(
      fixture.dispatch(jsonFrame(request)),
      "protocol_invalid",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(0);
  });

  it("rejects a forged empty proof and inconsistent process projection", () => {
    const payload = emptyProofPayload();
    const proof = {
      ...payload,
      proofPayloadHash: payloadHash(payload),
      brokerProof: testBrokerProof(payloadHash(payload)),
    };
    expect(windowsBrokerEmptyProofSchema.safeParse(proof).success).toBe(true);
    expect(
      windowsBrokerEmptyProofSchema.safeParse({
        ...proof,
        proofPayloadHash: OTHER_BUILD_ID,
      }).success,
    ).toBe(false);
    expect(
      windowsBrokerControllerResultSchema.safeParse({
        controller: controllerProjection("empty", 3),
        activeProcessCount: 1,
        processIds: [4242],
        emptyProof: proof,
        replayed: false,
      }).success,
    ).toBe(false);
  });
});

describe("Windows Runtime Broker activation gate", () => {
  it("cannot mint a fake broker authority from an unissued runtime gate", () => {
    expectProtocolCode(
      () =>
        FakeWindowsRuntimeBroker.createTestHarness(
          { buildId: BUILD_ID },
          Object.freeze(Object.create(null)) as never,
        ),
      "broker_not_native",
    );
  });

  it("fails closed with no transport and has no fallback process path", async () => {
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      requestId: requestIds(),
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_unavailable",
    );
  });

  it("does not prepare a synthetic child when the broker is disabled", async () => {
    const fixture = brokerFixture({ enabled: false });

    await expectProtocolRejection(
      fixture.client.prepareAndBind(prepareInput()),
      "broker_disabled",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(0);
  });

  it("rejects the fake implementation unless a test explicitly opts in", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      transport: fixture.transport,
      expectedBuildId: BUILD_ID,
      requestId: requestIds(),
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_not_native",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(0);
  });

  it("fails build negotiation before prepare-and-bind", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      transport: fixture.transport,
      expectedBuildId: OTHER_BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      requestId: requestIds(),
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_build_mismatch",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(0);
  });

  it("keeps native activation disabled until all production prerequisites are attested", async () => {
    let calls = 0;
    const nativeButUnattested = {
      ...descriptor(),
      implementationKind: "native" as const,
    };
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      requestId: requestIds(),
      transport: async (frame) => {
        calls += 1;
        const request = decodeWindowsBrokerRequest(frame);
        return encodeWindowsBrokerResponse({
          protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
          abi: WINDOWS_RUNTIME_BROKER_ABI,
          requestId: request.requestId,
          method: "broker.describe",
          broker: nativeButUnattested,
          ok: true,
          result: nativeButUnattested,
        });
      },
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_prerequisite_unavailable",
    );
    expect(calls).toBe(1);
  });

  it("blocks native prepare and resume before any process-capable request when channel proof prerequisites are absent", async () => {
    const native = nativeReadyDescriptor();
    let mutationRequests = 0;
    let attestationCalls = 0;
    const transport = async (frame: Uint8Array) => {
      const request = decodeWindowsBrokerRequest(frame);
      if (request.method !== "broker.describe") {
        mutationRequests += 1;
        throw new Error("A native mutation must not be sent by this test.");
      }
      return encodeWindowsBrokerResponse({
        protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
        abi: WINDOWS_RUNTIME_BROKER_ABI,
        requestId: request.requestId,
        method: request.method,
        broker: native,
        ok: true,
        result: native,
      });
    };
    const noAuthenticatedChannel = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      transport,
      verifyEmptyProof: () => true,
      requestId: requestIds(),
    });
    await expectProtocolRejection(
      noAuthenticatedChannel.prepareAndBind(prepareInput()),
      "broker_prerequisite_unavailable",
    );

    const noControllerProofVerifier = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      transport,
      authenticatedChannel: {
        schemaVersion: 1,
        bindingHash: AUTHENTICATED_CHANNEL_BINDING_HASH,
        verifyBrokerAttestation: () => true,
      },
      requestId: requestIds(),
    });
    const syntheticPrepared: WindowsBrokerPrepareResult = {
      controller: controllerProjection(
        "armed-suspended",
        1,
      ) as WindowsBrokerPrepareResult["controller"],
      armNonce: ARM_NONCE,
      replayed: false,
    };
    await expectProtocolRejection(
      noControllerProofVerifier.resume({
        operationId: "native-resume-without-proof-verifier",
        controllerId: CONTROLLER_ID,
        armNonce: ARM_NONCE,
        durableArmProof: armProof(syntheticPrepared),
      }),
      "broker_prerequisite_unavailable",
    );

    const invalidAttestation = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      transport,
      authenticatedChannel: {
        schemaVersion: 1,
        bindingHash: AUTHENTICATED_CHANNEL_BINDING_HASH,
        verifyBrokerAttestation: () => {
          attestationCalls += 1;
          return false;
        },
      },
      verifyEmptyProof: () => true,
      requestId: requestIds(),
    });
    await expectProtocolRejection(
      invalidAttestation.prepareAndBind(prepareInput()),
      "broker_attestation_invalid",
    );

    expect(attestationCalls).toBe(1);
    expect(mutationRequests).toBe(0);
  });

  it("aborts a timed-out native broker attestation before prepare is sent", async () => {
    const native = nativeReadyDescriptor();
    const releaseAttestation = deferred<void>();
    let attestationSignal: AbortSignal | undefined;
    let mutationRequests = 0;
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      proofVerifierTimeoutMs: 5,
      authenticatedChannel: {
        schemaVersion: 1,
        bindingHash: AUTHENTICATED_CHANNEL_BINDING_HASH,
        verifyBrokerAttestation: async (_broker, context) => {
          attestationSignal = context.signal;
          await releaseAttestation.promise;
          return true;
        },
      },
      verifyEmptyProof: () => true,
      requestId: requestIds(),
      transport: async (frame) => {
        const request = decodeWindowsBrokerRequest(frame);
        if (request.method !== "broker.describe") mutationRequests += 1;
        return encodeWindowsBrokerResponse({
          protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
          abi: WINDOWS_RUNTIME_BROKER_ABI,
          requestId: request.requestId,
          method: "broker.describe",
          broker: native,
          ok: true,
          result: native,
        });
      },
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_attestation_invalid",
    );
    expect(attestationSignal?.aborted).toBe(true);
    expect(mutationRequests).toBe(0);
    expect(client.reconciliationRequired).toBe(false);
    releaseAttestation.resolve();
  });

  it("fails a malformed response ABI before any prepare request", async () => {
    let calls = 0;
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      requestId: requestIds(),
      transport: async (frame) => {
        calls += 1;
        const request = decodeWindowsBrokerRequest(frame);
        return jsonFrame({
          protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
          abi: "ari.windows-runtime-broker.wrong",
          requestId: request.requestId,
          method: request.method,
          broker: descriptor(),
          ok: true,
          result: descriptor(),
        });
      },
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_abi_mismatch",
    );
    expect(calls).toBe(1);
  });

  it("rejects an empty proof unless an injected broker verifier authenticates it", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      transport: fixture.transport,
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      requestId: requestIds(),
    });
    const prepared = await client.prepareAndBind(prepareInput());
    const running = await client.resume({
      operationId: "resume-before-unverified-proof",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });

    await expectProtocolRejection(
      client.terminate(
        terminateParams(running, "terminate-without-proof-verifier"),
      ),
      "broker_proof_invalid",
    );
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("bounds an injected empty-proof verifier that never settles", async () => {
    const fixture = brokerFixture();
    const releaseLateVerifier = deferred<void>();
    let verifierSignal: AbortSignal | undefined;
    const client = new WindowsBrokerProtocolClient({
      transport: fixture.transport,
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      proofVerifierTimeoutMs: 5,
      verifyEmptyProof: async (_proof, _broker, context) => {
        verifierSignal = context.signal;
        await releaseLateVerifier.promise;
        return true;
      },
      requestId: requestIds(),
    });
    const prepared = await client.prepareAndBind(prepareInput());
    const running = await client.resume({
      operationId: "resume-before-proof-verifier-timeout",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });

    await expectProtocolRejection(
      client.terminate(
        terminateParams(running, "terminate-proof-verifier-timeout"),
      ),
      "broker_proof_invalid",
    );
    expect(verifierSignal?.aborted).toBe(true);
    expect(client.reconciliationRequired).toBe(true);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
    releaseLateVerifier.resolve();
    await Promise.resolve();
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("binds proofKind exactly to the negotiated broker implementation", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      verifyEmptyProof: (proof) =>
        proof.brokerProof === testBrokerProof(proof.proofPayloadHash),
      requestId: requestIds(),
      transport: async (frame) => {
        const response = decodeWindowsBrokerResponse(
          await fixture.dispatch(frame),
        );
        if (
          response.ok &&
          response.method === "controller.terminate" &&
          response.result.emptyProof
        ) {
          const {
            proofPayloadHash: _proofPayloadHash,
            brokerProof,
            ...priorPayload
          } = response.result.emptyProof;
          const forgedPayload = {
            ...priorPayload,
            proofKind: "windows-job-empty-v1" as const,
          };
          return encodeWindowsBrokerResponse({
            ...response,
            result: {
              ...response.result,
              emptyProof: {
                ...forgedPayload,
                proofPayloadHash: payloadHash(forgedPayload),
                brokerProof,
              },
            },
          });
        }
        return encodeWindowsBrokerResponse(response);
      },
    });
    const prepared = await client.prepareAndBind(prepareInput());
    const running = await client.resume({
      operationId: "resume-before-kind-forgery",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });

    await expectProtocolRejection(
      client.terminate(terminateParams(running, "terminate-kind-forgery")),
      "broker_proof_invalid",
    );
  });

  it("rejects a recomputed proof payload when its old broker token is reused", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      verifyEmptyProof: (proof) =>
        proof.brokerProof === testBrokerProof(proof.proofPayloadHash),
      requestId: requestIds(),
      transport: async (frame) => {
        const response = decodeWindowsBrokerResponse(
          await fixture.dispatch(frame),
        );
        if (
          response.ok &&
          response.method === "controller.terminate" &&
          response.result.emptyProof
        ) {
          const {
            proofPayloadHash: _proofPayloadHash,
            brokerProof,
            ...priorPayload
          } = response.result.emptyProof;
          const forgedPayload = {
            ...priorPayload,
            issuedAt: "2026-07-21T01:00:05.000Z",
          };
          return encodeWindowsBrokerResponse({
            ...response,
            result: {
              ...response.result,
              emptyProof: {
                ...forgedPayload,
                proofPayloadHash: payloadHash(forgedPayload),
                brokerProof,
              },
            },
          });
        }
        return encodeWindowsBrokerResponse(response);
      },
    });
    const prepared = await client.prepareAndBind(prepareInput());
    const running = await client.resume({
      operationId: "resume-before-reused-proof-token",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });

    await expectProtocolRejection(
      client.terminate(
        terminateParams(running, "terminate-reused-proof-token"),
      ),
      "broker_proof_invalid",
    );
    expect(client.reconciliationRequired).toBe(true);
  });

  it("rejects a success whose controller provenance differs from its request", async () => {
    const fixture = brokerFixture();
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      verifyEmptyProof: () => true,
      requestId: requestIds(),
      transport: async (frame) => {
        const response = decodeWindowsBrokerResponse(
          await fixture.dispatch(frame),
        );
        if (
          response.ok &&
          response.method === "controller.prepare-and-bind"
        ) {
          return encodeWindowsBrokerResponse({
            ...response,
            result: {
              ...response.result,
              controller: {
                ...response.result.controller,
                sessionId: "different-runtime-session",
              },
            },
          });
        }
        return encodeWindowsBrokerResponse(response);
      },
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "protocol_invalid",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
  });

  it("bounds client transport latency and concurrent calls with static errors", async () => {
    const timedOut = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      transportTimeoutMs: 5,
      requestId: requestIds(),
      transport: () => new Promise<Uint8Array>(() => undefined),
    });
    await expectProtocolRejection(timedOut.describe(), "broker_timeout");

    const fixture = brokerFixture();
    const transportEntered = deferred<void>();
    const releaseTransport = deferred<void>();
    let holdFirst = true;
    const bounded = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      maxInFlight: 1,
      requestId: requestIds(),
      transport: async (frame) => {
        if (holdFirst) {
          holdFirst = false;
          transportEntered.resolve();
          await releaseTransport.promise;
        }
        return fixture.dispatch(frame);
      },
    });
    const first = bounded.describe();
    await transportEntered.promise;
    await expectProtocolRejection(bounded.describe(), "broker_capacity");
    releaseTransport.resolve();
    await expect(first).resolves.toMatchObject({
      brokerInstanceId: BROKER_INSTANCE_ID,
    });

    const secret = "transport-secret-that-must-not-escape";
    const normalized = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      requestId: requestIds(),
      transport: async () => {
        throw new Error(secret);
      },
    });
    try {
      await normalized.describe();
      throw new Error("Expected the transport to fail.");
    } catch (error) {
      expect(error).toMatchObject({ code: "broker_unavailable" });
      expect(String(error)).not.toContain(secret);
    }
  });

  it("aborts and closes a timed-out mutation, zeroizes its late response, and requires reconciliation", async () => {
    const fixture = brokerFixture();
    const releaseLateMutation = deferred<void>();
    const lateMutationFinished = deferred<void>();
    let mutationRequests = 0;
    let mutationSignal: AbortSignal | undefined;
    let lateResponse: Uint8Array | undefined;
    const closeReasons: string[] = [];
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      verifyEmptyProof: (proof) =>
        proof.brokerProof === testBrokerProof(proof.proofPayloadHash),
      transportTimeoutMs: 5,
      requestId: requestIds(),
      closeTransport: (reason) => {
        closeReasons.push(reason);
      },
      transport: async (frame, context) => {
        const owned = Uint8Array.from(frame);
        const request = decodeWindowsBrokerRequest(owned);
        if (request.method === "broker.describe") {
          try {
            return await fixture.dispatch(owned);
          } finally {
            owned.fill(0);
          }
        }
        mutationRequests += 1;
        mutationSignal = context.signal;
        await releaseLateMutation.promise;
        try {
          lateResponse = await fixture.dispatch(owned);
          return lateResponse;
        } finally {
          owned.fill(0);
          lateMutationFinished.resolve();
        }
      },
    });

    await expectProtocolRejection(
      client.prepareAndBind(prepareInput()),
      "broker_timeout",
    );
    expect(mutationSignal?.aborted).toBe(true);
    expect(closeReasons).toEqual(["timeout"]);
    expect(client.reconciliationRequired).toBe(true);
    await expectProtocolRejection(
      client.prepareAndBind({
        ...prepareInput(),
        operationId: "retry-before-reconciliation",
      }),
      "broker_reconciliation_required",
    );
    expect(mutationRequests).toBe(1);

    releaseLateMutation.resolve();
    await lateMutationFinished.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
    expect(lateResponse?.every((value) => value === 0)).toBe(true);
  });

  it("zeroizes client-owned request and response capability buffers", async () => {
    const fixture = brokerFixture();
    let requestFrame: Uint8Array | undefined;
    let responseFrame: Uint8Array | undefined;
    const client = new WindowsBrokerProtocolClient({
      expectedBuildId: BUILD_ID,
      syntheticTestAuthority: fixture.authority,
      requestId: requestIds(),
      transport: async (frame) => {
        requestFrame = frame;
        responseFrame = await fixture.dispatch(frame);
        return responseFrame;
      },
    });

    await client.describe();
    expect(requestFrame).toBeDefined();
    expect(responseFrame).toBeDefined();
    expect(requestFrame?.every((value) => value === 0)).toBe(true);
    expect(responseFrame?.every((value) => value === 0)).toBe(true);
  });
});

describe("Fake Windows Runtime controller state machine", () => {
  it("prepares one suspended controller and replays exact prepare commands", async () => {
    const fixture = brokerFixture();
    const input = prepareInput();

    const first = await fixture.client.prepareAndBind(input);
    const exactReplay = await fixture.client.prepareAndBind(input);
    const semanticReplay = await fixture.client.prepareAndBind({
      ...input,
      operationId: "prepare-operation-2",
    });

    expect(first).toMatchObject({
      armNonce: ARM_NONCE,
      replayed: false,
      controller: {
        controllerId: CONTROLLER_ID,
        brokerInstanceId: BROKER_INSTANCE_ID,
        buildId: BUILD_ID,
        bundleHash: BUNDLE_HASH,
        launchIdentityHash: LAUNCH_IDENTITY_HASH,
        rootPid: 4242,
        rootCreationTime: ROOT_CREATED_AT,
        state: "armed-suspended",
        controllerVersion: 1,
      },
    });
    expect(exactReplay).toMatchObject({
      controller: first.controller,
      armNonce: ARM_NONCE,
      replayed: true,
    });
    expect(semanticReplay).toMatchObject({
      controller: first.controller,
      armNonce: ARM_NONCE,
      replayed: true,
    });
    expect(fixture.broker.syntheticSpawnCount).toBe(1);

    await expectProtocolRejection(
      fixture.client.prepareAndBind({
        ...input,
        bundleHash: OTHER_BUNDLE_HASH,
      }),
      "controller_conflict",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
  });

  it("keeps the root suspended when proof provenance or durable validation fails", async () => {
    const fixture = brokerFixture();
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const proof = armProof(prepared);

    await expectProtocolRejection(
      fixture.client.resume({
        operationId: "resume-bad-bundle",
        controllerId: prepared.controller.controllerId,
        armNonce: prepared.armNonce,
        durableArmProof: {
          ...proof,
          bundleHash: OTHER_BUNDLE_HASH,
        },
      }),
      "arm_proof_invalid",
    );
    expect(fixture.broker.syntheticResumeCount).toBe(0);

    const rejecting = brokerFixture({ validateArmProof: false });
    const rejectingPrepared = await rejecting.client.prepareAndBind(
      prepareInput(),
    );
    await expectProtocolRejection(
      rejecting.client.resume({
        operationId: "resume-undurable",
        controllerId: rejectingPrepared.controller.controllerId,
        armNonce: rejectingPrepared.armNonce,
        durableArmProof: armProof(rejectingPrepared),
      }),
      "arm_proof_invalid",
    );
    expect(rejecting.broker.syntheticResumeCount).toBe(0);
  });

  it("resumes exactly once only after the exact durable arm proof", async () => {
    const fixture = brokerFixture();
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const params = {
      operationId: "resume-operation-1",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    };

    const first = await fixture.client.resume(params);
    const exactReplay = await fixture.client.resume(params);
    const semanticReplay = await fixture.client.resume({
      ...params,
      operationId: "resume-operation-2",
    });

    expect(first).toMatchObject({
      controller: { state: "running", controllerVersion: 2 },
      activeProcessCount: 1,
      processIds: [4242],
      replayed: false,
    });
    expect(exactReplay.replayed).toBe(true);
    expect(semanticReplay.replayed).toBe(true);
    expect(fixture.broker.syntheticResumeCount).toBe(1);

    await expectProtocolRejection(
      fixture.client.resume({
        ...params,
        operationId: "resume-operation-3",
        armNonce: "z".repeat(43),
      }),
      "controller_state_invalid",
    );
    expect(fixture.broker.syntheticResumeCount).toBe(1);
  });

  it("terminates once and returns a stable fake empty proof", async () => {
    const fixture = brokerFixture();
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const resumed = await fixture.client.resume({
      operationId: "resume-before-terminate",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });
    const preTerminateQuery = queryParams(
      resumed,
      "query-before-terminate",
    );
    const running = await fixture.client.queryEmpty(preTerminateQuery);
    const terminate = terminateParams(resumed, "terminate-operation-1");

    const first = await fixture.client.terminate(terminate);
    const exactReplay = await fixture.client.terminate(terminate);
    const semanticReplay = await fixture.client.terminate({
      ...terminate,
      operationId: "terminate-operation-2",
    });
    const cachedQuery = await fixture.client.queryEmpty(preTerminateQuery);
    const emptyQuery = await fixture.client.queryEmpty(
      queryParams(first, "query-after-terminate"),
    );

    expect(running.controller.state).toBe("running");
    expect(first).toMatchObject({
      controller: { state: "empty", controllerVersion: 4 },
      activeProcessCount: 0,
      processIds: [],
      emptyProof: {
        proofKind: "fake-controller-empty-v1",
        controllerId: prepared.controller.controllerId,
        ownerAuthorityRevoked: true,
        activeProcessCount: 0,
        processIds: [],
      },
      replayed: false,
    });
    expect(
      windowsBrokerEmptyProofSchema.safeParse(first.emptyProof).success,
    ).toBe(true);
    expect(exactReplay).toMatchObject({
      emptyProof: first.emptyProof,
      replayed: true,
    });
    expect(semanticReplay).toMatchObject({
      emptyProof: first.emptyProof,
      replayed: true,
    });
    expect(cachedQuery.controller.state).toBe("running");
    expect(cachedQuery.replayed).toBe(true);
    expect(emptyQuery.controller.state).toBe("empty");
    expect(emptyQuery.emptyProof).toEqual(first.emptyProof);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("requires an exact durable recovery claim and revokes the prior owner", async () => {
    const fixture = brokerFixture();
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const claim = recoveryClaim(prepared);

    await expectProtocolRejection(
      fixture.client.recoverRevoke({
        operationId: "recover-invalid-owner-time",
        controllerId: prepared.controller.controllerId,
        recoveryClaim: {
          ...claim,
          priorOwnerHostCreationTime: "2026-07-21T00:59:59.000Z",
        },
      }),
      "recovery_claim_invalid",
    );
    expect(fixture.broker.syntheticTerminationCount).toBe(0);

    const params = {
      operationId: "recover-operation-1",
      controllerId: prepared.controller.controllerId,
      recoveryClaim: claim,
    };
    const first = await fixture.client.recoverRevoke(params);
    const exactReplay = await fixture.client.recoverRevoke(params);
    const semanticReplay = await fixture.client.recoverRevoke({
      ...params,
      operationId: "recover-operation-2",
    });

    expect(first).toMatchObject({
      controller: { state: "empty" },
      activeProcessCount: 0,
      emptyProof: {
        recoveryOwnerId: claim.recoveryOwnerId,
        recoveryEpoch: claim.recoveryEpoch,
        ownerAuthorityRevoked: true,
      },
      replayed: false,
    });
    expect(exactReplay.replayed).toBe(true);
    expect(semanticReplay.replayed).toBe(true);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);

    await expectProtocolRejection(
      fixture.client.terminate(
        terminateParams(prepared, "old-owner-terminate-after-recovery"),
      ),
      "controller_conflict",
    );
    await expectProtocolRejection(
      fixture.client.resume({
        operationId: "old-owner-resume-after-recovery",
        controllerId: prepared.controller.controllerId,
        armNonce: prepared.armNonce,
        durableArmProof: armProof(prepared),
      }),
      "controller_state_invalid",
    );
    expect(fixture.broker.syntheticResumeCount).toBe(0);
  });

  it("serializes concurrent resume commands and performs one transition", async () => {
    const verifierEntered = deferred<void>();
    const releaseVerifier = deferred<void>();
    const fixture = brokerFixture({
      verifyDurableArmProof: async () => {
        verifierEntered.resolve();
        await releaseVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const base = {
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    };

    const firstPromise = fixture.client.resume({
      ...base,
      operationId: "race-resume-1",
    });
    await verifierEntered.promise;
    const secondPromise = fixture.client.resume({
      ...base,
      operationId: "race-resume-2",
    });
    releaseVerifier.resolve();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toMatchObject({
      controller: { state: "running", controllerVersion: 2 },
      replayed: false,
    });
    expect(second).toMatchObject({
      controller: { state: "running", controllerVersion: 2 },
      replayed: true,
    });
    expect(fixture.broker.syntheticResumeCount).toBe(1);
  });

  it("times out a fake durable verifier and releases its command reservation", async () => {
    const releaseLateVerifier = deferred<void>();
    let verifierSignal: AbortSignal | undefined;
    const fixture = brokerFixture({
      verifierTimeoutMs: 5,
      verifyDurableArmProof: async (_proof, context) => {
        verifierSignal = context.signal;
        await releaseLateVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());

    await expectProtocolRejection(
      fixture.client.resume({
        operationId: "timed-out-durable-verifier",
        controllerId: prepared.controller.controllerId,
        armNonce: prepared.armNonce,
        durableArmProof: armProof(prepared),
      }),
      "arm_proof_invalid",
    );
    expect(verifierSignal?.aborted).toBe(true);
    expect(fixture.broker.syntheticResumeCount).toBe(0);
    expect(fixture.broker.retainedArmNonceReferenceCountForTest).toBe(2);
    releaseLateVerifier.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.broker.syntheticResumeCount).toBe(0);
  });

  it("bounds fake broker in-flight work while a verifier is pending", async () => {
    const verifierEntered = deferred<void>();
    const releaseVerifier = deferred<void>();
    const fixture = brokerFixture({
      maxInFlight: 1,
      verifyDurableArmProof: async () => {
        verifierEntered.resolve();
        await releaseVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const resume = fixture.client.resume({
      operationId: "bounded-fake-inflight-resume",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });
    await verifierEntered.promise;

    await expectProtocolRejection(
      fixture.client.describe(),
      "broker_capacity",
    );
    releaseVerifier.resolve();
    await expect(resume).resolves.toMatchObject({
      controller: { state: "running" },
    });
  });

  it("orders resume before a queued terminate without exposing an intermediate race", async () => {
    const verifierEntered = deferred<void>();
    const releaseVerifier = deferred<void>();
    const fixture = brokerFixture({
      verifyDurableArmProof: async () => {
        verifierEntered.resolve();
        await releaseVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const resumePromise = fixture.client.resume({
      operationId: "race-resume-before-terminate",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });
    await verifierEntered.promise;
    const terminatePromise = fixture.client.terminate({
      ...terminateParams(prepared, "race-terminate-after-resume"),
      expectedControllerVersion: 2,
    });
    releaseVerifier.resolve();

    const [running, empty] = await Promise.all([
      resumePromise,
      terminatePromise,
    ]);
    expect(running.controller).toMatchObject({
      state: "running",
      controllerVersion: 2,
    });
    expect(empty.controller).toMatchObject({
      state: "empty",
      controllerVersion: 4,
    });
    expect(fixture.broker.syntheticResumeCount).toBe(1);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("orders resume before queued recovery and rejects no valid fence", async () => {
    const verifierEntered = deferred<void>();
    const releaseVerifier = deferred<void>();
    const fixture = brokerFixture({
      verifyDurableArmProof: async () => {
        verifierEntered.resolve();
        await releaseVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const resumePromise = fixture.client.resume({
      operationId: "race-resume-before-recovery",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });
    await verifierEntered.promise;
    const claim = {
      ...recoveryClaim(prepared),
      priorControllerVersion: 2,
    };
    const recoveryPromise = fixture.client.recoverRevoke({
      operationId: "race-recovery-after-resume",
      controllerId: prepared.controller.controllerId,
      recoveryClaim: claim,
    });
    releaseVerifier.resolve();

    const [running, empty] = await Promise.all([
      resumePromise,
      recoveryPromise,
    ]);
    expect(running.controller.state).toBe("running");
    expect(empty.controller).toMatchObject({
      state: "empty",
      controllerVersion: 4,
    });
    expect(empty.emptyProof?.recoveryClaimHash).toBe(payloadHash(claim));
    expect(fixture.broker.syntheticResumeCount).toBe(1);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("serializes concurrent recoveries and revokes authority once", async () => {
    const verifierEntered = deferred<void>();
    const releaseVerifier = deferred<void>();
    const fixture = brokerFixture({
      verifyRecoveryClaim: async () => {
        verifierEntered.resolve();
        await releaseVerifier.promise;
        return true;
      },
    });
    const prepared = await fixture.client.prepareAndBind(prepareInput());
    const claim = recoveryClaim(prepared);
    const firstPromise = fixture.client.recoverRevoke({
      operationId: "race-recovery-1",
      controllerId: prepared.controller.controllerId,
      recoveryClaim: claim,
    });
    await verifierEntered.promise;
    const secondPromise = fixture.client.recoverRevoke({
      operationId: "race-recovery-2",
      controllerId: prepared.controller.controllerId,
      recoveryClaim: claim,
    });
    releaseVerifier.resolve();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(first.emptyProof).toEqual(second.emptyProof);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
  });

  it("bounds controller capacity before another synthetic spawn", async () => {
    let controllerSequence = 0;
    const fixture = brokerFixture({
      maxControllers: 1,
      controllerId: () =>
        `controller_${String(++controllerSequence).padStart(40, "0")}`,
    });
    await fixture.client.prepareAndBind(prepareInput());

    await expectProtocolRejection(
      fixture.client.prepareAndBind({
        ...prepareInput(),
        operationId: "prepare-second-controller",
        sessionId: "runtime-session-2",
      }),
      "broker_capacity",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
  });

  it("reserves command capacity before verifier or controller side effects", async () => {
    let verifierCalls = 0;
    const fixture = brokerFixture({
      maxCommands: 1,
      verifyDurableArmProof: () => {
        verifierCalls += 1;
        return true;
      },
    });
    const input = prepareInput();
    const prepared = await fixture.client.prepareAndBind(input);

    await expectProtocolRejection(
      fixture.client.resume({
        operationId: "capacity-blocked-resume",
        controllerId: prepared.controller.controllerId,
        armNonce: prepared.armNonce,
        durableArmProof: armProof(prepared),
      }),
      "broker_capacity",
    );

    const replay = await fixture.client.prepareAndBind(input);
    expect(replay).toMatchObject({
      controller: { state: "armed-suspended", controllerVersion: 1 },
      armNonce: ARM_NONCE,
      replayed: true,
    });
    expect(verifierCalls).toBe(0);
    expect(fixture.broker.syntheticResumeCount).toBe(0);
  });

  it("purges nonce-bearing command and launch replay values after resume", async () => {
    const fixture = brokerFixture();
    const input = prepareInput();
    const prepared = await fixture.client.prepareAndBind(input);
    expect(fixture.broker.retainedArmNonceReferenceCountForTest).toBe(2);

    await fixture.client.resume({
      operationId: "resume-before-nonce-purge",
      controllerId: prepared.controller.controllerId,
      armNonce: prepared.armNonce,
      durableArmProof: armProof(prepared),
    });

    expect(fixture.broker.retainedArmNonceReferenceCountForTest).toBe(0);
    await expectProtocolRejection(
      fixture.client.prepareAndBind(input),
      "controller_state_invalid",
    );
    await expectProtocolRejection(
      fixture.client.prepareAndBind({
        ...input,
        operationId: "prepare-after-nonce-purge",
      }),
      "controller_state_invalid",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
  });

  it("safely retires an empty fake controller while retaining a bounded launch tombstone", async () => {
    const fixture = brokerFixture({ maxControllers: 1 });
    const input = prepareInput();
    const prepared = await fixture.client.prepareAndBind(input);
    const empty = await fixture.client.terminate(
      terminateParams(prepared, "terminate-before-safe-retirement"),
    );
    expect(empty.emptyProof).toBeDefined();
    expect(fixture.broker.retainedControllerCountForTest).toBe(1);
    expect(fixture.broker.retainedLaunchTombstoneCountForTest).toBe(1);

    expect(
      fixture.broker.retireEmptyController({
        ...empty.emptyProof!,
        brokerProof: "x".repeat(64),
      }),
    ).toBe(false);
    expect(
      fixture.broker.retireEmptyController(empty.emptyProof!),
    ).toBe(true);
    expect(fixture.broker.retainedControllerCountForTest).toBe(0);
    expect(fixture.broker.retainedCommandCountForTest).toBe(0);
    expect(fixture.broker.retainedLaunchTombstoneCountForTest).toBe(1);

    await expectProtocolRejection(
      fixture.client.prepareAndBind({
        ...input,
        operationId: "same-generation-after-safe-retirement",
      }),
      "controller_state_invalid",
    );
    await expectProtocolRejection(
      fixture.client.prepareAndBind({
        ...input,
        operationId: "new-generation-after-safe-retirement",
        sessionId: "runtime-session-2",
      }),
      "broker_capacity",
    );
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
  });
});

function brokerFixture(options: {
  enabled?: boolean;
  validateArmProof?: boolean;
  validateRecoveryClaim?: boolean;
  validateEmptyProof?: boolean;
  maxControllers?: number;
  maxCommands?: number;
  maxInFlight?: number;
  verifierTimeoutMs?: number;
  controllerId?: () => string;
  verifyDurableArmProof?: (
    proof: WindowsBrokerDurableArmProof,
    context: { readonly signal: AbortSignal },
  ) => boolean | Promise<boolean>;
  verifyRecoveryClaim?: (
    claim: WindowsBrokerRecoveryClaim,
    context: { readonly signal: AbortSignal },
  ) => boolean | Promise<boolean>;
} = {}) {
  const harness = FakeWindowsRuntimeBroker.createTestHarness({
    buildId: BUILD_ID,
    brokerInstanceId: BROKER_INSTANCE_ID,
    enabled: options.enabled,
    clock: sequenceClock(
      ROOT_CREATED_AT,
      EMPTY_ISSUED_AT,
      "2026-07-21T01:00:05.000Z",
    ),
    nextProcessId: () => 4242,
    controllerId: options.controllerId ?? (() => CONTROLLER_ID),
    nonce: () => ARM_NONCE,
    maxControllers: options.maxControllers,
    maxCommands: options.maxCommands,
    maxInFlight: options.maxInFlight,
    verifierTimeoutMs: options.verifierTimeoutMs,
    verifyDurableArmProof:
      options.verifyDurableArmProof ??
      ((proof) =>
        options.validateArmProof !== false &&
        proof.durableReceiptHash === DURABLE_ARM_RECEIPT_HASH),
    verifyRecoveryClaim:
      options.verifyRecoveryClaim ??
      ((claim) =>
        options.validateRecoveryClaim !== false &&
        claim.durableClaimHash === DURABLE_RECOVERY_CLAIM_HASH),
    signEmptyProof: (proofPayloadHash) =>
      testBrokerProof(proofPayloadHash),
  }, TEST_RUNTIME_GATE);
  const client = new WindowsBrokerProtocolClient({
    transport: harness.transport,
    expectedBuildId: BUILD_ID,
    syntheticTestAuthority: harness.authority,
    verifyEmptyProof: (proof) =>
      options.validateEmptyProof !== false &&
      proof.brokerProof === testBrokerProof(proof.proofPayloadHash),
    requestId: requestIds(),
  });
  return { ...harness, client };
}

function prepareInput(): WindowsBrokerPrepareInput {
  return {
    operationId: "prepare-operation-1",
    sessionId: "runtime-session-1",
    generation: 1,
    bundleId: "codex-bundle-1",
    bundleHash: BUNDLE_HASH,
    launchIdentityHash: LAUNCH_IDENTITY_HASH,
    ownerHostId: "host-owner-1",
    ownerHostCreationTime: OWNER_CREATED_AT,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 7,
    effectiveSandbox: "read-only",
  };
}

function armProof(
  prepared: WindowsBrokerPrepareResult,
): WindowsBrokerDurableArmProof {
  return {
    schemaVersion: 1,
    controllerId: prepared.controller.controllerId,
    brokerInstanceId: prepared.controller.brokerInstanceId,
    buildId: prepared.controller.buildId,
    sessionId: prepared.controller.sessionId,
    generation: prepared.controller.generation,
    bundleId: prepared.controller.bundleId,
    bundleHash: prepared.controller.bundleHash,
    launchIdentityHash: prepared.controller.launchIdentityHash,
    rootPid: prepared.controller.rootPid,
    rootCreationTime: prepared.controller.rootCreationTime,
    ownerHostId: prepared.controller.ownerHostId,
    ownerHostCreationTime: prepared.controller.ownerHostCreationTime,
    schedulerLeaseName: prepared.controller.schedulerLeaseName,
    schedulerEpoch: prepared.controller.schedulerEpoch,
    preparedControllerVersion: prepared.controller.controllerVersion,
    armNonceHash: sha256(prepared.armNonce),
    durableReceiptHash: DURABLE_ARM_RECEIPT_HASH,
    committedAt: COMMITTED_AT,
  };
}

function recoveryClaim(
  prepared: WindowsBrokerPrepareResult,
): WindowsBrokerRecoveryClaim {
  return {
    schemaVersion: 1,
    controllerId: prepared.controller.controllerId,
    brokerInstanceId: prepared.controller.brokerInstanceId,
    buildId: prepared.controller.buildId,
    sessionId: prepared.controller.sessionId,
    generation: prepared.controller.generation,
    bundleId: prepared.controller.bundleId,
    bundleHash: prepared.controller.bundleHash,
    launchIdentityHash: prepared.controller.launchIdentityHash,
    rootPid: prepared.controller.rootPid,
    rootCreationTime: prepared.controller.rootCreationTime,
    priorOwnerHostId: prepared.controller.ownerHostId,
    priorOwnerHostCreationTime: prepared.controller.ownerHostCreationTime,
    priorSchedulerLeaseName: prepared.controller.schedulerLeaseName,
    priorSchedulerEpoch: prepared.controller.schedulerEpoch,
    priorControllerVersion: prepared.controller.controllerVersion,
    recoveryOwnerId: "host-recovery-2",
    recoveryOwnerCreationTime: RECOVERY_OWNER_CREATED_AT,
    recoveryEpoch: prepared.controller.schedulerEpoch + 1,
    recoveryNonce: RECOVERY_NONCE,
    durableClaimHash: DURABLE_RECOVERY_CLAIM_HASH,
    claimedAt: RECOVERY_OWNER_CREATED_AT,
  };
}

function terminateParams(
  prepared: { controller: WindowsBrokerController },
  operationId: string,
): WindowsBrokerTerminateParams {
  return {
    operationId,
    controllerId: prepared.controller.controllerId,
    brokerInstanceId: prepared.controller.brokerInstanceId,
    buildId: prepared.controller.buildId,
    sessionId: prepared.controller.sessionId,
    generation: prepared.controller.generation,
    bundleId: prepared.controller.bundleId,
    bundleHash: prepared.controller.bundleHash,
    launchIdentityHash: prepared.controller.launchIdentityHash,
    rootPid: prepared.controller.rootPid,
    rootCreationTime: prepared.controller.rootCreationTime,
    ownerHostId: prepared.controller.ownerHostId,
    ownerHostCreationTime: prepared.controller.ownerHostCreationTime,
    schedulerLeaseName: prepared.controller.schedulerLeaseName,
    schedulerEpoch: prepared.controller.schedulerEpoch,
    expectedControllerVersion: prepared.controller.controllerVersion,
    reason: "cancel",
  };
}

function queryParams(
  prepared: { controller: WindowsBrokerController },
  operationId: string,
) {
  return {
    operationId,
    controllerId: prepared.controller.controllerId,
    brokerInstanceId: prepared.controller.brokerInstanceId,
    buildId: prepared.controller.buildId,
    sessionId: prepared.controller.sessionId,
    generation: prepared.controller.generation,
    bundleId: prepared.controller.bundleId,
    bundleHash: prepared.controller.bundleHash,
    launchIdentityHash: prepared.controller.launchIdentityHash,
    rootPid: prepared.controller.rootPid,
    rootCreationTime: prepared.controller.rootCreationTime,
    ownerHostId: prepared.controller.ownerHostId,
    ownerHostCreationTime: prepared.controller.ownerHostCreationTime,
    schedulerLeaseName: prepared.controller.schedulerLeaseName,
    schedulerEpoch: prepared.controller.schedulerEpoch,
    expectedControllerVersion: prepared.controller.controllerVersion,
  };
}

function describeRequest() {
  return {
    protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
    abi: WINDOWS_RUNTIME_BROKER_ABI,
    requestId: "describe-request-1",
    method: "broker.describe" as const,
    params: {},
  };
}

function descriptor() {
  return {
    protocolVersion: WINDOWS_RUNTIME_BROKER_PROTOCOL_VERSION,
    abi: WINDOWS_RUNTIME_BROKER_ABI,
    implementationKind: "fake",
    status: "ready",
    brokerInstanceId: BROKER_INSTANCE_ID,
    buildId: BUILD_ID,
    authenticatedChannelBindingHash: null,
    maxFrameBytes: WINDOWS_RUNTIME_BROKER_MAX_FRAME_BYTES,
    productionCapabilities: {
      authenticatedHostChannel: "disabled",
      pinnedBundle: "disabled",
      durableControllerJournal: "disabled",
      currentFenceAttestation: "disabled",
      crashTakeover: "disabled",
    },
  };
}

function nativeReadyDescriptor() {
  return {
    ...descriptor(),
    implementationKind: "native" as const,
    authenticatedChannelBindingHash:
      AUTHENTICATED_CHANNEL_BINDING_HASH,
    productionCapabilities: {
      authenticatedHostChannel: "authenticated-local-v1" as const,
      pinnedBundle: "pinned-bundle-v1" as const,
      durableControllerJournal: "durable-controller-journal-v1" as const,
      currentFenceAttestation: "current-fence-attestation-v1" as const,
      crashTakeover: "crash-takeover-v1" as const,
    },
  };
}

function controllerProjection(
  state: "armed-suspended" | "running" | "terminating" | "empty",
  controllerVersion: number,
) {
  return {
    schemaVersion: 1,
    controllerId: CONTROLLER_ID,
    brokerInstanceId: BROKER_INSTANCE_ID,
    buildId: BUILD_ID,
    sessionId: "runtime-session-1",
    generation: 1,
    bundleId: "codex-bundle-1",
    bundleHash: BUNDLE_HASH,
    launchIdentityHash: LAUNCH_IDENTITY_HASH,
    ownerHostId: "host-owner-1",
    ownerHostCreationTime: OWNER_CREATED_AT,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 7,
    rootPid: 4242,
    rootCreationTime: ROOT_CREATED_AT,
    state,
    controllerVersion,
  };
}

function emptyProofPayload() {
  return {
    schemaVersion: 1,
    proofKind: "fake-controller-empty-v1",
    controllerId: CONTROLLER_ID,
    brokerInstanceId: BROKER_INSTANCE_ID,
    buildId: BUILD_ID,
    bundleHash: BUNDLE_HASH,
    launchIdentityHash: LAUNCH_IDENTITY_HASH,
    sessionId: "runtime-session-1",
    generation: 1,
    originalOwnerHostId: "host-owner-1",
    originalOwnerHostCreationTime: OWNER_CREATED_AT,
    originalSchedulerLeaseName: "scheduler",
    originalSchedulerEpoch: 7,
    rootPid: 4242,
    rootCreationTime: ROOT_CREATED_AT,
    controllerVersion: 3,
    ownerAuthorityRevoked: true,
    activeProcessCount: 0,
    processIds: [],
    recoveryClaimHash: null,
    issuedAt: EMPTY_ISSUED_AT,
  };
}

function requestIds(): () => string {
  let sequence = 0;
  return () => `broker-request-${++sequence}`;
}

function sequenceClock(...values: string[]): () => string {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function jsonFrame(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function testBrokerProof(proofPayloadHash: string): string {
  return sha256(`${TEST_BROKER_PROOF_KEY}:${proofPayloadHash}`);
}

function expectProtocolCode(
  operation: () => unknown,
  code: string,
): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(WindowsBrokerProtocolError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`Expected Windows Broker protocol error '${code}'.`);
}

async function expectProtocolRejection(
  operation: Promise<unknown>,
  code: string,
): Promise<void> {
  await expect(operation).rejects.toMatchObject({
    name: "WindowsBrokerProtocolError",
    code,
  });
}
