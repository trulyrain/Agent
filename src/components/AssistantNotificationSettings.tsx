"use client";

import {
  BellRing,
  BellOff,
  Check,
  Clock3,
  Copy,
  MonitorSmartphone,
  RefreshCw,
} from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";

type BrowserPermission = NotificationPermission | "unsupported";

type AssistantNotificationPolicy = {
  schemaVersion: 1;
  version: number;
  channels: {
    browser: boolean;
    desktop: boolean;
  };
  quietHours: {
    enabled: boolean;
    startLocalTime: string;
    endLocalTime: string;
    timeZone: string;
  };
  createdAt: string;
  updatedAt: string;
  capabilities: {
    browser: "page-open";
    desktop: "user-session" | "unavailable";
  };
};

export type EditableNotificationPolicy = Pick<
  AssistantNotificationPolicy,
  "version" | "channels" | "quietHours"
>;

export type NotificationPolicySaveOperation = {
  fingerprint: string;
  operationId: string;
  requestedAt: string;
};

export type AssistantNotificationSettingsHandle = {
  save: () => Promise<boolean>;
};

type AssistantNotificationSettingsProps = {
  active: boolean;
  appTimeZone: string;
  onDirtyChange: (dirty: boolean) => void;
  onMessage: (message: string) => void;
};

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string" ? body.error : `HTTP ${response.status}`,
    );
  }
  return body as T;
}

function editablePolicy(policy: AssistantNotificationPolicy): EditableNotificationPolicy {
  return {
    version: policy.version,
    channels: {
      browser: policy.channels.browser,
      desktop: policy.channels.desktop,
    },
    quietHours: { ...policy.quietHours },
  };
}

function fingerprint(policy: EditableNotificationPolicy) {
  return JSON.stringify({
    channels: policy.channels,
    quietHours: policy.quietHours,
  });
}

export function canEnableBrowserNotifications(permission: BrowserPermission) {
  return permission === "granted";
}

export function stableNotificationPolicySaveOperation(
  current: NotificationPolicySaveOperation | undefined,
  nextFingerprint: string,
  createOperationId: () => string = () => crypto.randomUUID(),
  createRequestedAt: () => string = () => new Date().toISOString(),
): NotificationPolicySaveOperation {
  if (current?.fingerprint === nextFingerprint) return current;
  return {
    fingerprint: nextFingerprint,
    operationId: createOperationId(),
    requestedAt: createRequestedAt(),
  };
}

export function notificationPolicyValidationError(
  policy: EditableNotificationPolicy,
) {
  const errors = notificationPolicyValidationErrors(policy);
  return errors.quietHours ?? errors.timeZone;
}

export function notificationPolicyValidationErrors(
  policy: EditableNotificationPolicy,
) {
  let quietHours: string | undefined;
  let timeZone: string | undefined;
  if (
    policy.quietHours.enabled &&
    policy.quietHours.startLocalTime === policy.quietHours.endLocalTime
  ) {
    quietHours = "방해 금지 시작과 종료 시간은 달라야 합니다.";
  }
  try {
    new Intl.DateTimeFormat("ko-KR", {
      timeZone: policy.quietHours.timeZone,
    }).format(0);
  } catch {
    timeZone = "IANA 형식의 올바른 시간대를 입력하세요. 예: Asia/Seoul";
  }
  return { quietHours, timeZone };
}

function currentBrowserPermission(): BrowserPermission {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  return window.Notification.permission;
}

export const AssistantNotificationSettings = forwardRef<
  AssistantNotificationSettingsHandle,
  AssistantNotificationSettingsProps
