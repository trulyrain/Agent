"use client";

import {
  Ban,
  CheckCircle2,
  Copy,
  Fingerprint,
  KeyRound,
  Laptop,
  LogIn,
  RefreshCw,
  RefreshCcw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type {
  PublicRemoteDevice,
  PublicRemoteSession,
} from "@/core/remote-access";

type DeviceRecord = {
  device: PublicRemoteDevice;
  version: number;
};

type DeviceInventoryResponse = {
  remoteAccess: {
    schemaVersion: 1;
    activation: {
      state: "loopback_ready" | "bounded_canary";
      reasonCode: "remote_bind_disabled" | "bounded_canary_active";
      remoteBindEnabled: boolean;
      canaryExpiresAt?: string;
    };
    devices: DeviceRecord[];
  };
};

type SessionInventoryResponse = {
  remoteAccess: {
    schemaVersion: 1;
    deviceId: string;
    sessions: PublicRemoteSession[];
  };
};

type PairingOptionsResponse = {
  pairing: {
    schemaVersion: 1;
    challengeId: string;
    pairingSecret: string;
    expiresAt: string;
    publicKey: {
      challenge: string;
      rp: { id: string; name: string };
      user: { id: string; name: string; displayName: string };
      pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
      timeout: number;
      attestation: AttestationConveyancePreference;
      authenticatorSelection: {
        residentKey: ResidentKeyRequirement;
        userVerification: UserVerificationRequirement;
      };
    };
  };
};

type AuthenticationOptionsResponse = {
  authentication: {
    schemaVersion: 1;
    challengeId: string;
    expiresAt: string;
    publicKey: {
      challenge: string;
      rpId: string;
      timeout: number;
      userVerification: UserVerificationRequirement;
    };
  };
};

type LocalCredentialReference = {
  schemaVersion: 1;
  deviceId: string;
  credentialId: string;
};

const LOCAL_CREDENTIAL_KEY = "ari.remote-credential.v1";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`,
    );
  }
  return body as T;
}

export function RemoteAccessSettings() {
  const [inventory, setInventory] =
    useState<DeviceInventoryResponse["remoteAccess"]>();
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>();
  const [sessions, setSessions] = useState<PublicRemoteSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<DeviceRecord>();
  const [revoking, setRevoking] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [ceremony, setCeremony] = useState<
    "pairing" | "authentication" | "rotation"
  >();
  const [localCredential, setLocalCredential] =
    useState<LocalCredentialReference>();
  const [browserSessionActive, setBrowserSessionActive] = useState(false);
  const [pairingInvitation, setPairingInvitation] = useState<{
    url: string;
    expiresAt: string;
  }>();

  const inspectBrowserSession = useCallback(async () => {
    try {
      await requestJson("/api/remote/session");
      setBrowserSessionActive(true);
    } catch {
      setBrowserSessionActive(false);
    }
  }, []);

  const loadSessions = useCallback(async (deviceId: string) => {
    setSessionsLoading(true);
    try {
      const result = await requestJson<SessionInventoryResponse>(
        `/api/remote-access/devices/${encodeURIComponent(deviceId)}/sessions`,
      );
      setSessions(result.remoteAccess.sessions);
    } catch (nextError) {
      setSessions([]);
      setError(
        nextError instanceof Error
          ? nextError.message
          : "세션 목록을 불러오지 못했습니다.",
      );
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const loadInventory = useCallback(async (preferredDeviceId?: string) => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await requestJson<DeviceInventoryResponse>(
        "/api/remote-access/devices",
      );
      setInventory(result.remoteAccess);
      const nextSelected =
        result.remoteAccess.devices.find(
          (record) => record.device.id === preferredDeviceId,
        )?.device.id ??
        result.remoteAccess.devices[0]?.device.id;
      setSelectedDeviceId(nextSelected);
      if (nextSelected) {
        await loadSessions(nextSelected);
      } else {
        setSessions([]);
      }
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "원격 접속 상태를 불러오지 못했습니다.",
      );
    } finally {
      setLoading(false);
    }
  }, [loadSessions]);

  useEffect(() => {
    queueMicrotask(() => void loadInventory());
  }, [loadInventory]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LOCAL_CREDENTIAL_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as LocalCredentialReference;
      if (
        parsed.schemaVersion === 1 &&
        typeof parsed.deviceId === "string" &&
        typeof parsed.credentialId === "string"
      ) {
        queueMicrotask(() => setLocalCredential(parsed));
      }
    } catch {
      window.localStorage.removeItem(LOCAL_CREDENTIAL_KEY);
    }
  }, []);

  useEffect(() => {
    if (!localCredential) {
      queueMicrotask(() => setBrowserSessionActive(false));
      return;
    }
    queueMicrotask(() => void inspectBrowserSession());
  }, [inspectBrowserSession, localCredential]);

  const selectedRecord = useMemo(
    () =>
      inventory?.devices.find(
        (record) => record.device.id === selectedDeviceId,
      ),
    [inventory?.devices, selectedDeviceId],
  );

  async function selectDevice(deviceId: string) {
    setSelectedDeviceId(deviceId);
    setRevokeTarget(undefined);
    setMessage(undefined);
    setError(undefined);
    await loadSessions(deviceId);
  }

  async function revoke() {
    if (!revokeTarget || revokeTarget.device.status !== "active") return;
    setRevoking(true);
    setError(undefined);
    const operationId = crypto.randomUUID();
    try {
      await requestJson(
        `/api/remote-access/devices/${encodeURIComponent(
          revokeTarget.device.id,
        )}/revoke`,
        {
          method: "POST",
          body: JSON.stringify({
            operationId,
            requestedAt: new Date().toISOString(),
            expectedVersion: revokeTarget.version,
            confirmation: "revoke-device",
          }),
        },
      );
      setMessage(
        `${revokeTarget.device.displayName} 장치와 활성 세션을 폐기했습니다.`,
      );
      if (localCredential?.deviceId === revokeTarget.device.id) {
        window.localStorage.removeItem(LOCAL_CREDENTIAL_KEY);
        setLocalCredential(undefined);
        setBrowserSessionActive(false);
      }
      setRevokeTarget(undefined);
      await loadInventory(revokeTarget.device.id);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : "장치를 폐기하지 못했습니다.",
      );
    } finally {
      setRevoking(false);
    }
  }

  async function pairThisBrowser() {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      setError("이 브라우저는 Passkey(WebAuthn)를 지원하지 않습니다.");
      return;
    }
    setCeremony("pairing");
    setError(undefined);
    setMessage(undefined);
    try {
      const options = await requestJson<PairingOptionsResponse>(
        "/api/remote-access/pairing/options",
        {
          method: "POST",
          body: JSON.stringify({
            displayName: browserDeviceName(),
            platform: browserPlatform(),
          }),
        },
      );
      const credential = await navigator.credentials.create({
        publicKey: {
          ...options.pairing.publicKey,
          challenge: decodeBase64Url(options.pairing.publicKey.challenge),
          user: {
            ...options.pairing.publicKey.user,
            id: decodeBase64Url(options.pairing.publicKey.user.id),
          },
        },
      });
      if (
        !(credential instanceof PublicKeyCredential) ||
        !(credential.response instanceof AuthenticatorAttestationResponse) ||
        typeof credential.response.getAuthenticatorData !== "function"
      ) {
        throw new Error("브라우저가 필요한 Passkey 등록 정보를 제공하지 않았습니다.");
      }
      const credentialId = encodeBase64Url(credential.rawId);
      const completed = await requestJson<{
        pairing: { device: PublicRemoteDevice };
      }>("/api/remote-access/pairing/complete", {
        method: "POST",
        body: JSON.stringify({
          challengeId: options.pairing.challengeId,
          pairingSecret: options.pairing.pairingSecret,
          credentialId,
          clientDataJson: encodeBase64Url(
            credential.response.clientDataJSON,
          ),
          authenticatorData: encodeBase64Url(
            credential.response.getAuthenticatorData(),
          ),
        }),
      });
      const reference: LocalCredentialReference = {
        schemaVersion: 1,
        deviceId: completed.pairing.device.id,
        credentialId,
      };
      window.localStorage.setItem(
        LOCAL_CREDENTIAL_KEY,
        JSON.stringify(reference),
      );
      setLocalCredential(reference);
      setMessage("이 브라우저의 Passkey를 안전하게 등록했습니다.");
      await loadInventory(reference.deviceId);
    } catch (nextError) {
      setError(ceremonyError(nextError, "Passkey를 등록하지 못했습니다."));
    } finally {
      setCeremony(undefined);
    }
  }

  async function authenticateThisBrowser() {
    if (!localCredential) return;
    setCeremony("authentication");
    setError(undefined);
    setMessage(undefined);
    try {
      const options = await requestJson<AuthenticationOptionsResponse>(
        "/api/remote/auth/options",
        {
          method: "POST",
          body: JSON.stringify({ deviceId: localCredential.deviceId }),
        },
      );
      const credential = await navigator.credentials.get({
        publicKey: {
          ...options.authentication.publicKey,
          challenge: decodeBase64Url(
            options.authentication.publicKey.challenge,
          ),
          allowCredentials: [
            {
              type: "public-key",
              id: decodeBase64Url(localCredential.credentialId),
            },
          ],
        },
      });
      if (
        !(credential instanceof PublicKeyCredential) ||
        !(credential.response instanceof AuthenticatorAssertionResponse)
      ) {
        throw new Error("브라우저가 필요한 Passkey 인증 정보를 제공하지 않았습니다.");
      }
      await requestJson("/api/remote/auth/verify", {
        method: "POST",
        body: JSON.stringify({
          challengeId: options.authentication.challengeId,
          credentialId: encodeBase64Url(credential.rawId),
          clientDataJson: encodeBase64Url(
            credential.response.clientDataJSON,
          ),
          authenticatorData: encodeBase64Url(
            credential.response.authenticatorData,
          ),
          signature: encodeBase64Url(credential.response.signature),
        }),
      });
      setBrowserSessionActive(true);
      setMessage("Passkey 로그인이 확인되었습니다. 원격 포트는 여전히 닫혀 있습니다.");
      await loadInventory(localCredential.deviceId);
    } catch (nextError) {
      setBrowserSessionActive(false);
      setError(ceremonyError(nextError, "Passkey 로그인에 실패했습니다."));
    } finally {
      setCeremony(undefined);
    }
  }

  async function rotateBrowserSession() {
    const csrf = cookieValue("ari_remote_csrf");
    if (!csrf) {
      setError("먼저 이 브라우저에서 Passkey 로그인을 완료하세요.");
      return;
    }
    setCeremony("rotation");
    setError(undefined);
    try {
      await requestJson("/api/remote/session/rotate", {
        method: "POST",
        headers: { "x-ari-csrf": csrf },
        body: "{}",
      });
      setBrowserSessionActive(true);
      setMessage("세션을 교체했고 이전 토큰은 즉시 무효화되었습니다.");
      if (localCredential) await loadSessions(localCredential.deviceId);
    } catch (nextError) {
      setBrowserSessionActive(false);
      setError(ceremonyError(nextError, "세션을 교체하지 못했습니다."));
    } finally {
      setCeremony(undefined);
    }
  }

  async function createMobileInvitation() {
    setCeremony("pairing");
    setError(undefined);
    try {
      const result = await requestJson<{
        pairingInvitation: { url: string; expiresAt: string };
      }>("/api/remote-access/pairing/invitations", {
        method: "POST",
        body: "{}",
      });
      setPairingInvitation(result.pairingInvitation);
      await navigator.clipboard.writeText(result.pairingInvitation.url);
      setMessage("5분 동안 한 번만 사용할 수 있는 모바일 연결 링크를 복사했습니다.");
    } catch (nextError) {
      setError(ceremonyError(nextError, "모바일 연결 링크를 만들지 못했습니다."));
    } finally {
      setCeremony(undefined);
    }
  }

  return (
    <section className="remote-settings" aria-labelledby="remote-settings-title">
      <div className="remote-settings-hero">
        <div className="remote-settings-hero-copy">
          <span className="settings-eyebrow">AC-07 SECURE REMOTE</span>
          <h3 id="remote-settings-title">원격 장치 및 세션</h3>
          <p>
            서버 PC에 등록된 장치와 세션을 확인하고 즉시 폐기합니다.
            자격증명과 토큰 원문은 이 화면과 브라우저 응답에 포함되지 않습니다.
          </p>
        </div>
        <div className="remote-settings-actions">
          <button
            type="button"
            onClick={() => void loadInventory(selectedDeviceId)}
            disabled={loading}
          >
            <RefreshCw
              aria-hidden="true"
              className={loading ? "spinning" : undefined}
            />
            {loading ? "확인 중…" : "새로고침"}
          </button>
          <button
            type="button"
            onClick={() => void createMobileInvitation()}
            disabled={ceremony !== undefined}
            title="bounded remote canary가 활성화된 경우에만 생성됩니다."
          >
            <Copy aria-hidden="true" />
            모바일 연결 링크
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void pairThisBrowser()}
            disabled={ceremony !== undefined}
            aria-describedby="remote-loopback-note"
          >
            <KeyRound aria-hidden="true" />
            {ceremony === "pairing" ? "Passkey 확인 중…" : "이 브라우저 연결"}
          </button>
          {localCredential && (
            <button
              type="button"
              onClick={() => void authenticateThisBrowser()}
              disabled={ceremony !== undefined}
            >
              <LogIn aria-hidden="true" />
              {ceremony === "authentication" ? "로그인 중…" : "Passkey 로그인 시험"}
            </button>
          )}
          {browserSessionActive && (
            <button
              type="button"
              onClick={() => void rotateBrowserSession()}
              disabled={ceremony !== undefined}
            >
              <RefreshCcw aria-hidden="true" />
              {ceremony === "rotation" ? "교체 중…" : "세션 교체 시험"}
            </button>
          )}
        </div>
      </div>

      {pairingInvitation && (
        <div className="remote-feedback success" role="status">
          <KeyRound aria-hidden="true" />
          <span>
            모바일에서 복사한 링크를 여세요. 링크는 {formatDate(pairingInvitation.expiresAt)}까지
            한 번만 유효하며 페이지가 열리면 주소에서 즉시 제거됩니다.
          </span>
        </div>
      )}

      <div className="remote-security-strip">
        <StatusItem
          icon={ShieldCheck}
          label="관리 경계"
          value="동일 PC · same-origin"
          tone="ready"
        />
        <StatusItem
          icon={WifiOff}
          label="원격 포트"
          value={inventory?.activation.remoteBindEnabled ? "제한 canary" : "비활성"}
          tone={inventory?.activation.remoteBindEnabled ? "ready" : "blocked"}
        />
        <StatusItem
          icon={Fingerprint}
          label="Passkey"
          value="Loopback 준비"
          tone="ready"
        />
      </div>

      <div
        id="remote-loopback-note"
        className="remote-blocked-note"
        role="note"
      >
        <ShieldAlert aria-hidden="true" />
        <span>
          <strong>{inventory?.activation.remoteBindEnabled
            ? `TLS와 private overlay로 제한된 canary listener가 ${
                inventory.activation.canaryExpiresAt
                  ? `${formatDate(inventory.activation.canaryExpiresAt)}까지 `
                  : ""
              }활성화되었습니다.`
            : "이 PC의 loopback에서 Passkey 등록과 로그인 시험이 가능합니다."}</strong>
          challenge·origin·RP ID·UV·ES256 서명·CSRF·세션 회전을 Host가
          검증합니다. 원격 listener는 최대 1시간의 명시적 canary 승인에서만 열립니다.
        </span>
      </div>

      {(message || error) && (
        <div
          className={`remote-feedback ${error ? "error" : "success"}`}
          role={error ? "alert" : "status"}
          aria-live="polite"
        >
          {error ? <ShieldAlert aria-hidden="true" /> : <CheckCircle2 aria-hidden="true" />}
          <span>{error ?? message}</span>
        </div>
      )}

      <div className="remote-device-layout">
        <section className="remote-device-list" aria-label="등록된 원격 장치">
          <div className="remote-panel-heading">
            <div>
              <h4>등록 장치</h4>
              <p>Host schema v9의 안전한 공개 정보만 표시합니다.</p>
            </div>
            <span>{inventory?.devices.length ?? 0}</span>
          </div>

          {loading && !inventory ? (
            <div className="remote-empty-state" role="status">
              <RefreshCw aria-hidden="true" className="spinning" />
              <strong>장치 정보를 확인하고 있습니다</strong>
            </div>
          ) : inventory?.devices.length ? (
            <div className="remote-device-items">
              {inventory.devices.map((record) => {
                const device = record.device;
                const DeviceIcon =
                  device.platform === "ios" || device.platform === "android"
                    ? Smartphone
                    : Laptop;
                return (
                  <button
                    type="button"
                    key={device.id}
                    className={
                      selectedDeviceId === device.id ? "selected" : undefined
                    }
                    aria-pressed={selectedDeviceId === device.id}
                    onClick={() => void selectDevice(device.id)}
                  >
                    <span className="remote-device-icon">
                      <DeviceIcon aria-hidden="true" />
                    </span>
                    <span className="remote-device-summary">
                      <strong>{device.displayName}</strong>
                      <small>
                        {platformLabel(device.platform)} ·{" "}
                        {formatDate(device.lastSeenAt ?? device.createdAt)}
                      </small>
                    </span>
                    <StatusBadge status={device.status} />
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="remote-empty-state">
              <Smartphone aria-hidden="true" />
              <strong>등록된 장치가 없습니다</strong>
              <p>원격 연결 기능은 아직 활성화되지 않았습니다.</p>
            </div>
          )}
        </section>

        <section className="remote-device-detail" aria-label="선택 장치 상세">
          {selectedRecord ? (
            <>
              <div className="remote-panel-heading remote-detail-heading">
                <div>
                  <span className="settings-eyebrow">DEVICE</span>
                  <h4>{selectedRecord.device.displayName}</h4>
                  <p>
                    {platformLabel(selectedRecord.device.platform)} · revision{" "}
                    {selectedRecord.version}
                  </p>
                </div>
                <StatusBadge status={selectedRecord.device.status} />
              </div>

              <dl className="remote-device-metadata">
                <Metadata
                  label="등록"
                  value={formatDate(selectedRecord.device.createdAt)}
                />
                <Metadata
                  label="마지막 확인"
                  value={
                    selectedRecord.device.lastSeenAt
                      ? formatDate(selectedRecord.device.lastSeenAt)
                      : "기록 없음"
                  }
                />
                <Metadata
                  label="권한"
                  value={`${selectedRecord.device.capabilities.length}개 최소 권한`}
                />
                <Metadata
                  label="활성 세션"
                  value={`${sessions.filter((session) => session.status === "active").length}개`}
                />
              </dl>

              <div className="remote-capabilities">
                <h5>허용 capability</h5>
                <div>
                  {selectedRecord.device.capabilities.length ? (
                    selectedRecord.device.capabilities.map((capability) => (
                      <span key={capability}>{capability}</span>
                    ))
                  ) : (
                    <small>허용된 capability가 없습니다.</small>
                  )}
                </div>
              </div>

              <div className="remote-session-section">
                <div className="remote-subheading">
                  <div>
                    <h5>세션 이력</h5>
                    <p>토큰과 CSRF hash는 표시하지 않습니다.</p>
                  </div>
                  {sessionsLoading && (
                    <RefreshCw aria-label="세션 새로고침 중" className="spinning" />
                  )}
                </div>
                {sessions.length ? (
                  <ul className="remote-session-list">
                    {sessions.map((session) => (
                      <li key={session.id}>
                        <span>
                          <strong>{sessionStatusLabel(session.status)}</strong>
                          <small>{formatDate(session.lastSeenAt)}</small>
                        </span>
                        <span>
                          {session.status === "active"
                            ? `유휴 만료 ${formatDate(session.idleExpiresAt)}`
                            : session.revokedAt
                              ? `종료 ${formatDate(session.revokedAt)}`
                              : "종료됨"}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="remote-no-sessions">
                    {sessionsLoading
                      ? "세션 이력을 불러오는 중입니다."
                      : "기록된 세션이 없습니다."}
                  </p>
                )}
              </div>

              {selectedRecord.device.status === "active" && (
                <div className="remote-danger-zone">
                  {revokeTarget?.device.id === selectedRecord.device.id ? (
                    <div className="remote-revoke-confirm" role="alert">
                      <ShieldAlert aria-hidden="true" />
                      <span>
                        <strong>이 장치를 즉시 폐기할까요?</strong>
                        모든 활성 세션이 같은 Host transaction에서 종료되며
                        되돌릴 수 없습니다.
                      </span>
                      <div>
                        <button
                          type="button"
                          onClick={() => setRevokeTarget(undefined)}
                          disabled={revoking}
                        >
                          취소
                        </button>
                        <button
                          type="button"
                          className="danger"
                          onClick={() => void revoke()}
                          disabled={revoking}
                        >
                          {revoking ? "폐기 중…" : "장치 및 세션 폐기"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <span>
                        <strong>장치 접근 폐기</strong>
                        분실 또는 의심스러운 장치는 즉시 차단하세요.
                      </span>
                      <button
                        type="button"
                        onClick={() => setRevokeTarget(selectedRecord)}
                      >
                        <Ban aria-hidden="true" />
                        폐기
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="remote-empty-state">
              <ShieldCheck aria-hidden="true" />
              <strong>장치를 선택하세요</strong>
              <p>세션 상태와 최소 권한을 확인할 수 있습니다.</p>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}

function decodeBase64Url(value: string) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = window.atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64Url(value: ArrayBuffer) {
  const bytes = new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return window
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/u, "");
}

function browserDeviceName() {
  const platform = navigator.platform;
  return `${platform || "Browser"} · Ari`;
}

function browserPlatform(): PublicRemoteDevice["platform"] {
  const agent = navigator.userAgent.toLowerCase();
  if (/iphone|ipad|ipod/u.test(agent)) return "ios";
  if (/android/u.test(agent)) return "android";
  return "desktop";
}

function cookieValue(name: string) {
  const prefix = `${name}=`;
  return document.cookie
    .split(";")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
}

function ceremonyError(error: unknown, fallback: string) {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "Passkey 요청이 취소되었거나 제한 시간 안에 완료되지 않았습니다.";
  }
  return error instanceof Error ? error.message : fallback;
}

function StatusItem({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: typeof ShieldCheck;
  label: string;
  value: string;
  tone: "ready" | "blocked";
}) {
  return (
    <div className={tone}>
      <Icon aria-hidden="true" />
      <span>
        <small>{label}</small>
        <strong>{value}</strong>
      </span>
    </div>
  );
}

function StatusBadge({ status }: { status: PublicRemoteDevice["status"] }) {
  return (
    <span className={`remote-status-badge ${status}`}>
      {status === "active" ? "활성" : "폐기됨"}
    </span>
  );
}

function Metadata({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function platformLabel(platform: PublicRemoteDevice["platform"]) {
  if (platform === "ios") return "iOS";
  if (platform === "android") return "Android";
  if (platform === "desktop") return "Desktop";
  return "알 수 없는 장치";
}

function sessionStatusLabel(status: PublicRemoteSession["status"]) {
  if (status === "active") return "활성";
  if (status === "rotated") return "교체됨";
  if (status === "expired") return "만료됨";
  return "폐기됨";
}
