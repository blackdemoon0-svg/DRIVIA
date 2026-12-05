/**
 * Voice previews — a REAL sample of the voice the user is about to pick.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY THIS ROUTE EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * The picker used to say "previews are not available yet". That was honest but
 * useless: choosing between 22 voices by reading three adjectives ("Français ·
 * voix féminine") is guesswork. This route makes the choice real.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY NOT THE TEXT-TO-SPEECH ENDPOINT
 * ─────────────────────────────────────────────────────────────────────────────
 * It would have been the obvious shortcut, and it would have been a lie. The
 * GPT-Live voices (brise, vesper, quartz…) are **not** the TTS voices (alloy,
 * nova, onyx…). A sample rendered by gpt-4o-mini-tts with a voice named
 * "alloy" would not sound like brise — the user would pick a voice on the
 * strength of a recording of a different one.
 *
 * So the sample is produced by a REAL GPT-Live session, the exact model and the
 * exact `audio.output.voice` a conversation uses. What you hear is what you get.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHO MAY ASK, AND HOW OFTEN
 * ─────────────────────────────────────────────────────────────────────────────
 * A preview costs a billed session, so it is NOT anonymous:
 *
 *   1. `authorizeRequest` — the same decision function `/api/chat` and
 *      `/api/voice-session` use. No token, invalid token, or unverifiable
 *      identity → 401/503, before any provider call.
 *   2. `consumePreviewCredit` — a per-account token bucket, consumed in the same
 *      call that decides, so two concurrent requests cannot both pass.
 *      Exhausted → 429 with `Retry-After`.
 *
 * A Découverte account IS allowed to listen: choosing a voice is precisely what
 * a user without Voice Live minutes needs to do. What it does NOT get is Voice
 * Live minutes — this route never touches `voice_usage_daily`, never calls
 * `voice_reserve`, and grants nothing. It spends only the preview credits above.
 */

import { authorizeRequest, IdentityUnavailableError, readAccessEnv } from "../server/access.js";
import { consumePreviewCredit } from "../server/previewLimit.js";
import { DEFAULT_VOICE_ID, resolveVoice } from "../server/ai/voiceCatalog.js";
import { buildPreviewSessionConfig } from "./_previewConfig.js";

/**
 * The provider answers in a handful of seconds; anything beyond this is an
 * outage, not slowness. Kept well under the platform's function limit so the
 * failure is reported as our timeout, not as a gateway error.
 */
const PROVIDER_TIMEOUT_MS = 20_000;

/**
 * A hostile client could send a megabyte of SDP. The real offer for a single
 * audio transceiver is a few kilobytes; this bound is generous by an order of
 * magnitude and still refuses abuse before any network call.
 */
const MAX_SDP_CHARACTERS = 64 * 1024;

type PreviewRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};

type PreviewResponse = {
  status(code: number): PreviewResponse;
  json(body: unknown): void;
  setHeader?(name: string, value: string): void;
};

