import type { AssistantNotificationPolicy } from "./assistant-notification-protocol";

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Returns the first instant at which external notification delivery is
 * allowed. Inbox persistence is intentionally independent from this value.
 *
 * Quiet-hour DST semantics are conservative: a nonexistent end wall time is
 * advanced to the first valid local instant after the gap, while an ambiguous
 * end wall time uses the later instant.
 */
export function assistantNotificationDeliveryAvailableAt(
  policy: AssistantNotificationPolicy,
  occurredAt: string,
): string {
  const occurredAtMs = Date.parse(occurredAt);
  if (!Number.isFinite(occurredAtMs)) {
    throw new Error("Notification delivery requires a valid timestamp.");
  }
  if (!policy.quietHours.enabled) return new Date(occurredAtMs).toISOString();

  const current = zonedParts(occurredAtMs, policy.quietHours.timeZone);
  const { startLocalTime: start, endLocalTime: end } = policy.quietHours;
  const [startHour, startMinute] = start.split(":").map(Number) as [number, number];
  const [hour, minute] = end.split(":").map(Number) as [number, number];
  for (const startDayOffset of [-1, 0]) {
    const startDate = addLocalDays(current, startDayOffset);
    const endDate = addLocalDays(startDate, start > end ? 1 : 0);
    const startInstant = resolveQuietBoundary({
      ...startDate,
      hour: startHour,
      minute: startMinute,
      second: 0,
    }, policy.quietHours.timeZone, "start");
    const endInstant = resolveQuietBoundary({
      ...endDate,
      hour,
      minute,
      second: 0,
    }, policy.quietHours.timeZone, "end");
    if (occurredAtMs >= startInstant && occurredAtMs < endInstant) {
      return new Date(endInstant).toISOString();
    }
  }
  return new Date(occurredAtMs).toISOString();
}

function resolveQuietBoundary(
  local: ZonedParts,
  timeZone: string,
  boundary: "start" | "end",
): number {
  let candidate = local;
  for (let minuteOffset = 0; minuteOffset <= 180; minuteOffset += 1) {
    const matches = matchingInstants(candidate, timeZone);
    if (matches.length) {
      return boundary === "start" ? matches[0]! : matches[matches.length - 1]!;
    }
    candidate = addLocalMinutes(candidate, 1);
  }
  throw new Error("Notification quiet hours could not resolve their DST end.");
}

function matchingInstants(local: ZonedParts, timeZone: string): number[] {
  const wallClockUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  const sampleOffsets = [-36, -12, 0, 12, 36]
    .map((hours) => offsetAt(wallClockUtc + hours * 3_600_000, timeZone));
  const candidates = new Set<number>();
  for (const offset of sampleOffsets) {
    const candidate = wallClockUtc - offset;
    if (sameParts(local, zonedParts(candidate, timeZone))) {
      candidates.add(candidate);
    }
  }
  return [...candidates].sort((left, right) => left - right);
}

function offsetAt(epochMs: number, timeZone: string): number {
  const aligned = Math.floor(epochMs / 60_000) * 60_000;
  const parts = zonedParts(aligned, timeZone);
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  ) - aligned;
}

function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      calendar: "iso8601",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  const values = Object.fromEntries(
    formatter.formatToParts(epochMs)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  return {
    year: values.year!,
    month: values.month!,
    day: values.day!,
    hour: values.hour!,
    minute: values.minute!,
    second: values.second!,
  };
}

function addLocalDays(
  local: Pick<ZonedParts, "year" | "month" | "day">,
  days: number,
) {
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function addLocalMinutes(local: ZonedParts, minutes: number): ZonedParts {
  const date = new Date(Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute + minutes,
    local.second,
  ));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

function sameParts(left: ZonedParts, right: ZonedParts) {
  return left.year === right.year && left.month === right.month &&
    left.day === right.day && left.hour === right.hour &&
    left.minute === right.minute && left.second === right.second;
}
