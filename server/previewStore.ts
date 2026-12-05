/**
 * Shared preview counter, stored in Postgres (the `preview_claim` RPC).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY THIS EXISTS, NEXT TO `previewLimit.ts`
 * ─────────────────────────────────────────────────────────────────────────────
 * `previewLimit.ts` is an in-process token bucket. It is real, but it is per
 * instance: Vercel runs a variable number of them, so the effective ceiling is
 * `limit × instances`. Measured: eight processes granted 320 previews for a
 * stated limit of 40 — eight times the cap.
 *
 * This module is the authoritative counter. It lives in the database, so every
 * instance reads and increments the same row. The in-memory bucket is kept as a
 * FIRST CURTAIN (it stops a tight loop without a network round trip); the row is
 * what actually enforces the ceiling.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  FAIL-CLOSED, BY DECISION
 * ─────────────────────────────────────────────────────────────────────────────
 * If the store cannot be reached, this module reports `store_unavailable` and
 * the route answers 503 — it does NOT fall back to the in-memory bucket and it
 * does NOT call the provider. A preview opens a billed GPT-Live session; an
 * unreadable counter must not become an unlimited budget. This is the same
 * choice `voice_reserve` already makes for voice sessions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  THE SERVICE ROLE KEY NEVER LEAVES THE SERVER
 * ─────────────────────────────────────────────────────────────────────────────
 * It is read from the environment here, used as a request header to Supabase,
 * and never returned, logged, or echoed in an error body.
 */

import type { AccessEnv } from "./access.js";

/**
 * A counter round trip is a few milliseconds; anything slower is an outage, not
 * slowness. Kept short on purpose: this is bookkeeping, not a conversation, and
 * the user should not wait for it.
 */
export const PREVIEW_STORE_TIMEOUT_MS = 5_000;

/**
 * New previews per account per day (UTC), all voices combined.
 *
 * The catalogue holds 28 voices; 40 covers auditioning every one of them plus a
 * few re-listens that missed the client cache. Re-listening to a cached sample
 * costs nothing and never reaches this counter.
 */
export const PREVIEW_DAILY_LIMIT = 40;

export type PreviewClaim =
  /** A credit was consumed. */
  | { ok: true; remaining: number; used: number; resetAt: string }
  /** The daily ceiling is reached; nothing was consumed. */
  | { ok: false; reason: "preview_limit"; used: number; limit: number; resetAt: string }
  /** The store could not be reached or answered nonsense. Fail closed. */
  | { ok: false; reason: "store_unavailable"; detail: string };

type ClaimBody = {
  ok?: unknown;
  used?: unknown;
  limit?: unknown;
  remaining?: unknown;
  reset_at?: unknown;
  kind?: unknown;
};

function asInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

/**
 * Consume one preview credit for a VERIFIED account id.
 *
 * `userId` must come from `authorizeRequest`, never from the request body: the
 * whole point of a server-side counter is that a client cannot choose whose
 * budget it spends.
 */
export async function claimPreview(
  config: AccessEnv,
  userId: string,
  options: { limit?: number; nowMs?: number; timeoutMs?: number } = {},
): Promise<PreviewClaim> {
  const limit = Math.max(1, Math.trunc(options.limit ?? PREVIEW_DAILY_LIMIT));
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PREVIEW_STORE_TIMEOUT_MS);

  try {
    const upstream = await fetch(`${config.url.replace(/\/+$/, "")}/rest/v1/rpc/preview_claim`, {
      method: "POST",
      headers: {
        apikey: config.serviceRoleKey,
        Authorization: `Bearer ${config.serviceRoleKey}`,
        "Content-Type": "application/json",
        // The RPC returns a single jsonb value, not a row set.
        Accept: "application/json",
      },
      body: JSON.stringify({ p_user_id: userId, p_limit: limit, p_now: nowIso }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      // The body may quote SQL; it is logged nowhere and returned nowhere.
      return {
        ok: false,
        reason: "store_unavailable",
        detail: `preview_claim answered ${upstream.status}`,
      };
    }

    const payload = (await upstream.json().catch(() => null)) as ClaimBody | ClaimBody[] | null;
    // PostgREST wraps a scalar jsonb result in a one-element array.
    const body = Array.isArray(payload) ? payload[0] : payload;
    if (!body || typeof body !== "object") {
      return { ok: false, reason: "store_unavailable", detail: "preview_claim returned no body" };
    }

    if (body.ok === true) {
      return {
        ok: true,
        used: asInt(body.used, 1),
        remaining: asInt(body.remaining, 0),
        resetAt: asString(body.reset_at, ""),
      };
    }

    if (body.kind === "preview_limit") {
      return {
        ok: false,
        reason: "preview_limit",
        used: asInt(body.used, limit),
        limit: asInt(body.limit, limit),
        resetAt: asString(body.reset_at, ""),
      };
    }

    // `ok: false` without a recognised kind means the RPC changed shape under
    // us. Treating it as "granted" would be the dangerous reading.
    return {
      ok: false,
      reason: "store_unavailable",
      detail: "preview_claim returned an unrecognised verdict",
    };
  } catch (error) {
    return {
      ok: false,
      reason: "store_unavailable",
      detail: controller.signal.aborted ? "preview_claim timed out" : "preview_claim unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Seconds until the counter rolls over, for a `Retry-After` that is exact
 * rather than a guessed 3600. Falls back to the next UTC midnight.
 */
export function retryAfterSeconds(resetAt: string, nowMs = Date.now()): number {
  const target = Date.parse(resetAt);
  if (!Number.isFinite(target)) {
    const midnight = new Date(nowMs);
    midnight.setUTCHours(24, 0, 0, 0);
    return Math.max(1, Math.ceil((midnight.getTime() - nowMs) / 1000));
  }
  return Math.max(1, Math.ceil((target - nowMs) / 1000));
}
