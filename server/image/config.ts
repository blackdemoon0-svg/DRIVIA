/**
 * Configuration de la génération d'images, lue à UN SEUL endroit.
 *
 * Règle absolue : la clé des images est `VEYVRO_IMAGE_API_KEY`, et rien
 * d'autre. Aucun repli sur `VEYVRO_AI_API_KEY` — cette clé appartient au chat
 * et à la voix, et l'emprunter ferait exactement ce que l'architecture
 * interdit : mêler les deux budgets.
 *
 * Conséquence assumée : si `VEYVRO_IMAGE_API_KEY` manque, la génération
 * répond 503 alors que le chat continue de fonctionner. C'est le comportement
 * voulu — une panne d'un côté ne doit pas entraîner l'autre.
 *
 * Ce module ne journalise, ne renvoie et n'expose jamais la valeur d'une clé :
 * `presenceOnly()` est le seul chemin par lequel l'extérieur peut la décrire.
 */

export const IMAGE_ENV_KEYS = {
  apiKey: "VEYVRO_IMAGE_API_KEY",
  baseUrl: "VEYVRO_AI_BASE_URL",
  model: "VEYVRO_IMAGE_MODEL",
  modelDetail: "VEYVRO_IMAGE_MODEL_DETAIL",
  quality: "VEYVRO_IMAGE_QUALITY",
  dailyUsd: "VEYVRO_IMAGE_DAILY_USD",
  monthlyUsd: "VEYVRO_IMAGE_MONTHLY_USD",
  timeoutMs: "VEYVRO_IMAGE_TIMEOUT_MS",
  bucket: "VEYVRO_IMAGE_STORAGE_BUCKET",
  cronSecret: "CRON_SECRET",
} as const;

export type Env = Record<string, string | undefined>;

export type ImageConfig = {
  apiKey: string;
  baseUrl: string;
  /** null ⇒ fonctionnalité désactivée : les routes répondent 404. */
  model: string | null;
  modelDetail: string | null;
  quality: string;
  dailyUsd: number;
  monthlyUsd: number;
  timeoutMs: number;
  bucket: string;
};

function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function readNumber(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = read(env, name);
  const value = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(value, min), max);
}

/**
 * Retourne `null` si la clé des images est absente. L'appelant DOIT alors
 * répondre 503 `missing_image_api_key` — jamais se rabattre sur une autre clé.
 */
export function readImageConfig(env: Env = process.env): ImageConfig | null {
  const apiKey = read(env, IMAGE_ENV_KEYS.apiKey);
  if (!apiKey) return null;

  const baseUrl = (read(env, IMAGE_ENV_KEYS.baseUrl) ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = read(env, IMAGE_ENV_KEYS.model) ?? null;

  return {
    apiKey,
    baseUrl,
    // Absent ⇒ 404 : c'est l'interrupteur d'activation, et il est explicite.
    model,
    modelDetail: read(env, IMAGE_ENV_KEYS.modelDetail) ?? null,
    quality: read(env, IMAGE_ENV_KEYS.quality) ?? "medium",
    dailyUsd: readNumber(env, IMAGE_ENV_KEYS.dailyUsd, 2, 0.01, 500),
    monthlyUsd: readNumber(env, IMAGE_ENV_KEYS.monthlyUsd, 30, 0.01, 5000),
    timeoutMs: readNumber(env, IMAGE_ENV_KEYS.timeoutMs, 240_000, 10_000, 290_000),
    bucket: read(env, IMAGE_ENV_KEYS.bucket) ?? "generated-images",
  };
}

export type KeyPresence = { present: boolean; name: string | null; length: number };

/**
 * Décrit une clé sans jamais la révéler : présence et longueur seulement.
 * Même contrat que `/api/voice-readiness` — la longueur distingue « déclarée
 * mais vide » de « renseignée et plausible », sans rien divulguer.
 */
export function presenceOnly(names: string[], env: Env = process.env): KeyPresence {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    return { present: Boolean(trimmed), name, length: trimmed.length };
  }
  return { present: false, name: null, length: 0 };
}

/**
 * Masque une clé si elle apparaissait par accident dans un message d'erreur.
 * Filet de sécurité : aucune chaîne destinée à un log ou à une réponse ne
 * doit sortir sans passer par ici quand elle vient du fournisseur.
 */
export function redactSecret(text: string, env: Env = process.env): string {
  let out = String(text ?? "");
  for (const name of Object.values(IMAGE_ENV_KEYS)) {
    const value = env[name]?.trim();
    if (value && value.length >= 8) out = out.split(value).join("[redacted]");
  }
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, "[redacted-jwt]");
}
