import type { AssistantScheduleTrigger } from "./assistant-schedule-protocol";

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

export function nextScheduleOccurrence(
  trigger: AssistantScheduleTrigger,
  after: string | Date,
): string | undefined {
  const afterMs = after instanceof Date ? after.getTime() : Date.parse(after);
  if (!Number.isFinite(afterMs)) throw new Error("Schedule recurrence requires a valid timestamp.");
  if (trigger.kind === "once") {
    const atMs = Date.parse(trigger.at);
    return atMs > afterMs ? new Date(atMs).toISOString() : undefined;
  }

  const [hour, minute] = trigger.localTime.split(":").map(Number) as [number, number];
  const localStart = zonedParts(afterMs, trigger.timeZone);
  const startDate = Date.UTC(localStart.year, localStart.month - 1, localStart.day);
  for (let dayOffset = 0; dayOffset <= 370; dayOffset += 1) {
    const date = new Date(startDate + dayOffset * 86_400_000);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const isoWeekday = ((date.getUTCDay() + 6) % 7) + 1;
    if (trigger.kind === "weekly" && !trigger.daysOfWeek.includes(isoWeekday)) continue;
    const candidates = matchingInstants({ year, month, day, hour, minute, second: 0 }, trigger.timeZone);
    const next = candidates.find((candidate) => candidate > afterMs);
    if (next !== undefined) return new Date(next).toISOString();
  }
  throw new Error("Schedule recurrence could not resolve a future occurrence within one year.");
}

function matchingInstants(local: ZonedParts, timeZone: string): number[] {
  const wallClockUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  const sampleOffsets = [-36, -12, 0, 12, 36].map((hours) => offsetAt(wallClockUtc + hours * 3_600_000, timeZone));
  const candidates = new Set<number>();
  for (const offset of sampleOffsets) {
    const candidate = wallClockUtc - offset;
    const observed = zonedParts(candidate, timeZone);
    if (sameParts(local, observed)) candidates.add(candidate);
  }
  return [...candidates].sort((left, right) => left - right);
}

function offsetAt(epochMs: number, timeZone: string): number {
  const aligned = Math.floor(epochMs / 60_000) * 60_000;
  const parts = zonedParts(aligned, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - aligned;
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
    year: values.year!, month: values.month!, day: values.day!,
    hour: values.hour!, minute: values.minute!, second: values.second!,
  };
}

function sameParts(left: ZonedParts, right: ZonedParts) {
  return left.year === right.year && left.month === right.month && left.day === right.day
    && left.hour === right.hour && left.minute === right.minute && left.second === right.second;
}
