import crypto from "node:crypto";
import { recordVoiceRejection } from "./voice-readiness.js";
import { checkOfferSdp, describeSdp } from "../server/webrtc/sdp.js";
import {
  firstEmptyStage,
  normalizeTraceId,
  probeSdp,
  traceLine,
  type TraceId,
} from "../server/webrtc/trace.js";
import { authorizeRequest, IdentityUnavailableError, readAccessEnv } from "../server/access.js";
import {
  activateVoiceSession,
  readVoiceSessionState,
  settleVoiceSeconds,
  refundVoiceReservation,
  reserveVoiceSeconds,
  VoiceStoreUnavailableError,
  type VoiceStoreEnv,
} from "../server/voiceUsage.js";
import { VOICE_MIN_RESERVATION_SECONDS, VOICE_RESERVATION_TTL_SECONDS } from "../server/quotas.js";
import { buildLiveSessionConfig, buildSessionInput } from "./_liveConfig.js";
import {
  LIVE_MAX_SESSION_SECONDS,
  selectVoice,
  type LiveVoice,
} from "../server/ai/voiceCatalog.js";

/**
 * Start a GPT-Live WebRTC session.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  THE KEY NEVER LEAVES THIS FILE
 * ─────────────────────────────────────────────────────────────────────────────
 * The browser creates an SDP offer and posts it here. This route authenticates
 * the caller, checks the plan and the voice allowance, then exchanges the offer
 * for an answer with `POST /v1/live/sessions` using the project API key. The
 * browser only ever receives the SDP answer.
 *
 * The session configuration — model, voice, instructions, delegation target — is
 * built server-side (`server/liveConfig.ts`). The request cannot influence it
 * beyond the voice id, which is validated against the catalogue.
 *
 * Order of operations, and why:
 *   1. authentication — an anonymous caller must not consume anything;
 *   2. voice id validation — an unknown id is replaced by the default, and the
 *      fact is reported so the client can correct its stored preference;
 *   3. plan rights — the allowance comes from the plan table, and a plan with
 *      no usable allowance refuses before any provider call, so a refused
 *      request costs nothing. Voice Live is now part of EVERY plan, Découverte
 *      included: the plan sets how long a session may last, not whether one may
 *      start;
 *   4. quota reservation — seconds are reserved up front, IN POSTGRES, so the
 *      reservation is atomic and shared by every instance (migration
 *      20261125164744_voice_usage.sql). The database also refuses a second open session
 *      for the same account, which is what makes two tabs harmless;
 *   5. provider call — and, if it fails, the reservation is immediately given
 *      back: a failed session must not eat the user's allowance.
 *
 * The reservation now returns the session id, so this route no longer keeps a
 * registry of its own: the row in `voice_sessions` IS the record, and it
 * survives a cold start.
 */

type ApiRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};

type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export const config = {
  maxDuration: 30,
  api: { bodyParser: { sizeLimit: "512kb" } },
};

/** An SDP offer is a few kilobytes; anything far larger is not one. */
const MAX_SDP_CHARACTERS = 400_000;
const MAX_HISTORY_MESSAGES = 12;
const PROVIDER_TIMEOUT_MS = 20_000;

