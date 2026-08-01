import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const DEVICE_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-07-29T08:00:00.000Z";

test("remote access settings stay responsive and revoke through the exact local confirmation flow", async ({
  page,
}) => {
  let revoked = false;
  let revokePayload: Record<string, unknown> | undefined;

  await page.route(/\/api\/remote-access\/devices$/, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        remoteAccess: {
          schemaVersion: 1,
          activation: {
            state: "loopback_ready",
            reasonCode: "remote_bind_disabled",
            remoteBindEnabled: false,
          },
          devices: [
            {
              version: revoked ? 2 : 1,
              device: {
                schemaVersion: 1,
                id: DEVICE_ID,
                displayName: "Jinu phone",
                platform: "android",
                status: revoked ? "revoked" : "active",
                capabilities: ["inbox:read", "runs:read", "approval:r1"],
                createdAt: CREATED_AT,
                lastSeenAt: CREATED_AT,
                ...(revoked ? { revokedAt: CREATED_AT } : {}),
              },
            },
          ],
        },
      }),
      headers: { "cache-control": "no-store" },
    });
  });
  await page.route(
    new RegExp(`/api/remote-access/devices/${DEVICE_ID}/sessions$`),
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          remoteAccess: {
            schemaVersion: 1,
            deviceId: DEVICE_ID,
            sessions: [
              {
                schemaVersion: 1,
                id: SESSION_ID,
                deviceId: DEVICE_ID,
                status: revoked ? "revoked" : "active",
                capabilities: ["inbox:read"],
                issuedAt: CREATED_AT,
                lastSeenAt: CREATED_AT,
                idleExpiresAt: "2026-07-29T08:15:00.000Z",
                absoluteExpiresAt: "2026-07-29T16:00:00.000Z",
                ...(revoked ? { revokedAt: CREATED_AT } : {}),
              },
            ],
          },
        }),
      });
    },
  );
  await page.route(
    new RegExp(`/api/remote-access/devices/${DEVICE_ID}/revoke$`),
    async (route) => {
      revokePayload = route.request().postDataJSON() as Record<string, unknown>;
      revoked = true;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          remoteAccess: {
            schemaVersion: 1,
            device: {
              schemaVersion: 1,
              id: DEVICE_ID,
              displayName: "Jinu phone",
              platform: "android",
              status: "revoked",
              capabilities: [],
              createdAt: CREATED_AT,
              revokedAt: CREATED_AT,
            },
          },
        }),
      });
    },
  );

  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /원격 접속/ })
    .click();

  await expect(
    page.getByRole("heading", { name: "원격 장치 및 세션" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "이 브라우저 연결" }),
  ).toBeEnabled();
  await expect(page.getByText("Loopback 준비")).toBeVisible();
  await expect(page.getByText("동일 PC · same-origin")).toBeVisible();
  await expect(page.getByText("Jinu phone").first()).toBeVisible();
  await expect(page.getByText("활성 세션").locator("..")).toContainText("1개");

  const overflow = await page.evaluate(() => ({
    viewport: window.innerWidth,
    body: document.body.scrollWidth,
    shell: document.querySelector<HTMLElement>(".settings-shell")?.scrollWidth,
  }));
  expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
  expect(overflow.shell).toBeLessThanOrEqual(overflow.viewport);

  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(
    accessibility.violations.filter(
      (violation) =>
        violation.impact === "critical" || violation.impact === "serious",
    ),
  ).toEqual([]);

  await page.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(page.getByText("이 장치를 즉시 폐기할까요?")).toBeVisible();
  await page
    .getByRole("button", { name: "장치 및 세션 폐기" })
    .click();
  await expect(page.getByText("Jinu phone 장치와 활성 세션을 폐기했습니다.")).toBeVisible();
  await expect(page.getByText("폐기됨").first()).toBeVisible();

  expect(revokePayload).toMatchObject({
    expectedVersion: 1,
    confirmation: "revoke-device",
  });
  expect(revokePayload?.operationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  expect(revokePayload?.requestedAt).toEqual(expect.any(String));
});

