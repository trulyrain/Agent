import { describe, expect, it } from "vitest";

import {
  canEnableBrowserNotifications,
  notificationPolicyValidationError,
  stableNotificationPolicySaveOperation,
  type EditableNotificationPolicy,
} from "./AssistantNotificationSettings";

describe("AssistantNotificationSettings policy guards", () => {
  it("only enables the browser channel after explicit permission was granted", () => {
    expect(canEnableBrowserNotifications("granted")).toBe(true);
    expect(canEnableBrowserNotifications("default")).toBe(false);
    expect(canEnableBrowserNotifications("denied")).toBe(false);
    expect(canEnableBrowserNotifications("unsupported")).toBe(false);
  });

  it("validates quiet-hour boundaries and IANA timezones before saving", () => {
    const draft = policy();
    expect(notificationPolicyValidationError(draft)).toBeUndefined();
    expect(notificationPolicyValidationError({
      ...draft,
      quietHours: {
        ...draft.quietHours,
        startLocalTime: "22:00",
        endLocalTime: "22:00",
      },
    })).toBe("방해 금지 시작과 종료 시간은 달라야 합니다.");
    expect(notificationPolicyValidationError({
      ...draft,
      quietHours: { ...draft.quietHours, timeZone: "Not/A_Timezone" },
    })).toContain("IANA");
  });

  it("keeps operationId and requestedAt stable while the same save is retried", () => {
    const first = stableNotificationPolicySaveOperation(
      undefined,
      "draft-a",
      () => "11111111-1111-4111-8111-111111111111",
      () => "2026-08-05T07:00:00.000Z",
    );
    const replay = stableNotificationPolicySaveOperation(
      first,
      "draft-a",
      () => "22222222-2222-4222-8222-222222222222",
      () => "2026-08-05T07:01:00.000Z",
    );
    const changed = stableNotificationPolicySaveOperation(
      first,
      "draft-b",
      () => "22222222-2222-4222-8222-222222222222",
      () => "2026-08-05T07:01:00.000Z",
    );

    expect(replay).toBe(first);
    expect(changed).toMatchObject({
      fingerprint: "draft-b",
      operationId: "22222222-2222-4222-8222-222222222222",
      requestedAt: "2026-08-05T07:01:00.000Z",
    });
  });
});

function policy(): EditableNotificationPolicy {
  return {
    version: 1,
    channels: { browser: false, desktop: false },
    quietHours: {
      enabled: true,
      startLocalTime: "22:00",
      endLocalTime: "07:00",
      timeZone: "Asia/Seoul",
    },
  };
}
