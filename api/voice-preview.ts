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
 *   2. `consumePreviewCredit` — a per-account token bucket in memory. It stops a
 *      tight loop without a network round trip, but it is PER INSTANCE: on a
 *      serverless platform the real ceiling would be `limit × instances`.
 *   3. `claimPreview` — the authoritative counter, a row in Postgres shared by
 *      every instance. It is what actually enforces 40 new previews per account
 *      per day. Exhausted → 429 with an exact `Retry-After`.
 *
 *      The store is consulted BEFORE the provider and FAIL-CLOSED: if it cannot
 *      be reached the route answers 503 and no GPT-Live session is opened. An
 *      unreadable counter must not become an unlimited budget.
 *
 * A Découverte account IS allowed to listen: choosing a voice is precisely what
 * a user without Voice Live minutes needs to do. What it does NOT get is Voice
 * Live minutes — this route never touches `voice_usage_daily`, never calls
 * `voice_reserve`, and grants nothing. It spends only the preview credits above,
 * which live in their own table (`preview_usage`) and are unrelated to quotas
 * or subscriptions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  A FAILED PROVIDER CALL STILL CONSUMED A CREDIT
 * ─────────────────────────────────────────────────────────────────────────────
 * The credit is taken before the call, on purpose. The alternative — refund on
 * failure — would let a client replay a request that fails late (a 502, a
 * timeout) and never pay, which is exactly the abuse the counter exists to stop.
 * A transient outage therefore costs the user one credit out of forty; that is a
 * bounded, honest trade, and it errs toward protecting the invoice.
 */