test("browser passkey ceremony registers, authenticates and rotates without exposing bearer data", async ({
  page,
}) => {
  const credentialId = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "mock", challenge: "browser-only" }),
  );
  const authenticatorData = new Uint8Array(37).fill(7);
  const signature = new Uint8Array(64).fill(9);
  await page.addInitScript(
    ({ rawId, client, authenticator, signed }) => {
      const buffer = (values: number[]) => Uint8Array.from(values).buffer;
      class MockAttestationResponse {
        clientDataJSON = buffer(client);
        getAuthenticatorData() {
          return buffer(authenticator);
        }
      }
      class MockAssertionResponse {
        clientDataJSON = buffer(client);
        authenticatorData = buffer(authenticator);
        signature = buffer(signed);
      }
      class MockPublicKeyCredential {
        rawId = buffer(rawId);
        response: MockAttestationResponse | MockAssertionResponse;
        constructor(kind: "create" | "get") {
          this.response =
            kind === "create"
              ? new MockAttestationResponse()
              : new MockAssertionResponse();
        }
      }
      Object.defineProperties(globalThis, {
        PublicKeyCredential: {
          configurable: true,
          value: MockPublicKeyCredential,
        },
        AuthenticatorAttestationResponse: {
          configurable: true,
          value: MockAttestationResponse,
        },
        AuthenticatorAssertionResponse: {
          configurable: true,
          value: MockAssertionResponse,
        },
      });
      Object.defineProperty(navigator, "credentials", {
        configurable: true,
        value: {
          create: async () => new MockPublicKeyCredential("create"),
          get: async () => new MockPublicKeyCredential("get"),
        },
      });
    },
    {
      rawId: [...credentialId],
      client: [...clientData],
      authenticator: [...authenticatorData],
      signed: [...signature],
    },
  );

  let paired = false;
  let pairingPayload: Record<string, unknown> | undefined;
  let authenticationPayload: Record<string, unknown> | undefined;
  let rotationCsrf: string | null = null;
  let sessionInspectSawBearer = false;
  const binaryA = Buffer.alloc(32, 0x11).toString("base64url");
  const binaryB = Buffer.alloc(32, 0x22).toString("base64url");
  const publicDevice = {
    schemaVersion: 1,
    id: DEVICE_ID,
    displayName: "Mock browser",
    platform: "desktop",
    status: "active",
    capabilities: ["inbox:read", "approval:r1"],
    createdAt: CREATED_AT,
  };

  await page.route(/\/api\/remote-access\/devices$/, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        remoteAccess: {
          schemaVersion: 1,
          activation: {
            state: "loopback_ready",
            reasonCode: "remote_bind_disabled",
            remoteBindEnabled: false,
          },
          devices: paired ? [{ version: 1, device: publicDevice }] : [],
        },
      }),
    });
  });
  await page.route(/\/api\/remote-access\/pairing\/options$/, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        pairing: {
          schemaVersion: 1,
          challengeId: "30000000-0000-4000-8000-000000000001",
          pairingSecret: binaryA,
          expiresAt: "2026-07-30T00:05:00.000Z",
          publicKey: {
            challenge: binaryB,
            rp: { id: "localhost", name: "Ari" },
            user: {
              id: binaryA,
              name: "ari-owner",
              displayName: "Ari owner",
            },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            timeout: 300_000,
            attestation: "none",
            authenticatorSelection: {
              residentKey: "preferred",
              userVerification: "required",
            },
          },
        },
      }),
    }),
  );
  await page.route(/\/api\/remote-access\/pairing\/complete$/, async (route) => {
    pairingPayload = route.request().postDataJSON() as Record<string, unknown>;
    paired = true;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ pairing: { schemaVersion: 1, device: publicDevice } }),
    });
  });
  await page.route(new RegExp(`/api/remote-access/devices/${DEVICE_ID}/sessions$`), (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        remoteAccess: { schemaVersion: 1, deviceId: DEVICE_ID, sessions: [] },
      }),
    }),
  );
  await page.route(/\/api\/remote\/auth\/options$/, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        authentication: {
          schemaVersion: 1,
          challengeId: "30000000-0000-4000-8000-000000000002",
          expiresAt: "2026-07-30T00:05:00.000Z",
          publicKey: {
            challenge: binaryA,
            rpId: "localhost",
            timeout: 300_000,
            userVerification: "required",
          },
        },
      }),
    }),
  );
  await page.route(/\/api\/remote\/auth\/verify$/, async (route) => {
    authenticationPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      contentType: "application/json",
      headers: {
        "set-cookie": `ari_remote_csrf=${binaryB}; Path=/; SameSite=Strict`,
      },
      body: JSON.stringify({
        authentication: {
          schemaVersion: 1,
          device: publicDevice,
          session: { id: SESSION_ID, status: "active" },
        },
      }),
    });
  });
  await page.route(/\/api\/remote\/session$/, async (route) => {
    sessionInspectSawBearer = route
      .request()
      .headers()
      .cookie?.includes(`ari_remote_session=${binaryA}`) ?? false;
    await route.fulfill({
      status: sessionInspectSawBearer ? 200 : 409,
      contentType: "application/json",
      body: JSON.stringify(
        sessionInspectSawBearer
          ? {
              remoteSession: {
                schemaVersion: 1,
                device: publicDevice,
                deviceVersion: 2,
                session: { id: SESSION_ID, status: "active" },
                sessionVersion: 1,
              },
            }
          : { error: "원격 세션 로그인이 필요합니다." },
      ),
    });
  });
  await page.route(/\/api\/remote\/session\/rotate$/, async (route) => {
    rotationCsrf = route.request().headers()["x-ari-csrf"] ?? null;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        remoteSession: {
          schemaVersion: 1,
          session: { id: SESSION_ID, status: "active" },
        },
      }),
    });
  });

  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /원격 접속/ })
    .click();
  await page.getByRole("button", { name: "이 브라우저 연결" }).click();
  await expect(
    page.getByText("이 브라우저의 Passkey를 안전하게 등록했습니다."),
  ).toBeVisible();
  expect(pairingPayload).toMatchObject({
    pairingSecret: binaryA,
    credentialId: Buffer.from(credentialId).toString("base64url"),
  });
  expect(JSON.stringify(pairingPayload)).not.toContain("accessToken");

  await page.getByRole("button", { name: "Passkey 로그인 시험" }).click();
  await expect(
    page.getByText("Passkey 로그인이 확인되었습니다. 원격 포트는 여전히 닫혀 있습니다."),
  ).toBeVisible();
  expect(authenticationPayload).toMatchObject({
    credentialId: Buffer.from(credentialId).toString("base64url"),
  });
  expect(JSON.stringify(authenticationPayload)).not.toContain("pairingSecret");

  await page.context().addCookies([
    {
      name: "ari_remote_session",
      value: binaryA,
      url: new URL("/api/remote", page.url()).toString(),
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  await page.reload();
  await page
    .getByRole("navigation", { name: "설정 섹션" })
    .getByRole("button", { name: /원격 접속/ })
    .click();
  await expect(
    page.getByRole("button", { name: "세션 교체 시험" }),
  ).toBeVisible();
  expect(sessionInspectSawBearer).toBe(true);

  await page.getByRole("button", { name: "세션 교체 시험" }).click();
  await expect(
    page.getByText("세션을 교체했고 이전 토큰은 즉시 무효화되었습니다."),
  ).toBeVisible();
  expect(rotationCsrf).toBe(binaryB);
});