>(function AssistantNotificationSettings(
  { active, appTimeZone, onDirtyChange, onMessage },
  ref,
) {
  const [policy, setPolicy] = useState<EditableNotificationPolicy>();
  const [baseline, setBaseline] = useState<string>();
  const [capabilities, setCapabilities] = useState<
    AssistantNotificationPolicy["capabilities"]
  >({ browser: "page-open", desktop: "unavailable" });
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadAttempted, setLoadAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [permission, setPermission] = useState<BrowserPermission>("unsupported");
  const pendingSave = useRef<NotificationPolicySaveOperation | undefined>(undefined);

  const load = useCallback(async () => {
    setLoadAttempted(true);
    setLoading(true);
    setError(undefined);
    try {
      const result = await requestJson<{ policy: AssistantNotificationPolicy }>(
        "/api/assistant/notifications/policy",
      );
      const editable = editablePolicy(result.policy);
      setPolicy(editable);
      setBaseline(fingerprint(editable));
      setCapabilities(result.policy.capabilities);
      pendingSave.current = undefined;
      setLoaded(true);
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : "알림 정책을 불러오지 못했습니다.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setPermission(currentBrowserPermission());
    const synchronizePermission = () => setPermission(currentBrowserPermission());
    window.addEventListener("focus", synchronizePermission);
    document.addEventListener("visibilitychange", synchronizePermission);
    return () => {
      window.removeEventListener("focus", synchronizePermission);
      document.removeEventListener("visibilitychange", synchronizePermission);
    };
  }, []);

  useEffect(() => {
    if (!active || loaded || loading || loadAttempted) return;
    void load();
  }, [active, load, loadAttempted, loaded, loading]);

  const dirty = useMemo(
    () => Boolean(policy && baseline !== undefined && fingerprint(policy) !== baseline),
    [baseline, policy],
  );

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = useCallback(async () => {
    if (!policy || !dirty) return false;
    const validationError = notificationPolicyValidationError(policy);
    if (validationError) {
      setError(validationError);
      throw new Error(validationError);
    }
    if (policy.channels.browser && !canEnableBrowserNotifications(permission)) {
      const permissionError = "브라우저 알림 권한을 허용한 뒤 알림을 켜세요.";
      setError(permissionError);
      throw new Error(permissionError);
    }

    const nextFingerprint = fingerprint(policy);
    pendingSave.current = stableNotificationPolicySaveOperation(
      pendingSave.current,
      nextFingerprint,
    );
    const operation = pendingSave.current;
    setSaving(true);
    setError(undefined);
    try {
      const result = await requestJson<{ policy: AssistantNotificationPolicy }>(
        "/api/assistant/notifications/policy",
        {
          method: "PATCH",
          body: JSON.stringify({
            operationId: operation.operationId,
            requestedAt: operation.requestedAt,
            expectedVersion: policy.version,
            channels: policy.channels,
            quietHours: policy.quietHours,
          }),
        },
      );
      const editable = editablePolicy(result.policy);
      setPolicy(editable);
      setBaseline(fingerprint(editable));
      setCapabilities(result.policy.capabilities);
      pendingSave.current = undefined;
      return true;
    } catch (saveError) {
      const nextError = saveError instanceof Error
        ? saveError.message
        : "알림 정책을 저장하지 못했습니다.";
      setError(nextError);
      throw saveError;
    } finally {
      setSaving(false);
    }
  }, [dirty, permission, policy]);

  useImperativeHandle(ref, () => ({ save }), [save]);

  async function requestBrowserPermission() {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setPermission("unsupported");
      setError("이 브라우저는 시스템 알림을 지원하지 않습니다.");
      return;
    }
    setError(undefined);
    try {
      const nextPermission = await window.Notification.requestPermission();
      setPermission(nextPermission);
      if (nextPermission === "granted") {
        onMessage("브라우저 알림 권한을 허용했습니다. 알림을 켠 뒤 변경사항을 저장하세요.");
      } else {
        setError("브라우저에서 알림 권한이 허용되지 않았습니다. 사이트 설정에서 권한을 변경할 수 있습니다.");
      }
    } catch {
      setError("브라우저 알림 권한을 요청하지 못했습니다.");
    }
  }

  function changeBrowserChannel(checked: boolean) {
    if (!policy) return;
    if (checked && !canEnableBrowserNotifications(permission)) {
      setError("브라우저 알림 권한을 먼저 허용하세요.");
      return;
    }
    setError(undefined);
    updatePolicy({
      ...policy,
      channels: { ...policy.channels, browser: checked },
    });
  }

  function changeDesktopChannel(checked: boolean) {
    if (!policy || (checked && capabilities.desktop !== "user-session")) return;
    setError(undefined);
    updatePolicy({
      ...policy,
      channels: { ...policy.channels, desktop: checked },
    });
  }

  function updatePolicy(next: EditableNotificationPolicy) {
    setError(undefined);
    setPolicy(next);
  }

  const permissionCopy = permission === "granted"
    ? "허용됨"
    : permission === "denied"
      ? "차단됨"
      : permission === "default"
        ? "확인 필요"
        : "지원되지 않음";
  const browserEnabled = Boolean(policy?.channels.browser);
  const desktopAvailable = capabilities.desktop === "user-session";
  const desktopEnabled = Boolean(policy?.channels.desktop);
  const validationErrors = policy
    ? notificationPolicyValidationErrors(policy)
    : { quietHours: undefined, timeZone: undefined };
  const validationError = validationErrors.quietHours ??
    validationErrors.timeZone;

  return (
    <section
      className="settings-section notification-settings"
      aria-label="알림 설정"
      aria-busy={loading || saving}
      hidden={!active}
    >
      <div className="notification-settings-hero">
        <span className="notification-settings-mark"><BellRing aria-hidden="true" /></span>
        <div>
          <h3>업무 알림</h3>
          <p>예약 업무의 완료·실패·승인 필요 상태를 브라우저 또는 Windows 사용자 세션에서 알려드립니다.</p>
        </div>
        <span className={`notification-permission ${permission === "granted" ? "ready" : ""}`} aria-live="polite">
          {permission === "granted" && <Check aria-hidden="true" />}
          브라우저 권한 · {permissionCopy}
        </span>
      </div>

      {loading && !policy ? (
        <div className="notification-settings-state" role="status">
          <RefreshCw className="spinning" aria-hidden="true" />
          <span>Agent Host 알림 정책을 불러오는 중입니다.</span>
        </div>
      ) : !policy ? (
        <div className="notification-settings-state error" role="alert">
          <BellOff aria-hidden="true" />
          <span>{error ?? "알림 정책을 사용할 수 없습니다."}</span>
          <button type="button" onClick={() => void load()} disabled={loading}>다시 시도</button>
        </div>
      ) : (
        <>
          <div className="settings-section-intro notification-section-intro">
            <h3>알림 채널</h3>
            <p>브라우저 권한과 Agent Host 정책은 별도로 확인되며, 저장 전에는 서버 정책이 바뀌지 않습니다.</p>
          </div>
          <div className="settings-row-group">
            <div className="settings-row notification-channel-row">
              <div>
                <strong>브라우저 시스템 알림</strong>
                <p id="browser-notification-description">Ari 페이지가 열려 있을 때만 운영체제 알림을 표시합니다. 페이지를 닫은 상태의 Push 알림은 아직 지원하지 않습니다.</p>
              </div>
              <div className="notification-channel-actions">
                {permission === "default" && (
                  <button
                    type="button"
                    className="notification-permission-button"
                    onClick={() => void requestBrowserPermission()}
                    disabled={saving}
                  >
                    <BellRing aria-hidden="true" />
                    권한 요청
                  </button>
                )}
                {permission === "denied" && (
                  <span className="notification-permission-help" role="status">
                    주소창의 사이트 권한에서 알림을 허용하세요.
                  </span>
                )}
                {permission === "unsupported" && (
                  <span className="notification-permission-help">
                    이 브라우저는 시스템 알림을 지원하지 않습니다.
                  </span>
                )}
                <label className="settings-switch">
                  <input
                    type="checkbox"
                    checked={browserEnabled}
                    onChange={(event) => changeBrowserChannel(event.target.checked)}
                    disabled={saving || (!browserEnabled && permission !== "granted")}
                    aria-describedby="browser-notification-description"
                  />
                  <span aria-hidden="true" />
                  <span className="sr-only">브라우저 시스템 알림</span>
                </label>
              </div>
            </div>
            <div className={`settings-row notification-channel-row ${desktopAvailable ? "" : "unavailable"}`}>
              <div>
                <strong>데스크톱 백그라운드 알림</strong>
                <p id="desktop-notification-description">Ari 서버가 실행되는 동안 로그인된 Windows 사용자 세션에서 알림을 표시합니다. 브라우저 페이지는 닫혀 있어도 됩니다.</p>
              </div>
              <div className="notification-channel-actions">
                <span className="notification-capability-badge">{desktopAvailable ? "소비자 실행 중" : "소비자 중지됨"}</span>
                <label className="settings-switch">
                  <input
                    type="checkbox"
                    checked={desktopEnabled}
                    onChange={(event) => changeDesktopChannel(event.target.checked)}
                    disabled={saving || (!desktopAvailable && !desktopEnabled)}
                    aria-describedby="desktop-notification-description"
                  />
                  <span aria-hidden="true" />
                  <span className="sr-only">데스크톱 백그라운드 알림</span>
                </label>
              </div>
            </div>
          </div>

          <div className="settings-section-intro notification-section-intro">
            <h3>방해 금지 시간</h3>
            <p>설정한 시간에는 새 알림을 보류하고 종료 시점 이후 전달합니다.</p>
          </div>
          <div className="settings-row-group">
            <div className="settings-row">
              <div>
                <strong>방해 금지 사용</strong>
                <p>시작과 종료가 자정을 넘어가는 일정도 지원합니다.</p>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={policy.quietHours.enabled}
                  onChange={(event) => updatePolicy({
                    ...policy,
                    quietHours: { ...policy.quietHours, enabled: event.target.checked },
                  })}
                  disabled={saving}
                />
                <span aria-hidden="true" />
                <span className="sr-only">방해 금지 사용</span>
              </label>
            </div>
            <div className="settings-row notification-time-row">
              <div>
                <strong>시간 범위</strong>
                <p id="quiet-hours-description">Agent Host가 선택한 IANA 시간대를 기준으로 적용합니다.</p>
              </div>
              <div className="notification-time-controls" aria-describedby="quiet-hours-description">
                <label>
                  <span>시작</span>
                  <input
                    type="time"
                    value={policy.quietHours.startLocalTime}
                    onChange={(event) => updatePolicy({
                      ...policy,
                      quietHours: { ...policy.quietHours, startLocalTime: event.target.value },
                    })}
                    disabled={saving || !policy.quietHours.enabled}
                    aria-invalid={Boolean(validationErrors.quietHours)}
                    aria-describedby={validationErrors.quietHours ? "notification-validation-error" : "quiet-hours-description"}
                  />
                </label>
                <span aria-hidden="true">→</span>
                <label>
                  <span>종료</span>
                  <input
                    type="time"
                    value={policy.quietHours.endLocalTime}
                    onChange={(event) => updatePolicy({
                      ...policy,
                      quietHours: { ...policy.quietHours, endLocalTime: event.target.value },
                    })}
                    disabled={saving || !policy.quietHours.enabled}
                    aria-invalid={Boolean(validationErrors.quietHours)}
                    aria-describedby={validationErrors.quietHours ? "notification-validation-error" : "quiet-hours-description"}
                  />
                </label>
              </div>
            </div>
            <div className="settings-row notification-timezone-row">
              <div>
                <label htmlFor="notification-timezone">시간대</label>
                <p>IANA timezone을 사용합니다. 앱의 일반 시간대를 바로 적용할 수 있습니다.</p>
              </div>
              <div className="notification-timezone-control">
                <input
                  id="notification-timezone"
                  value={policy.quietHours.timeZone}
                  onChange={(event) => updatePolicy({
                    ...policy,
                    quietHours: { ...policy.quietHours, timeZone: event.target.value },
                  })}
                  placeholder="Asia/Seoul"
                  aria-invalid={Boolean(validationErrors.timeZone)}
                  aria-describedby={validationErrors.timeZone ? "notification-validation-error" : undefined}
                  disabled={saving}
                />
                <button
                  type="button"
                  onClick={() => updatePolicy({
                    ...policy,
                    quietHours: { ...policy.quietHours, timeZone: appTimeZone },
                  })}
                  disabled={saving || !appTimeZone || policy.quietHours.timeZone === appTimeZone}
                  title={`앱 시간대 ${appTimeZone || "미설정"} 적용`}
                >
                  <Copy aria-hidden="true" />
                  앱 시간대 사용
                </button>
              </div>
            </div>
          </div>

          <div className="notification-settings-note">
            <MonitorSmartphone aria-hidden="true" />
            <p><strong>현재 제공 범위</strong><span>정책은 loopback Agent Host에 저장됩니다. 브라우저 채널은 Ari 페이지가 열린 동안, 데스크톱 채널은 Ari 서버와 사용자 세션 소비자가 실행되는 동안 동작합니다.</span></p>
            <Clock3 aria-hidden="true" />
          </div>

          {(error || validationError) && (
            <div id="notification-validation-error" className="notification-settings-error" role="alert">
              {error ?? validationError}
            </div>
          )}
        </>
      )}
    </section>
  );
});