function readEnvVar(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function readRequestHeader(request: ApiRequest, name: string): string | null {
  const headers = request.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === "string" && value ? value : null;
}

function bodyRecord(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

/**
 * The store needs the project URL and the service role key.
 *
 * `readAccessEnv()` already validates all three Supabase variables; these two
 * are the subset the RPC calls use. Returns `null` when incomplete, so the
 * caller can answer 503 rather than half-working.
 */
function voiceStoreEnv(): VoiceStoreEnv | null {
  const env = readAccessEnv();
  if (!env) return null;
  return { url: env.url, serviceRoleKey: env.serviceRoleKey };
}

/**
 * Read prior conversation to seed the session.
 *
 * Only text is taken: the voice channel does not need attachments, and passing
 * images would cost tokens for something the user cannot see while speaking.
 */
function readHistory(body: unknown): Array<{ role: "user" | "assistant"; content: string }> {
  const raw = bodyRecord(body).history;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (message): message is { role: "user" | "assistant"; content: string } =>
        typeof message === "object" &&
        message !== null &&
        ((message as { role?: unknown }).role === "user" ||
          (message as { role?: unknown }).role === "assistant") &&
        typeof (message as { content?: unknown }).content === "string",
    )
    .map((message) => ({ role: message.role, content: message.content.trim() }))
    .filter((message) => message.content.length > 0)
    .slice(-MAX_HISTORY_MESSAGES);
}

/**
 * A stable, privacy-preserving identifier for OpenAI's safety monitoring.
 *
 * The documentation recommends hashing the user id rather than sending anything
 * identifying. The same value is used for every request of this account.
 */
export function safetyIdentifier(userId: string): string {
  return crypto.createHash("sha256").update(`veyvro:${userId}`, "utf8").digest("hex").slice(0, 64);
}

/**
 * The 201 body of `POST /v1/live/sessions`, as OpenAI documents it.
 *
 * It is NESTED — `{ session: { id }, transport: { type, sdp } }` — not flat.
 * Reading `payload.sdp` / `payload.id` yields `undefined` on every real
 * response, which the guard below turns into a systematic 502 and a provider
 * session identifier that is never stored.
 *
 * Source: Live API reference, `## Create session` example, and
 * `SessionForkResponse` (`session: object { id }` + `transport: object { sdp,
 * type }`). The WebRTC guide repeats it: "Read `result.session.id` and pass
 * `result.transport.sdp` to `setRemoteDescription`".
 */
type LiveSessionPayload = {
  session?: { id?: unknown } | null;
  transport?: { sdp?: unknown; type?: unknown } | null;
};

/**
 * A validated provider answer: both fields read from their documented place.
 *
 * Validating strictly is deliberate. A 201 whose body does not carry both
 * values is not a usable session: without the SDP the browser cannot connect,
 * and without the session id the provider session can never be closed or
 * reconciled. Both cases must fail here, before `voice_activate`, so no
 * billable clock starts on an unusable session.
 */
type ParsedLiveSession = {
  sdp: string;
  providerSessionId: string;
};

export function parseLiveSessionPayload(
  payload: unknown,
): { ok: true } & ParsedLiveSession | { ok: false; missing: "transport.sdp" | "session.id" } {
  const body = (payload ?? {}) as LiveSessionPayload;
  const sdp = typeof body?.transport?.sdp === "string" ? body.transport.sdp : "";
  if (!sdp.trim()) return { ok: false, missing: "transport.sdp" };

  const providerSessionId = typeof body?.session?.id === "string" ? body.session.id : "";
  if (!providerSessionId.trim()) return { ok: false, missing: "session.id" };

  return { ok: true, sdp, providerSessionId };
}

/**
 * Exchange the browser's SDP offer for an SDP answer.
 *
 * Extracted so the tests can exercise the call without a route, and so the
 * provider error mapping stays in one place.
 */
/**
 * Make sure the session is activated, and report what is ACTUALLY true.
 *
 * Three outcomes, and the distinction is the whole point:
 *
 *   • `active`  — the database says the row is active (`started_at` set), so the
 *                 clock runs and the reservation must not be released;
 *   • `pending` — the database, read AFTER the doubt, still says the activation
 *                 never landed. The reservation is genuinely unused;
 *   • `unknown` — the read itself failed. Nothing is known, so nothing is
 *                 decided; the caller must not refund.
 *
 * `voice_activate` is idempotent: calling it again returns `already_active`
 * without moving `started_at`, so a retry after a lost response cannot shorten
 * the billed duration.
 */
async function ensureActivated(
  storeEnv: VoiceStoreEnv,
  options: {
    userId: string;
    sessionId: string;
    maxSessionSeconds: number;
    providerSessionId: string | null;
  },
): Promise<{ outcome: "active" | "pending" | "unknown"; state: string }> {
  try {
    const activation = await activateVoiceSession(storeEnv, {
      userId: options.userId,
      sessionId: options.sessionId,
      maxSessionSeconds: options.maxSessionSeconds,
      providerSessionId: options.providerSessionId,
    });
    if (activation.kind === "activated" || activation.kind === "already_active") {
      return { outcome: "active", state: "active" };
    }
    // `not_pending` / `unknown_session`: the row is in a state we did not
    // expect. Do not assume anything — read it.
  } catch (error) {
    if (!(error instanceof VoiceStoreUnavailableError)) throw error;
    // The response was lost. The activation may well have landed.
  }

  // DOUBT: re-read the row before any compensating action.
  try {
    const state = await readVoiceSessionState(storeEnv, {
      userId: options.userId,
      sessionId: options.sessionId,
    });
    if (!state.found) return { outcome: "unknown", state: "unknown_session" };
    if (state.action === "settle") return { outcome: "active", state: state.state };
    if (state.action === "refundable") return { outcome: "pending", state: state.state };
    return { outcome: "pending", state: state.state };
  } catch (error) {
    if (!(error instanceof VoiceStoreUnavailableError)) throw error;
    return { outcome: "unknown", state: "unknown" };
  }
}

/**
 * Sérialise le corps `POST /v1/live/sessions` — et **vérifie les octets**.
 *
 * Le SDP était déjà validé en amont, mais rien ne contrôlait le résultat de la
 * sérialisation : une valeur qui deviendrait `""` ou disparaîtrait en route
 * (clé dupliquée, `undefined`, conversion) ne se verrait qu'auprès du
 * fournisseur, sous la forme `failed to unmarshal SDP: EOF`.
 *
 * La vérification porte donc sur le corps SÉRIALISÉ, relu : c'est le seul
 * contrôle qui parle des octets réellement transmis.
 */
export function serializeLiveSessionBody(
  sessionConfig: Record<string, unknown>,
  input: unknown[],
  sdp: string,
): string {
  const body = JSON.stringify({
    session: input.length > 0 ? { ...sessionConfig, input } : sessionConfig,
    transport: { type: "webrtc", sdp },
  });

  // Relecture : ce qui a été écrit est-il ce qui sera lu ?
  let parsed: { transport?: { sdp?: unknown } } | null = null;
  try {
    parsed = JSON.parse(body) as { transport?: { sdp?: unknown } } | null;
  } catch {
    parsed = null;
  }
  const sent = typeof parsed?.transport?.sdp === "string" ? parsed.transport.sdp : "";
  // `trim()` ne sert QU'À déceler le vide : la valeur comparée reste brute,
  // sinon un SDP terminé par CRLF serait déclaré altéré.
  if (!sent.trim() || sent !== sdp) {
    // Une erreur interne, pas un refus utilisateur : elle doit être bruyante.
    throw new LivePayloadSerializationError(
      "transport.sdp absent ou altéré après sérialisation du corps fournisseur.",
    );
  }
  return body;
}

/** Le corps fournisseur ne portait pas le SDP attendu : bug interne, jamais silencieux. */
export class LivePayloadSerializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LivePayloadSerializationError";
  }
}