function bodyRecord(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

/**
 * First non-empty value among the accepted names.
 *
 * The `VEYDRIVO_*` and `DRIVIA_*` names are kept as fallbacks: an environment
 * configured before the rename must keep working, and a preview failing while
 * chat works would be an inexplicable regression.
 */
function readEnvVar(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function readRequestHeader(request: PreviewRequest, name: string): string | null {
  const headers = request.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === "string" && value ? value : null;
}

/**
 * The provider base URL, with the same fallback chain as `/api/voice-session`.
 */
function providerBaseUrl(): string {
  return (
    readEnvVar("VEYVRO_AI_BASE_URL", "VEYDRIVO_AI_BASE_URL", "DRIVIA_AI_BASE_URL") ||
    "https://api.openai.com/v1"
  );
}

/**
 * Stable, non-reversible per-account tag for the provider's safety tooling.
 *
 * Derived from the VERIFIED user id, never from the raw bearer token: the token
 * is a credential, and a credential must not be forwarded anywhere — not even
 * hashed into a header — once it has served its purpose of proving identity.
 */
function safetyIdentifier(userId: string): string {
  let hash = 0;
  for (let index = 0; index < userId.length; index += 1) {
    hash = (hash * 31 + userId.charCodeAt(index)) >>> 0;
  }
  return `u_${hash.toString(16)}`;
}

export default async function handler(request: PreviewRequest, response: PreviewResponse) {
  if (request.method !== "POST") {
    return response.status(405).json({ error: "Only POST requests are supported." });
  }

  // ── 1. Identity, before anything that costs money ────────────────────────
  const access = await authorizeRequest(readRequestHeader(request, "authorization")).catch(
    (error: unknown) => {
      if (error instanceof IdentityUnavailableError) return { identityUnavailable: error.message } as const;
      throw error;
    },
  );
  if ("identityUnavailable" in access) {
    return response.status(503).json({ code: "identity_unavailable", error: access.identityUnavailable });
  }
  if (!access.ok) {
    // 401 without a token, 401 for an invalid one, 503 when the account service
    // is unreachable. Never a preview without a resolved account.
    return response.status(access.status).json({ error: access.error, code: access.code });
  }

  // ── 2. Per-account budget, consumed atomically with the decision ─────────
  const credit = consumePreviewCredit(access.userId);
  if (!credit.ok) {
    response.setHeader?.("Retry-After", String(credit.retryAfterSeconds));
    return response.status(429).json({
      code: "preview_rate_limited",
      error:
        "Trop d'aperçus vocaux en peu de temps. Réessayez dans un moment. / Too many voice previews. Please retry later.",
      limit: credit.limit,
      retryAfterSeconds: credit.retryAfterSeconds,
    });
  }

  // ── 3. Configuration ─────────────────────────────────────────────────────
  // `authorizeRequest` already proved the account service is configured; the
  // provider key is a separate requirement and must fail before the call.
  const apiKey = readEnvVar("VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY");
  if (!apiKey) {
    return response.status(503).json({
      code: "missing_api_key",
      error: "VEYVRO's AI provider is not configured. Set VEYVRO_AI_API_KEY on the server.",
    });
  }
  // The store is not used by a preview, but an environment without it would mean
  // this deployment cannot run voice at all: better to say so than to open a
  // session the rest of the feature cannot follow up.
  if (!readAccessEnv()) {
    return response.status(503).json({
      code: "not_configured",
      error: "VEYVRO's voice store is not configured on the server.",
    });
  }

  // ── 4. Request shape ─────────────────────────────────────────────────────
  const body = bodyRecord(request.body);
  const sdp = typeof body.sdp === "string" ? body.sdp.trim() : "";
  if (!sdp || sdp.length > MAX_SDP_CHARACTERS) {
    return response.status(400).json({
      code: "invalid_offer",
      error: "A WebRTC session description (SDP offer) is required.",
    });
  }

  // An unknown id is replaced by the default rather than forwarded: the picker
  // only offers catalogue ids, so a mismatch means a tampered request or a
  // catalogue that changed under a cached page. `sampleVoice` tells the client
  // which voice it is *actually* hearing — never claim a voice we did not use.
  const requested = resolveVoice(body.voice);
  const fallbackVoice = resolveVoice(DEFAULT_VOICE_ID);
  if (!fallbackVoice) {
    return response.status(500).json({
      code: "catalogue_broken",
      error: "The voice catalogue is missing its default voice.",
    });
  }
  const voice = requested ?? fallbackVoice;

  // ── 5. The billed call ───────────────────────────────────────────────────
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  try {
    const upstream = await fetch(`${providerBaseUrl().replace(/\/+$/, "")}/live/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": safetyIdentifier(access.userId),
      },
      body: JSON.stringify({
        session: buildPreviewSessionConfig(voice),
        transport: { type: "webrtc", sdp },
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      // The provider's body may echo configuration; it is logged nowhere and
      // returned nowhere. The status alone is enough to act on.
      return response.status(502).json({
        code: "provider_rejected",
        error:
          upstream.status === 401 || upstream.status === 403
            ? "The voice provider rejected the server's API key."
            : "The voice provider refused the preview session.",
      });
    }

    const payload = (await upstream.json().catch(() => null)) as
      | { transport?: { sdp?: unknown } }
      | null;

    const answerSdp = typeof payload?.transport?.sdp === "string" ? payload.transport.sdp : "";
    if (!answerSdp) {
      return response.status(502).json({
        code: "provider_error",
        error: "The voice provider returned no session description.",
      });
    }

    // Deliberately NOT returned to the browser: the provider session id is a
    // handle to a session the client cannot close or query, so publishing it
    // would be exposure without use. The sample is identified by its voice.
    return response.status(200).json({
      sdp: answerSdp,
      // Which voice the sample really uses, so the picker can label it truthfully
      // even when the requested id had to be replaced.
      sampleVoice: voice.id,
      // The sample length the client MUST enforce; the server cannot close the
      // session itself, so this is the contract, and the client's own timer is
      // what honours it.
      maxSampleSeconds: 6,
      previewsLeft: credit.remaining,
    });
  } catch (error) {
    const aborted = controller.signal.aborted;
    void error;
    return response.status(504).json({
      code: aborted ? "timeout" : "provider_unreachable",
      error: aborted
        ? "The voice provider took too long to answer."
        : "The voice provider could not be reached.",
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Exported for tests: bounds that must never grow silently. */
export { MAX_SDP_CHARACTERS, PROVIDER_TIMEOUT_MS };
