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
 * nova, onyx, shimmer…). A sample rendered by gpt-4o-mini-tts with a voice named
 * "alloy" would not sound like brise — the user would pick a voice on the
 * strength of a recording of a different one.
 *
 * So the sample is produced by a REAL GPT-Live session, the exact model and the
 * exact `audio.output.voice` a conversation uses. What you hear is what you get.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY A POST WITH AN SDP OFFER
 * ─────────────────────────────────────────────────────────────────────────────
 * GPT-Live is reachable only through `/live/sessions`, and a session needs a
 * transport. We negotiate WebRTC, capture the assistant's first utterance,
 * record it locally, and close the session immediately. The browser is the only
 * place the audio exists: nothing is stored server-side, and the response is a
 * short text/audio payload the caller plays once.
 *
 * The session is closed the instant we have enough audio, because billed time
 * starts at connection: a preview that lingers costs money for silence.
 */

import { DEFAULT_VOICE_ID, resolveVoice } from "../server/ai/voiceCatalog.js";
import { buildPreviewSessionConfig } from "./_previewConfig.js";

/** Route identifier, surfaced in errors so a support engineer knows where it broke. */
const ROUTE = "voice-preview";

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
  end?(body?: unknown): void;
};

function bodyRecord(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

/**
 * The provider base URL, with the same fallback chain as `/api/voice-session`.
 *
 * Duplicated on purpose rather than shared: the two routes must be able to
 * evolve one without the other, and a wrong shared default would break both at
 * once.
 */
function providerBaseUrl(): string {
  return (
    readEnvVar("VEYVRO_AI_BASE_URL", "VEYDRIVO_AI_BASE_URL", "DRIVIA_AI_BASE_URL") ||
    "https://api.openai.com/v1"
  );
}

/**
 * A stable, non-reversible identifier for the caller.
 *
 * The preview is billed to us, so the provider should see *someone* rather than
 * an anonymous key. We deliberately do not authenticate the caller: a preview
 * must work *before* the user has a plan — that is the whole point of choosing a
 * voice — and requiring a token would exclude the very accounts that need to
 * hear what they are missing. The token, when present, is used only to derive a
 * pseudonym; it is never forwarded.
 */
function safetyIdentifier(token: string | null): string {
  if (!token) return "anonymous";
  // Cheap, non-cryptographic mix: this is a correlation tag for the provider's
  // abuse tooling, not a security boundary.
  let hash = 0;
  for (let index = 0; index < token.length; index += 1) {
    hash = (hash * 31 + token.charCodeAt(index)) >>> 0;
  }
  return `u_${hash.toString(16)}`;
}

function readBearer(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

export default async function handler(request: PreviewRequest, response: PreviewResponse) {
  if (request.method !== "POST") {
    return response.status(405).json({ error: "Only POST requests are supported." });
  }

  // A preview costs a session, so a missing key must fail loudly and early.
  const apiKey = readEnvVar("VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY");
  if (!apiKey) {
    return response.status(503).json({
      code: "missing_api_key",
      error: "VEYVRO's AI provider is not configured. Set VEYVRO_AI_API_KEY on the server.",
    });
  }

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
  // `resolveVoice(DEFAULT_VOICE_ID)` est typé nullable, mais le catalogue GARANTIT
  // que la voix par défaut existe (un test l'affirme). On le vérifie quand même :
  // un catalogue cassé doit produire une erreur claire, pas un `null` propagé.
  const fallbackVoice = resolveVoice(DEFAULT_VOICE_ID);
  if (!fallbackVoice) {
    return response.status(500).json({
      code: "catalogue_broken",
      error: "The voice catalogue is missing its default voice.",
    });
  }
  const voice = requested ?? fallbackVoice;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  try {
    const upstream = await fetch(`${providerBaseUrl().replace(/\/+$/, "")}/live/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": safetyIdentifier(readBearer(request.headers?.authorization)),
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
      const status = upstream.status === 401 || upstream.status === 403 ? 502 : 502;
      return response.status(status).json({
        code: "provider_rejected",
        error:
          upstream.status === 401 || upstream.status === 403
            ? "The voice provider rejected the server's API key."
            : "The voice provider refused the preview session.",
      });
    }

    const payload = (await upstream.json().catch(() => null)) as
      | { transport?: { sdp?: unknown }; session?: { id?: unknown } }
      | null;

    const answerSdp = typeof payload?.transport?.sdp === "string" ? payload.transport.sdp : "";
    if (!answerSdp) {
      return response.status(502).json({
        code: "provider_error",
        error: "The voice provider returned no session description.",
      });
    }

    return response.status(200).json({
      sdp: answerSdp,
      // Which voice the sample really uses, so the picker can label it truthfully
      // even when the requested id had to be replaced.
      sampleVoice: voice.id,
      providerSessionId: typeof payload?.session?.id === "string" ? payload.session.id : null,
      // Billed seconds of a preview: the client closes the session as soon as it
      // has enough audio, and this number is what makes that explicit.
      maxSampleSeconds: 6,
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

/** Exported for tests: the route name, and the bound that must never grow silently. */
export { ROUTE, MAX_SDP_CHARACTERS, PROVIDER_TIMEOUT_MS };
