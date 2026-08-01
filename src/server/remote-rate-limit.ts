import { StoreConflictError } from "./store";

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function consumeRemoteRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
) {
  if (key.length < 1 || key.length > 512 || limit < 1 || windowMs < 1_000) {
    throw new TypeError("Remote rate-limit configuration is invalid.");
  }
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    purgeExpired(now);
    return;
  }
  if (current.count >= limit) {
    throw new StoreConflictError(
      "요청 횟수가 너무 많습니다. 잠시 후 다시 시도하세요.",
    );
  }
  current.count += 1;
}

export function resetRemoteRateLimitsForTest() {
  buckets.clear();
}

function purgeExpired(now: number) {
  if (buckets.size < 1_024) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}
