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
 * That residual gap is NOT left to this module to close. It is closed by
 * `previewStore.ts`, which claims a row in Postgres shared by every instance,
 * and which the route consults right after this bucket. The bucket is kept as a
 * FIRST CURTAIN: it absorbs a burst inside one instance without any network
 * round trip, and the shared row remains the authority. Removing it would make
 * every preview in a burst pay a Supabase round trip for no benefit.
 *
 * The limiter is applied AFTER authentication, so the bucket is keyed by a real
 * account id: an anonymous caller never gets this far.
 */

import { quotaKey } from "./access.js";

/**
 * Default ceiling per account: enough to audition the catalogue once (28 voices)
 * plus a few re-listens that missed the client cache.
 */
export const PREVIEW_LIMIT_DEFAULT = 40;
/**
 * Window, in milliseconds. ONE DAY, matching the authoritative counter: two
 * different windows for the same budget would be two sources of truth, and the
 * stricter one would silently win in ways nobody could explain.
 *
 * Re-listening to a cached sample never reaches this bucket, so a day-long
 * window does not punish a legitimate user who explores in the morning and
 * returns in the afternoon.
 */
export const PREVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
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
 * Rendre un crédit consommé qui n'a ouvert aucune session.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE DÉFAUT QUE CETTE FONCTION FERME
 * ─────────────────────────────────────────────────────────────────────────────
 * La route consomme ce bucket AVANT de consulter le compteur partagé. Quand
 * celui-ci répond `store_unavailable` (table absente, base injoignable), la
 * route refuse en 503 — donc AUCUNE session n'est ouverte, et l'utilisateur ne
 * reçoit rien. Le crédit était pourtant déjà débité, définitivement.
 *
 * Conséquence mesurée en pratique : sur un déploiement où `preview_usage`
 * manque, chaque clic sur une voix consommait 1 des 40 crédits, et le compteur
 * ne redescendait jamais. Après quelques essais infructueux, l'utilisateur
 * finissait par recevoir `429 preview_daily_limit` — un message qui l'accuse
 * d'avoir épuisé un budget alors qu'il n'a jamais rien entendu, et qui envoie
 * le diagnostic complètement ailleurs.
 *
 * Un crédit ne doit être payé que si un aperçu a réellement été tenté auprès du
 * fournisseur. Cette fonction rend uniquement le crédit de la requête en cours,
 * sur le même compte et la même fenêtre, et ne peut pas le faire passer sous 0.
 * Elle ne touche ni au plafond, ni à la durée de la fenêtre.
 */
export function refundPreviewCredit(userId: string, nowMs = Date.now()): { refunded: boolean } {
  const key = quotaKey(userId);
  const bucket = buckets.get(key);
  if (!bucket) return { refunded: false };
  // Fenêtre expirée : le compteur a déjà été remis à zéro, rien à rendre.
  if (nowMs - bucket.windowStartedAt >= PREVIEW_WINDOW_MS) return { refunded: false };
  if (bucket.count <= 0) return { refunded: false };
  bucket.count -= 1;
  return { refunded: true };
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