export async function createLiveSession(options: {
  apiKey: string;
  baseUrl: string;
  sdp: string;
  voice: LiveVoice;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  userId: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; sdp: string; providerSessionId: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  const sessionConfig = buildLiveSessionConfig(options.voice);
  const input = buildSessionInput(options.history);

  try {
    const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/, "")}/live/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": safetyIdentifier(options.userId),
      },
      // ── Le corps HTTP, construit et vérifié en une fois ──────────────────
      //
      // `transport.sdp` reçoit `options.sdp` TEL QUEL. `JSON.stringify` peut
      // rendre `""` pour `undefined`, mais pas pour une chaîne non vide : la
      // seule façon d'envoyer un SDP vide est donc de le passer vide. On le
      // vérifie sur le corps SÉRIALISÉ, pas sur la variable d'entrée — c'est
      // le seul contrôle qui porte sur les octets réellement envoyés.
      body: serializeLiveSessionBody(sessionConfig, input, options.sdp),
      signal: controller.signal,
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      return classifyLiveError(response.status, payload);
    }

    const payload = (await response.json().catch(() => null)) as unknown;
    const parsed = parseLiveSessionPayload(payload);
    if (!parsed.ok) {
      // Two distinct failures, one code: the provider answered 2xx but the body
      // is unusable. Reported separately in the message so a support engineer
      // knows which field was missing, without ever echoing the body itself.
      return {
        ok: false,
        status: 502,
        code: "provider_error",
        error:
          parsed.missing === "transport.sdp"
            ? "Le fournisseur vocal n'a pas renvoyé de description de session. / The voice provider returned no session description."
            : "Le fournisseur vocal n'a pas renvoyé d'identifiant de session. / The voice provider returned no session identifier.",
      };
    }
    return {
      ok: true,
      sdp: parsed.sdp,
      providerSessionId: parsed.providerSessionId,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        status: 504,
        code: "timeout",
        error:
          "Le fournisseur vocal a mis trop de temps à répondre. Réessayez. / The voice provider took too long to respond. Please try again.",
      };
    }
    void error;
    return {
      ok: false,
      status: 502,
      code: "provider_error",
      error:
        "Le service vocal est temporairement indisponible. / The voice service is temporarily unavailable.",
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Map an upstream failure to the code the interface already understands. */
/**
 * Journal serveur d'un refus du fournisseur — expurgé et borné.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CETTE FONCTION EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * La route ne journalisait RIEN. Quand le fournisseur refusait une session, son
 * `message` et son `param` — les deux seules informations qui permettent de
 * corriger — disparaissaient avec la requête. Il ne restait que ce que le client
 * affichait, et un diagnostic devenait impossible.
 *
 * Ce qui est journalisé : le statut, `error.type`, `error.code`, `error.param`,
 * et `error.message` tronqué puis expurgé. Ce qui ne l'est JAMAIS : la clé, les
 * en-têtes d'autorisation, le SDP, l'identifiant de sécurité, l'identifiant
 * utilisateur.
 *
 * Le message du fournisseur peut citer la valeur fautive — par exemple
 * « Invalid value: 'sk-…' » si un secret était mal placé. Il est donc expurgé
 * avant d'être écrit, avec des motifs précis, puis tronqué à 300 caractères.
 */
export function safeProviderLogLine(
  status: number,
  payload: unknown,
): string {
  const rawError =
    typeof payload === "object" && payload !== null && "error" in payload
      ? (payload as { error?: unknown }).error
      : null;
  const obj =
    typeof rawError === "object" && rawError !== null
      ? (rawError as Record<string, unknown>)
      : {};
  const pick = (key: string, max: number): string => {
    const value = obj[key];
    if (typeof value !== "string" || !value) return "-";
    return redactProviderText(value).slice(0, max);
  };
  return [
    `voice_provider_rejected status=${status}`,
    `type=${pick("type", 60)}`,
    `code=${pick("code", 60)}`,
    `param=${pick("param", 120)}`,
    `message="${pick("message", 300)}"`,
  ].join(" ");
}

/**
 * Retire d'un texte tout ce qui pourrait être un secret ou une donnée personnelle.
 *
 * Volontairement conservateur : dans le doute, on masque. Un message tronqué
 * reste utile ; un secret journalisé ne peut plus être retiré des logs.
 */
export function redactProviderText(text: string): string {
  return text
    // Clés d'API, quel que soit leur préfixe connu.
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, "[clé masquée]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "[autorisation masquée]")
    // JWT (trois segments base64url) : jeton d'accès Supabase, entre autres.
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[jeton masqué]")
    // Adresses e-mail.
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[e-mail masqué]")
    // Un SDP collé dans un message d'erreur (lignes v=0 / m=audio / a=).
    .replace(/v=0[\s\S]*/g, "[sdp masqué]")
    // UUID (identifiants de session, d'utilisateur).
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id masqué]")
    // Retours à la ligne : un log tient sur une ligne, donc sur une entrée.
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyLiveError(
  status: number,
  payload: unknown,
): { ok: false; status: number; code: string; error: string; param?: string | null } {
  const rawError =
    typeof payload === "object" && payload !== null && "error" in payload
      ? (payload as { error?: unknown }).error
      : null;
  const errorObj =
    typeof rawError === "object" && rawError !== null
      ? (rawError as Record<string, unknown>)
      : null;

  // Une seule ligne par refus, expurgée et bornée. Sans elle, le détail du
  // fournisseur disparaît avec la requête et aucun diagnostic n'est possible.
  try {
    console.warn(safeProviderLogLine(status, payload));
    // Et une trace consultable sans accès aux logs, publiée par
    // /api/voice-readiness. Jamais de valeur : le texte est déjà expurgé.
    const errObj =
      typeof rawError === "object" && rawError !== null
        ? (rawError as Record<string, unknown>)
        : {};
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    recordVoiceRejection({
      at: new Date().toISOString(),
      status,
      type: str(errObj.type),
      code: str(errObj.code),
      param: str(errObj.param),
      message: redactProviderText(str(errObj.message)),
    });
  } catch {
    // La journalisation ne doit jamais faire échouer une requête vocale.
  }

  const upstreamCode = typeof errorObj?.code === "string" ? errorObj.code.toLowerCase() : "";
  const upstreamMessage =
    typeof errorObj?.message === "string" ? errorObj.message.toLowerCase() : "";
  // `param` NOMME le champ fautif (« session.audio.input »). C'est la seule
  // information qui permette de corriger sans deviner, et elle était ignorée :
  // le 400 était remplacé par un texte générique, sans être journalisé nulle
  // part. Trois tours de diagnostic ont été perdus à cause de cela.
  const upstreamParam =
    typeof errorObj?.param === "string" && /^[A-Za-z0-9_.\[\]]{1,120}$/.test(errorObj.param)
      ? errorObj.param
      : "";

  if (status === 401 || upstreamCode === "invalid_api_key") {
    return {
      ok: false,
      status: 502,
      code: "invalid_api_key",
      error:
        "Clé API invalide ou rejetée par le fournisseur. Vérifiez VEYVRO_AI_API_KEY sur le serveur. / The provider rejected its API key. Check VEYVRO_AI_API_KEY on the server.",
    };
  }
  if (
    status === 402 ||
    upstreamCode === "insufficient_quota" ||
    (status === 429 && (upstreamMessage.includes("quota") || upstreamMessage.includes("billing")))
  ) {
    return {
      ok: false,
      status: 429,
      code: "insufficient_quota",
      error:
        "Quota API insuffisant ou facturation inactive sur le compte du fournisseur. / Insufficient API quota or inactive billing on the provider account.",
    };
  }
  if (status === 429) {
    return {
      ok: false,
      status: 429,
      code: "rate_limited",
      error:
        "Limite de débit atteinte auprès du fournisseur vocal. Réessayez dans un instant. / The voice provider is rate limited. Try again shortly.",
    };
  }
  if (
    status === 403 ||
    upstreamCode === "model_not_found" ||
    (status === 404 && upstreamMessage.includes("model")) ||
    upstreamMessage.includes("not available")
  ) {
    return {
      ok: false,
      status: 502,
      code: "voice_unavailable",
      error:
        "La conversation vocale n'est pas disponible pour ce compte (modèle ou voix non autorisé). / Voice conversation is not available for this account (model or voice not enabled).",
    };
  }
  if (status === 404 || status === 405) {
    // Un 404/405 ne vient pas du modèle : l'URL appelée n'existe pas. Le cas
    // courant est `VEYVRO_AI_BASE_URL` sans `/v1`, qui produisait « service
    // temporairement indisponible » — un message qui n'aide personne.
    return {
      ok: false,
      status: 502,
      code: "provider_misconfigured",
      error:
        "L'adresse du fournisseur vocal est incorrecte (elle doit finir par /v1). Vérifiez VEYVRO_AI_BASE_URL. / The voice provider URL is wrong (it must end with /v1). Check VEYVRO_AI_BASE_URL.",
    };
  }
  if (status === 400) {
    // Le fournisseur a dit CE QUI est invalide. On le transmet au lieu de
    // l'effacer : sans `param`, l'exploitant ne peut que deviner.
    const field = upstreamParam ? ` Champ refusé : ${upstreamParam}.` : "";
    const detail = typeof errorObj?.message === "string" ? ` (${errorObj.message})` : "";
    return {
      ok: false,
      status: 400,
      code: "invalid_session",
      param: upstreamParam || null,
      error:
        `La demande de session vocale est invalide.${field} / The voice provider rejected the session request.${field}${detail}`,
    };
  }
  return {
    ok: false,
    status: 502,
    code: "provider_error",
    error:
      "Le service vocal est temporairement indisponible. / The voice service is temporarily unavailable.",
  };
}

export default async function handler(request: ApiRequest, response: ApiResponse) {
  if (request.method !== "POST") {
    return response.status(405).json({ error: "Only POST requests are supported." });
  }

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
    return response.status(access.status).json({ error: access.error, code: access.code });
  }

  const body = bodyRecord(request.body);

  // ── Étape 1/3 : ce que L'API reçoit réellement ────────────────────────────
  //
  // L'identifiant de trace est fabriqué par le NAVIGATEUR et voyage dans le
  // corps : c'est ce qui permet de recoller les trois étapes (navigateur, API,
  // fournisseur) d'une même requête, sans jamais journaliser le SDP.
  const trace: TraceId = normalizeTraceId(body.trace);
  const receivedSdp = probeSdp(body.sdp);
  try {
    console.warn(traceLine(trace, "api", receivedSdp));
  } catch {
    /* la journalisation ne doit jamais faire échouer la requête */
  }

  // ── Le SDP est validé ICI, avant toute réservation et tout appel fournisseur ─
  //
  // La vérification précédente ne regardait que « chaîne non vide ». Une offre
  // sans ligne `v=`, ou sans aucun candidat ICE, la traversait donc entièrement
  // et n'échouait qu'auprès du fournisseur — sur une session déjà facturée, avec
  // `failed to unmarshal SDP: EOF` pour seul message.
  //
  // `checkOfferSdp` distingue quatre causes (absente, vide, malformée,
  // incomplète) et ne renvoie que des indicateurs : jamais le contenu, jamais
  // une adresse IP. Le SDP n'entre dans aucun journal.
  const offer = checkOfferSdp(body.sdp);
  const offerShape = describeSdp(body.sdp);
  if (!offer.ok) {
    // Une ligne, expurgée par construction : longueur et compteurs seulement.
    try {
      console.warn(
        `voice_offer_rejected problem=${offer.problem} length=${offerShape.length} ` +
          `candidates=${offerShape.candidates} audio=${offerShape.hasAudio} ` +
          `media=[${offerShape.media.join(",")}]`,
      );
    } catch {
      /* la journalisation ne doit jamais faire échouer la requête */
    }
    const explanation: Record<typeof offer.problem, string> = {
      missing: "Aucune description de session n'a été reçue.",
      empty: "La description de session reçue est vide.",
      malformed:
        "La description de session est illisible (il manque les lignes v= ou m=).",
      incomplete:
        "La description de session est incomplète : aucun candidat réseau (ICE) ou pas de piste audio.",
    };
    // ── Arrêt net : le SDP est inutilisable AVANT tout appel au fournisseur ──
    // L'étape fautive est nommée dans la réponse et dans le journal.
    response.setHeader("X-Voice-Trace", trace);
    response.setHeader("X-Voice-Stage", "api");
    return response.status(400).json({
      code: "invalid_offer",
      problem: offer.problem,
      trace,
      stage: "api",
      // Ce que le client doit faire dépend de la cause : une offre incomplète se
      // répare en attendant la fin de la collecte ICE, une offre vide en
      // recréant la connexion.
      retryable: offer.problem === "incomplete" || offer.problem === "missing",
      error: `${explanation[offer.problem]} Réessayez. / The session description was rejected before reaching the provider (${offer.problem}).`,
    });
  }
  const sdp = offer.sdp;
  if (sdp.length > MAX_SDP_CHARACTERS) {
    return response.status(400).json({
      code: "invalid_offer",
      problem: "empty",
      error: "La description de session est trop volumineuse. / The session description is too large.",
    });
  }

  // An unknown voice id is never forwarded: it would be an arbitrary string sent
  // to OpenAI with our key. It is replaced by the default, and the client is told
  // so it can repair the account preference.
  const { voice, rejectedRequest } = selectVoice(body.voice);

  const storeEnv = voiceStoreEnv();
  if (!storeEnv) {
    return response.status(503).json({
      code: "not_configured",
      error: "VEYVRO's voice store is not configured on the server.",
    });
  }

  const apiKey = readEnvVar("VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY");
  if (!apiKey) {
    // Checked BEFORE reserving: a missing key is a deployment fault, and it
    // must not leave a reservation to refund.
    return response.status(503).json({
      code: "missing_api_key",
      error: "VEYVRO's AI provider is not configured. Set VEYVRO_AI_API_KEY on the server.",
    });
  }

  // Reserved atomically in Postgres. The allowance is the plan's — 10 minutes on
  // Découverte and Plus, 30 on Pro — so every plan can open a session. Only an
  // allowance that is zero (or under the 60-second reservation floor) is refused,
  // by `voice_not_in_plan`, before any provider call.
  let reservation: Awaited<ReturnType<typeof reserveVoiceSeconds>>;
  try {
    reservation = await reserveVoiceSeconds(storeEnv, {
      userId: access.userId,
      allowanceSeconds: access.limits.voiceMinutesPerDay * 60,
      voiceId: voice.id,
      ttlSeconds: VOICE_RESERVATION_TTL_SECONDS,
      // THE ceiling, and the only one. It used to be sent as 3900 here while
      // `voice_settle` defaulted to 3600, so the same session could be billed two
      // different amounts depending on which path closed it. One constant now,
      // imported from `voiceCatalog.ts`, no default anywhere.
      maxSessionSeconds: LIVE_MAX_SESSION_SECONDS,
      minReservationSeconds: VOICE_MIN_RESERVATION_SECONDS,
    });
  } catch (error) {
    if (error instanceof VoiceStoreUnavailableError) {
      return response.status(503).json({ code: "voice_store_unavailable", error: error.message });
    }
    throw error;
  }

  if (!reservation.ok) {
    if (reservation.retryAfterSeconds > 0) {
      response.setHeader("Retry-After", String(reservation.retryAfterSeconds));
    }
    // `voice_session_open` is a 409: the account already has a live session.
    // Answering 429 would make the interface suggest waiting for a quota reset
    // when the real cause is a tab that is still open.
    const status =
      reservation.kind === "voice_not_in_plan"
        ? 403
        : reservation.kind === "voice_session_open"
          ? 409
          : 429;
    const error =
      reservation.kind === "voice_not_in_plan"
        ? "Votre formule n'inclut pas de conversation vocale. / Voice conversation is not included in your plan."
        : reservation.kind === "voice_session_open"
          ? "Une conversation vocale est déjà en cours sur ce compte. Terminez-la avant d'en ouvrir une autre. / A voice conversation is already running on this account."
          : `Vous avez atteint votre quota vocal de ${Math.floor(reservation.limitSeconds / 60)} minutes pour aujourd'hui. Il revient à minuit UTC. / You have reached your daily voice allowance of ${Math.floor(reservation.limitSeconds / 60)} minutes. It resets at midnight UTC.`;
    return response.status(status).json({
      code: reservation.kind,
      error,
      plan: access.plan,
      limit: Math.floor(reservation.limitSeconds / 60),
      used: Math.floor(reservation.usedSeconds / 60),
      retryAfterSeconds: reservation.retryAfterSeconds,
    });
  }

  const baseUrl =
    readEnvVar("VEYVRO_AI_BASE_URL", "VEYDRIVO_AI_BASE_URL", "DRIVIA_AI_BASE_URL") ||
    "https://api.openai.com/v1";

  // ── Étape 3/3 : ce qui partira réellement vers le fournisseur ─────────────
  //
  // Juste avant l'appel, on mesure `sdp` — la valeur exacte placée dans
  // `transport.sdp`. Si elle est vide ici, c'est que le SDP s'est perdu EN
  // AMONT, et l'étape fautive est nommée : on n'appelle pas le fournisseur
  // pour lui faire dire « unmarshal SDP: EOF » à notre place.
  const outgoingSdp = probeSdp(sdp);
  const lossyStage = firstEmptyStage([
    { stage: "browser", probe: receivedSdp },
    { stage: "api", probe: outgoingSdp },
  ]);
  try {
    console.warn(traceLine(trace, "provider", { ...outgoingSdp, detail: "pre_call" }));
  } catch {
    /* jamais bloquant */
  }
  if (lossyStage || !outgoingSdp.present) {
    response.setHeader("X-Voice-Trace", trace);
    response.setHeader("X-Voice-Stage", lossyStage ?? "provider");
    return response.status(400).json({
      code: "invalid_offer",
      problem: "empty",
      trace,
      stage: lossyStage ?? "provider",
      retryable: true,
      error:
        "La description de session s'est perdue avant l'envoi au fournisseur. Aucun appel n'a été effectué. / The session description was lost before reaching the provider; no call was made.",
    });
  }

  const created = await createLiveSession({
    apiKey,
    baseUrl,
    sdp,
    voice,
    history: readHistory(request.body),
    userId: access.userId,
  });

  if (!created.ok) {
    // ── Le diagnostic doit survivre au chemin de retour ──────────────────────
    // Le corps de la réponse du fournisseur peut contenir des détails internes :
    // il n'est donc jamais renvoyé tel quel. Mais son `param` désigne un NOM DE
    // CHAMP de notre propre payload — filtré par `classifyLiveError` — et c'est
    // la seule information qui permette de corriger. On le transmet au client,
    // qui l'affiche, plutôt que de le perdre.
    if ("param" in created && created.param) {
      response.setHeader("X-Voice-Rejected-Param", String(created.param));
    }
    // A session that never started must not cost the user any of their minutes.
    // The refund is idempotent in the database, so a retried request cannot
    // give the reservation back twice.
    await refundVoiceReservation(storeEnv, {
      userId: access.userId,
      sessionId: reservation.sessionId,
    }).catch(() => null);
    if (created.status === 429) {
      response.setHeader("Retry-After", "5");
    }
    return response.status(created.status).json({ code: created.code, error: created.error });
  }

  // The provider answered: the conversation is about to start. Only now does
  // the billable clock start (`started_at`), so the SDP exchange — up to 20 s of
  // preparation — is not charged to the user.
  //
  // ───────────────────────────────────────────────────────────────────────────
  //  A LOST RESPONSE IS NOT A FAILED ACTIVATION
  // ───────────────────────────────────────────────────────────────────────────
  // `activateVoiceSession` can succeed in PostgreSQL and still throw here,
  // because the HTTP response was lost. Treating that throw as "activation
  // failed" and refunding released an ACTIVATED session — real time consumed,
  // never billed. Compensation must therefore start from a fact, not a guess:
  // after any doubt, re-read the row.
  const activation = await ensureActivated(storeEnv, {
    userId: access.userId,
    sessionId: reservation.sessionId,
    maxSessionSeconds: LIVE_MAX_SESSION_SECONDS,
    providerSessionId: created.providerSessionId,
  });

  if (activation.outcome === "unknown") {
    // The ledger is unreachable, so we cannot even tell whether the clock
    // started. Refunding here would be a guess with the user's minutes at
    // stake, so nothing is released: the pending lease (`voice_expire_stale`)
    // gives the reservation back on its own within VOICE_RESERVATION_TTL_SECONDS
    // if the activation never landed. The browser gets no SDP and the provider
    // session expires unused.
    return response.status(503).json({
      code: "voice_store_unavailable",
      error: "La conversation n'a pas pu être ouverte. Réessayez. / The voice session could not be opened. Please try again.",
    });
  }

  if (activation.outcome !== "active") {
    // Confirmed: the row never became active. The reservation is genuinely
    // unused, so releasing it is right — and `voice_refund` will refuse anyway
    // if our read turns out to have raced an activation.
    await refundVoiceReservation(storeEnv, {
      userId: access.userId,
      sessionId: reservation.sessionId,
    }).catch(() => null);
    return response.status(503).json({
      code: "voice_store_unavailable",
      error: "La conversation n'a pas pu être ouverte. Réessayez. / The voice session could not be opened. Please try again.",
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  //  IF THE BROWSER NEVER RECEIVES THE SDP, THE CLOCK IS STILL RUNNING
  // ───────────────────────────────────────────────────────────────────────────
  // The activation is recorded, so from PostgreSQL's point of view a billable
  // conversation exists. If the navigation fails here — the upload of the answer
  // is interrupted, the tab is suspended — nobody will call `/api/voice-end`,
  // and the session would stay `active` until its reservation elapses and
  // `voice_close_overdue` bills it in full.
  //
  // We cannot close the provider session from here: GPT-Live closes through the
  // `session.close` EVENT on the client's data channel, and `v1/live/sessions`
  // exposes no server-side close endpoint (the documented `hangup` belongs to
  // the Realtime API at `/v1/realtime/calls`, which this project does not use).
  // The provider session therefore expires on its own, unbilled by us.
  //
  // What we CAN do is settle immediately, so the user is charged the few
  // seconds actually measured rather than the whole reservation. This path is
  // deliberately narrow: it runs only when producing the 201 itself throws.
  const payload = {
    sessionId: reservation.sessionId,
    sdp: created.sdp,
    voice: {
      id: voice.id,
      label: voice.label,
      replacedInvalidRequest: rejectedRequest,
    },
    quota: {
      limitMinutes: Math.floor(access.limits.voiceMinutesPerDay),
      remainingSeconds: reservation.remainingSeconds,
      usedSeconds: reservation.usedSeconds,
      // What PostgreSQL actually granted, which may be far less than the
      // session ceiling when little credit is left. The browser ends the
      // conversation at this point instead of discovering the limit mid-sentence.
      maxSessionSeconds: reservation.maxSessionSeconds,
    },
  };

  try {
    return response.status(201).json(payload);
  } catch (error) {
    // The answer could not be handed to the browser: nobody will ever close
    // this session from the client. Settle now, so the charge is the measured
    // duration (a few seconds) rather than the whole reservation later.
    await settleVoiceSeconds(storeEnv, {
      userId: access.userId,
      sessionId: reservation.sessionId,
      maxSessionSeconds: LIVE_MAX_SESSION_SECONDS,
    }).catch(() => null);
    void error;
    return response.status(503).json({
      code: "voice_delivery_failed",
      error: "La conversation n'a pas pu être transmise au navigateur. Aucune minute n'a été décomptée au-delà du temps écoulé. / The voice session could not be delivered to the browser.",
    });
  }
}