import { authorizeRequest, IdentityUnavailableError, readAccessEnv } from "../server/access.js";
import { consumePreviewCredit, refundPreviewCredit } from "../server/previewLimit.js";
import { claimPreview, retryAfterSeconds } from "../server/previewStore.js";
import { DEFAULT_VOICE_ID, resolveVoice } from "../server/ai/voiceCatalog.js";
import { buildPreviewSessionConfig } from "./_previewConfig.js";
import { checkOfferSdp } from "../server/webrtc/sdp.js";
import { firstEmptyStage, normalizeTraceId, probeSdp, traceLine } from "../server/webrtc/trace.js";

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

  // ── 1b. Configuration the counter itself depends on ──────────────────────
  // Read once and reused. `authorizeRequest` already proved this exists (it
  // answers 503 `not_configured` otherwise), so reaching here with null would
  // mean the environment changed mid-request: refuse rather than guess.
  const accessEnv = readAccessEnv();
  if (!accessEnv) {
    return response.status(503).json({
      code: "not_configured",
      error: "VEYVRO's voice store is not configured on the server.",
    });
  }

  // ── 2a. First curtain: in-memory bucket, no network round trip ───────────
  // It exists to absorb bursts inside ONE instance. It is not the authority;
  // the row read below is. Both must pass.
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

  // ── 2b. Authority: the shared counter, fail-closed ───────────────────────
  // Consulted BEFORE the provider call: no credit, no session. If Supabase is
  // unreachable the route refuses rather than granting a preview it cannot
  // account for. `access.userId` is the VERIFIED id — never a value from the
  // request body, so a client cannot spend another account's budget.
  const store = await claimPreview(accessEnv, access.userId);
  if (!store.ok) {
    if (store.reason === "store_unavailable") {
      // ── Aucune session n'a été ouverte : le crédit est rendu ────────────
      // Sans ce remboursement, chaque clic sur une voix débitait 1 des 40
      // crédits pour un aperçu qui n'a jamais existé. Le compteur ne
      // redescendait jamais, et l'utilisateur finissait par recevoir
      // « vos 40 aperçus du jour sont utilisés » après quelques essais
      // infructueux — un message qui désigne la mauvaise cause.
      refundPreviewCredit(access.userId);
      // La trace dit OÙ ça bloque : le compteur partagé, pas l'audio.
      response.setHeader?.("X-Voice-Stage", "preview_store");
      return response.status(503).json({
        code: "limiter_unavailable",
        stage: "preview_store",
        // Sans cette information, ce message ne se distingue pas d'une panne
        // audio : le diagnostic audio et les journaux seuls le révélaient.
        // `detail` ne contient qu'un statut HTTP ou une description figée
        // (`preview_claim answered 404`, `timed out`…) : jamais le corps, jamais
        // une clé, jamais une URL. Il ne sert qu'à distinguer « table absente »
        // d'une panne réseau — la seule information qui manquait.
        detail: store.detail,
        error:
          "Impossible de vérifier votre solde d'aperçus pour le moment. / The preview budget cannot be checked right now. Please retry shortly.",
      });
    }
    const retryAfter = retryAfterSeconds(store.resetAt);
    response.setHeader?.("Retry-After", String(retryAfter));
    return response.status(429).json({
      code: "preview_daily_limit",
      error:
        "Vous avez utilisé vos 40 aperçus du jour. Ils se réinitialisent à minuit UTC. / You have used today's 40 previews. They reset at midnight UTC.",
      limit: store.limit,
      used: store.used,
      retryAfterSeconds: retryAfter,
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

  // ── 4. Request shape ─────────────────────────────────────────────────────
  const body = bodyRecord(request.body);

  // ── Étape API de l'aperçu ─────────────────────────────────────────────────
  // Cette route a un SECOND chemin vers le fournisseur, et il était resté avec
  // la validation naïve d'origine : « chaîne non vide ». Une offre sans section
  // audio ou sans candidat ICE y passait donc encore, alors que la même offre
  // est refusée sur `/api/voice-session`. Le correctif précédent n'avait traité
  // qu'un seul des deux chemins.
  const trace = normalizeTraceId(body.trace);
  const receivedSdp = probeSdp(body.sdp);
  try {
    console.warn(traceLine(trace, "api", { ...receivedSdp, detail: "voice_preview" }));
  } catch {
    /* jamais bloquant */
  }

  const offer = checkOfferSdp(body.sdp);
  if (!offer.ok) {
    response.setHeader?.("X-Voice-Trace", trace);
    response.setHeader?.("X-Voice-Stage", "api");
    return response.status(400).json({
      code: "invalid_offer",
      problem: offer.problem,
      trace,
      stage: "api",
      retryable: offer.problem === "incomplete" || offer.problem === "missing",
      error: `La description de session est inutilisable (${offer.problem}). Aucun appel n'a été effectué. / The session description was rejected before reaching the provider.`,
    });
  }
  const sdp = offer.sdp;
  if (sdp.length > MAX_SDP_CHARACTERS) {
    return response.status(400).json({
      code: "invalid_offer",
      problem: "empty",
      error: "A WebRTC session description (SDP offer) is required.",
    });
  }

  // Même garantie qu'au-dessus : le SDP ne peut pas s'être vidé en route.
  const lossyStage = firstEmptyStage([
    { stage: "browser", probe: receivedSdp },
    { stage: "api", probe: probeSdp(sdp) },
  ]);
  if (lossyStage) {
    response.setHeader?.("X-Voice-Stage", lossyStage);
    return response.status(400).json({
      code: "invalid_offer",
      trace,
      stage: lossyStage,
      error: "La description de session s'est perdue avant l'envoi au fournisseur.",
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
        // `session.input` (porté par la config) est ce qui fait PARLER le
        // modèle. Sans lui, la session s'ouvre en écoute : aucun paquet audio
        // n'est émis, et l'aperçu reste muet malgré une connexion parfaitement
        // établie.
        session: buildPreviewSessionConfig(voice),
        transport: { type: "webrtc", sdp },
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      // The provider's body may echo configuration; it is logged nowhere and
      // returned nowhere. The status alone is enough to act on.
      //
      // 404/405 mean the URL itself is wrong (typically `VEYVRO_AI_BASE_URL`
      // without `/v1`). Reporting that as "the provider refused the session"
      // sends the owner looking at the key when the fault is the base URL.
      if (upstream.status === 404 || upstream.status === 405) {
        return response.status(502).json({
          code: "provider_misconfigured",
          error:
            "L'adresse du fournisseur vocal est incorrecte (elle doit finir par /v1). Vérifiez VEYVRO_AI_BASE_URL. / The voice provider URL is wrong (it must end with /v1). Check VEYVRO_AI_BASE_URL.",
        });
      }
      return response.status(502).json({
        code: "provider_rejected",
        error:
          upstream.status === 401 || upstream.status === 403
            ? "The voice provider rejected the server's API key. Check VEYVRO_AI_API_KEY on the server."
            : "The voice provider refused the preview session.",
      });
    }

    const payload = (await upstream.json().catch(() => null)) as
      | { transport?: { sdp?: unknown } }
      | null;

    const answerSdp =
      typeof payload?.transport?.sdp === "string" ? payload.transport.sdp : "";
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
      // The authoritative balance, not the in-memory guess.
      previewsLeft: store.remaining,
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
