/**
 * rateLimiter.ts
 *
 * In-memory sliding-window rate limiter per user and request type.
 * Limits:
 *  - Typed text:   20 messages per minute per userId
 *  - Button click: 60 actions  per minute per userId
 */

interface RateLimitRecord {
  timestamps: number[];
}

const userRequests = new Map<string, RateLimitRecord>();
const WINDOW_MS = 60 * 1000; // 1 minute
const MAX_TEXT_REQUESTS = 20;
const MAX_ACTION_REQUESTS = 60;

export function checkRateLimit(
  userId: string,
  kind: 'text' | 'action' = 'text'
): { allowed: boolean; remaining: number; limit: number; retryAfterSec?: number } {
  const limit = kind === 'action' ? MAX_ACTION_REQUESTS : MAX_TEXT_REQUESTS;
  const key = `${userId}:${kind}`;
  const now = Date.now();
  let record = userRequests.get(key);

  if (!record) {
    record = { timestamps: [] };
    userRequests.set(key, record);
  }

  record.timestamps = record.timestamps.filter((ts) => now - ts < WINDOW_MS);

  if (record.timestamps.length >= limit) {
    const oldestTimestamp = record.timestamps[0];
    const retryAfterSec = Math.ceil((oldestTimestamp + WINDOW_MS - now) / 1000);
    return {
      allowed: false,
      remaining: 0,
      limit,
      retryAfterSec: Math.max(retryAfterSec, 1),
    };
  }

  record.timestamps.push(now);

  return {
    allowed: true,
    remaining: limit - record.timestamps.length,
    limit,
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, record] of userRequests.entries()) {
    record.timestamps = record.timestamps.filter((ts) => now - ts < WINDOW_MS);
    if (record.timestamps.length === 0) {
      userRequests.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();
