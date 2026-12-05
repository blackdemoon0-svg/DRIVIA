/**
 * Server-side limiter for voice PREVIEWS.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY A LIMITER IS MANDATORY HERE
 * ─────────────────────────────────────────────────────────────────────────────
 * A preview opens a real GPT-Live session, and that session is billed to us by
 * the second. Unlike a conversation it is not covered by `voice_reserve`, so
 * without a limiter the route is an open invoice: any authenticated account
 * could loop on it and run up a bill the Voice Live quota would never show.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY NOT `voice_usage_daily`
 * ─────────────────────────────────────────────────────────────────────────────
 * Tempting: it already exists and is keyed by account. But writing there means
 * preview time would consume the Voice Live allowance — a Découverte account has
 * none, and the brief says a preview must NOT grant or spend Voice Live minutes.
 * Reusing it would either refuse every Découverte preview or corrupt the quota
 * the voice conversation depends on.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHAT THIS LIMITER IS, AND WHAT IT IS NOT
 * ─────────────────────────────────────────────────────────────────────────────
 * It is an in-process token bucket. It is REAL (the route refuses past the
 * limit, with `429` and `Retry-After`) but it is per instance: on a serverless
 * platform several instances run concurrently and each keeps its own count, so
 * the *global* ceiling is `limit × number of warm instances`.
 *
 * That residual gap is stated here rather than hidden, and it is bounded by the
 * design: the worst case is a handful of extra previews per cold instance, each
 * one a six-second sample, not an unbounded loop. Closing it properly needs
 * shared state (a table or Redis), which this change deliberately does not add:
 * new tables mean a migration, and migrations are out of scope.
 *
 * The limiter is applied AFTER authentication, so the bucket is keyed by a real
 * account id: an anonymous caller never gets this far.
 */

import { quotaKey } from "./access.js";

/** Default ceiling per account: enough to audition the catalogue once. */
export const PREVIEW_LIMIT_DEFAULT = 40;
/** Window, in seconds. One hour: a user re-listening in the same session is unaffected. */
export const PREVIEW_WINDOW_MS = 60 * 60 * 1000;
/** Accounts kept in memory before the least recently seen are dropped. */
const MAX_TRACKED_ACCOUNTS = 10_000;
/** An entry untouched for this long carries no information and is dropped. */
const ENTRY_TTL_MS = PREVIEW_WINDOW_MS * 2;

type Bucket = {
  /** Start of the current window. */
  windowStartedAt: number;
  /** Previews granted in this window. */
  count: number;
  /** Last time this account asked; drives pruning. */
  lastSeenAt: number;
};

const buckets = new Map<string, Bucket>();

export type PreviewLimitVerdict =
  | { ok: true; remaining: number; limit: number }
  | { ok: false; limit: number; retryAfterSeconds: number };

function prune(nowMs: number) {
  for (const [key, bucket] of buckets) {
    if (nowMs - bucket.lastSeenAt > ENTRY_TTL_MS) buckets.delete(key);
  }
  if (buckets.size <= MAX_TRACKED_ACCOUNTS) return;

  // Still too many accounts: drop the least recently seen. Recency is a better
  // proxy for activity than the window start, which is the same for everyone
  // during a traffic spike.
  const ordered = [...buckets.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
  for (const [key] of ordered.slice(0, buckets.size - MAX_TRACKED_ACCOUNTS)) {
    buckets.delete(key);
  }
}

/**
 * Read and consume one preview credit for an account.
 *
 * Consumption and decision are a single call on purpose: a "check then consume"
 * pair would let two concurrent requests both pass the check.
 *
 * `limit` and `nowMs` are injectable so the behaviour can be tested without
 * waiting an hour or opening real sessions.
 */
export function consumePreviewCredit(
  userId: string,
  options: { limit?: number; nowMs?: number } = {},
): PreviewLimitVerdict {
  const limit = Math.max(1, Math.trunc(options.limit ?? PREVIEW_LIMIT_DEFAULT));
  const nowMs = options.nowMs ?? Date.now();
  const key = quotaKey(userId);

  prune(nowMs);

  let bucket = buckets.get(key);
  if (!bucket || nowMs - bucket.windowStartedAt >= PREVIEW_WINDOW_MS) {
    bucket = { windowStartedAt: nowMs, count: 0, lastSeenAt: nowMs };
    buckets.set(key, bucket);
  }
  bucket.lastSeenAt = nowMs;

  if (bucket.count >= limit) {
    const elapsed = nowMs - bucket.windowStartedAt;
    return {
      ok: false,
      limit,
      retryAfterSeconds: Math.max(1, Math.ceil((PREVIEW_WINDOW_MS - elapsed) / 1000)),
    };
  }

  bucket.count += 1;
  return { ok: true, remaining: limit - bucket.count, limit };
}

/**
 * How many credits an account has left, WITHOUT consuming one.
 *
 * Used only to answer a `OPTIONS`/diagnostic read; the route itself consumes.
 */
export function previewCreditsLeft(
  userId: string,
  options: { limit?: number; nowMs?: number } = {},
): number {
  const limit = Math.max(1, Math.trunc(options.limit ?? PREVIEW_LIMIT_DEFAULT));
  const nowMs = options.nowMs ?? Date.now();
  const bucket = buckets.get(quotaKey(userId));
  if (!bucket || nowMs - bucket.windowStartedAt >= PREVIEW_WINDOW_MS) return limit;
  return Math.max(0, limit - bucket.count);
}

/** Test-only: forget every bucket so cases do not leak into each other. */
export function resetPreviewLimiter() {
  buckets.clear();
}
