"use client";

import {
  Ban,
  CheckCircle2,
  KeyRound,
  Laptop,
  RefreshCw,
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
      state: "blocked";
      reasonCode: "webauthn_not_configured";
      remoteBindEnabled: false;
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
            className="primary"
            disabled
            aria-describedby="remote-pairing-blocked"
          >
            <KeyRound aria-hidden="true" />
            새 장치 연결
          </button>
        </div>
      </div>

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
          value="비활성"
          tone="blocked"
        />
        <StatusItem
          icon={KeyRound}
          label="Passkey"
          value="구성 필요"
          tone="blocked"
        />
      </div>

      <div
        id="remote-pairing-blocked"
        className="remote-blocked-note"
        role="note"
      >
        <ShieldAlert aria-hidden="true" />
        <span>
          <strong>새 장치 연결은 아직 잠겨 있습니다.</strong>
          WebAuthn challenge 검증, TLS/private overlay, CSRF 및 rate limit
          게이트가 모두 통과된 뒤에만 활성화됩니다. 현재 서버는 loopback-only
          상태를 유지합니다.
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
