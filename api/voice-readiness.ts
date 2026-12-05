/**
 * Voice readiness endpoint: which voice settings exist on THIS deployment?
 *
 * Why this route exists: the two symptoms reported from the preview
 * ("AI provider is not configured" and "the voice preview could not be played")
 * had to be diagnosed without ever reading a secret. Vercel's dashboard shows
 * variables per environment, but it does not say whether the deployment that is
 * actually serving traffic was built with them. This route answers exactly that
 * question from inside the running function.
 *
 * What it deliberately does NOT do:
 * - it never returns a value, a prefix, a suffix or a hash of a secret: only
 *   whether the variable is set, and how long it is (a length distinguishes
 *   "set but empty" from "set and plausible" without revealing anything);
 * - it never calls the voice provider, so it costs nothing and cannot start a
 *   billable session;
 * - it never reports the database host or any infrastructure detail;
 * - it sends `no-store`: an environment variable added in Vercel only reaches a
 *   NEW deployment, and this response must never be served from a cache that
 *   would hide that.
 *
 * A missing variable here is a deployment fact, not a user error: it lets the
 * owner add it in the right place instead of guessing.
 */

type ApiRequest = {
  method?: string;
};

type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

/** First defined, non-empty name among the accepted aliases. */
import { buildPreviewInput } from "./_previewConfig.js";

function envPresence(names: string[]): { name: string | null; present: boolean; length: number } {
  for (const name of names) {
    const raw = process.env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) {
      // Declared but empty — a distinct failure from "not declared at all".
      return { name, present: false, length: 0 };
    }
    return { name, present: true, length: trimmed.length };
  }
  return { name: null, present: false, length: 0 };
}

/**
 * A base URL is not secret (it is a public endpoint), so it is reported in full.
 * It is validated rather than trusted: the provider refuses a URL without
 * `/v1`, which used to surface as "the voice service is unavailable".
 */
function baseUrlReport(): {
  value: string;
  source: string;
  endsWithV1: boolean;
  overridden: boolean;
} {
  const declared = envPresence(["VEYVRO_AI_BASE_URL", "VEYDRIVO_AI_BASE_URL", "DRIVIA_AI_BASE_URL"]);
  const value = declared.present
    ? (process.env[declared.name as string] as string).trim()
    : "https://api.openai.com/v1";
  return {
    value,
    source: declared.present ? (declared.name as string) : "default",
    endsWithV1: /\/v1\/?$/.test(value),
    overridden: declared.present,
  };
}

/**
 * Dernier refus du fournisseur, gardé en mémoire de l'instance.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE N'EST PAS UN LOG
 * ─────────────────────────────────────────────────────────────────────────────
 * Les logs Vercel ne sont pas consultables depuis l'environnement de l'agent, et
 * l'exploitant n'a pas non plus à les fouiller pour savoir quel champ est refusé.
 * Ce module garde donc le DERNIER refus, expurgé, et cette route le publie :
 * le diagnostic devient visible là où l'on regarde déjà, sans accès aux logs.
 *
 * Limites assumées, énoncées plutôt que masquées :
 *  - une seule entrée, la plus récente : ce n'est pas un historique ;
 *  - par instance : une fonction « serverless » froide ne saura rien ;
 *  - jamais de valeur secrète : la ligne est déjà expurgée à la source.
 */
export type VoiceRejection = {
  at: string;
  status: number;
  type: string;
  code: string;
  param: string;
  message: string;
};

const MAX_FIELD = 300;
let lastRejection: VoiceRejection | null = null;

/** Appelé par la route vocale quand le fournisseur refuse. */
export function recordVoiceRejection(rejection: VoiceRejection): void {
  lastRejection = {
    at: rejection.at,
    status: rejection.status,
    type: (rejection.type || "-").slice(0, 60),
    code: (rejection.code || "-").slice(0, 60),
    param: (rejection.param || "-").slice(0, 120),
    message: (rejection.message || "-").slice(0, MAX_FIELD),
  };
}

/** Le dernier refus connu, ou `null` si aucun n'a eu lieu sur cette instance. */
export function lastVoiceRejection(): VoiceRejection | null {
  return lastRejection;
}

/** First defined, non-empty variable among aliases (same rule as the other routes). */
function readEnvVar(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * Does the preview limiter's table exist in the project this deployment uses?
 *
 * `claimPreview` fails CLOSED: if `preview_claim` or `preview_usage` is missing,
 * every preview answers 503 `limiter_unavailable` and the user is told the sample
 * could not be played. That is exactly what happened, and it was invisible: the
 * symptom looks like an audio problem.
 *
 * The check is a READ of zero rows (`limit=0`), so it consumes no preview credit
 * and starts no session. A 404 from PostgREST means the table is absent (code
 * PGRST205); any other answer means it exists, even when RLS hides its rows.
 * Only the project reference is reported — the project ref is public (it appears
 * in every browser request), never the host or a key.
 */
async function previewLimiterReport(): Promise<{
  projectRef: string | null;
  table: "present" | "absent" | "unknown";
  detail: string;
}> {
  const url = readEnvVar("SUPABASE_URL")?.replace(/\/+$/, "");
  const key = readEnvVar("SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY");
  const projectRef = url ? (/([a-z0-9]{20})\.supabase\.co$/.exec(url)?.[1] ?? null) : null;
  if (!url || !key) {
    return { projectRef, table: "unknown", detail: "SUPABASE_URL ou SUPABASE_ANON_KEY absente." };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${url}/rest/v1/preview_usage?select=user_id&limit=0`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: controller.signal,
      cache: "no-store",
    });
    if (res.status === 404) {
      return {
        projectRef,
        table: "absent",
        detail: "Table preview_usage absente : l'aperçu échouera en 503 limiter_unavailable. Migration à appliquer.",
      };
    }
    return {
      projectRef,
      table: "present",
      detail: `Table preview_usage présente (HTTP ${res.status}, 0 ligne lue, aucun crédit consommé).`,
    };
  } catch (error) {
    return { projectRef, table: "unknown", detail: `Lecture impossible : ${(error as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store, max-age=0");

  if (request.method && request.method !== "GET" && request.method !== "HEAD") {
    response.status(405).json({ error: "Only GET requests are supported." });
    return;
  }

  // Only the variables the VOICE routes actually read. Reporting others would
  // disclose the deployment's shape for no diagnostic benefit.
  const apiKey = envPresence(["VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY"]);
  const baseUrl = baseUrlReport();

  // Voice Live and previews share both the key and the base URL: one variable
  // set means both work, which is why a single check answers both symptoms.
  const voiceReady = apiKey.present && baseUrl.endsWithV1;
  const previewLimiter = await previewLimiterReport();

  response.status(200).json({
    // Where this answer comes from, so a stale deployment is recognisable.
    deployment: {
      environment: process.env.VERCEL_ENV ?? null,
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
      region: process.env.VERCEL_REGION ?? null,
    },
    voice: {
      apiKey: {
        present: apiKey.present,
        name: apiKey.name,
        // Length only: enough to tell an empty value from a real one, never the
        // value, and never a prefix that could be matched against a key list.
        length: apiKey.length,
      },
      baseUrl,
      // What to do about it, stated here so no one has to read the code.
      ready: voiceReady,
      // Une session GPT-Live s'ouvre en écoute : sans amorce de parole dans
      // `session.input`, elle n'émet aucun paquet et l'aperçu est muet. Ce
      // n'est pas une variable d'environnement (le code la construit), donc
      // c'est une invariante du déploiement : elle doit valoir `true`.
      previewPrompt: typeof buildPreviewInput === "function",
      missing: [
        ...(apiKey.present ? [] : ["VEYVRO_AI_API_KEY"]),
        ...(baseUrl.endsWithV1 ? [] : ["VEYVRO_AI_BASE_URL (doit finir par /v1)"]),
      ],
    },
    // The two symptoms have two independent causes: a missing key stops the
    // voice mode, a missing table stops the previews. Both are reported so one
    // page answers both, instead of "retry later".
    previewLimiter,
    // Le dernier refus du fournisseur, expurgé. `null` signifie « rien sur cette
    // instance », pas « aucun refus n'a jamais eu lieu » : c'est écrit ainsi.
    lastProviderRejection: lastVoiceRejection(),
    note:
      voiceReady
        ? "Le fournisseur vocal est configuré sur ce déploiement."
        : "Une variable manque sur CE déploiement : ajoutez-la dans Vercel, puis redéployez (une variable ajoutée n'atteint pas un déploiement existant).",
  });
}
