/**
 * Appel au fournisseur d'images — OpenAI, et OpenAI seul.
 *
 * Aucun autre fournisseur n'existe dans ce fichier, et aucun repli n'est
 * possible ailleurs : `generate()` ne connaît qu'une URL, celle de la
 * configuration. Un échec remonte une erreur classifiée, que l'appelant
 * transforme en job `failed`. Il n'y a pas de « secours ».
 *
 * Contrat vérifié contre la référence API du 2026-12-08 :
 *   POST /images/generations
 *   { model, prompt, n, size, quality, output_format, output_compression,
 *     moderation, safety_identifier }
 *   → { created, data: [{ b64_json }], usage: { input_tokens, output_tokens,
 *       input_tokens_details: { text_tokens, image_tokens } } }
 *
 * `response_format` est déprécié et n'est jamais envoyé. L'image arrive en
 * base64 : c'est la seule forme que les modèles GPT Image produisent.
 */

import { redactSecret, type ImageConfig } from "./config.js";

export type GenerateInput = {
  model: string;
  prompt: string;
  size: string;
  quality: string;
  safetyIdentifier?: string;
  timeoutMs: number;
};

export type GenerateOutput = {
  bytes: Uint8Array;
  contentType: string;
  usage: ImageUsage | null;
  /** Coût estimé en USD, ou null si le fournisseur n'a pas renvoyé d'usage. */
  costUsd: number | null;
};

export type ImageUsage = {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number };
};

/** Tarif de sortie des modèles d'image, en $ par million de tokens. */
const OUTPUT_USD_PER_MTOK = 30;

/**
 * Erreurs que l'on distingue vraiment, parce qu'elles appellent des réponses
 * différentes côté interface.
 */
export type ProviderErrorCode =
  | "moderation_blocked"
  | "auth_failed"
  | "image_budget_exhausted"
  | "organization_budget_exhausted"
  | "quota_exhausted"
  | "rate_limited"
  | "model_unavailable"
  | "invalid_request"
  | "provider_error"
  | "provider_unreachable";

export class ImageProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: ProviderErrorCode, status: number, message: string, retryable = false) {
    super(message);
    this.name = "ImageProviderError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * Traduit un refus HTTP en cause exploitable.
 *
 * Les codes de plafond sont préfixés `*_spend_limit_exceeded` : ils signifient
 * que NOTRE budget a été doublé par le fournisseur, ce qui est une information
 * d'exploitation, pas une erreur utilisateur.
 */
export function classify(status: number, body: unknown): ImageProviderError {
  const error = (body as { error?: { code?: string; type?: string; message?: string } })?.error;
  const code = String(error?.code ?? "");
  const type = String(error?.type ?? "");
  const message = String(error?.message ?? "");

  if (code === "moderation_blocked" || type === "image_generation_user_error") {
    return new ImageProviderError("moderation_blocked", status, message || "Prompt refusé.", false);
  }
  if (code === "project_spend_limit_exceeded" || code === "api_key_spend_limit_exceeded") {
    return new ImageProviderError(
      "image_budget_exhausted",
      status,
      "Le budget du projet d'images est atteint.",
      false,
    );
  }
  if (code === "organization_spend_limit_exceeded" || code === "organization_usage_limit_exceeded") {
    return new ImageProviderError(
      "organization_budget_exhausted",
      status,
      "Le plafond de l'organisation est atteint : tout le trafic API est bloqué.",
      false,
    );
  }
  if (code === "credit_balance_exhausted" || code === "insufficient_quota") {
    return new ImageProviderError("quota_exhausted", status, "Crédits épuisés.", false);
  }
  if (status === 401) {
    return new ImageProviderError("auth_failed", status, "Clé d'images refusée.", false);
  }
  if (status === 403) {
    return new ImageProviderError("model_unavailable", status, "Modèle non autorisé pour cette clé.", false);
  }
  if (status === 404) {
    return new ImageProviderError("model_unavailable", status, "Modèle inexistant pour ce compte.", false);
  }
  if (status === 429) {
    return new ImageProviderError("rate_limited", status, "Débit limité.", true);
  }
  if (status === 400 || status === 422) {
    return new ImageProviderError("invalid_request", status, message || "Requête refusée.", false);
  }
  if (status >= 500) {
    return new ImageProviderError("provider_error", status, "Erreur du fournisseur.", true);
  }
  return new ImageProviderError("provider_error", status, message || "Erreur du fournisseur.", false);
}

/** Décode le base64 et déduit le type MIME des octets d'en-tête. */
export function decodeImage(b64: string): { bytes: Uint8Array; contentType: string } {
  const buffer = Buffer.from(b64, "base64");
  if (buffer.length < 64) {
    throw new ImageProviderError("provider_error", 502, "Image vide reçue.");
  }

  let contentType = "image/webp";
  if (buffer[0] === 0x89 && buffer[1] === 0x50) contentType = "image/png";
  else if (buffer[0] === 0xff && buffer[1] === 0xd8) contentType = "image/jpeg";
  else if (buffer[0] === 0x52 && buffer[8] === 0x57) contentType = "image/webp";

  return { bytes: new Uint8Array(buffer), contentType };
}

/**
 * Appelle le fournisseur. Un seul réessai, et uniquement sur 429 / 5xx :
 * réessayer un 401 ou un refus de modération ne changerait rien et
 * consommerait du temps de fonction.
 */
export async function generate(
  config: Pick<ImageConfig, "apiKey" | "baseUrl">,
  input: GenerateInput,
): Promise<GenerateOutput> {
  const payload = {
    model: input.model,
    prompt: input.prompt,
    n: 1,
    size: input.size,
    quality: input.quality,
    output_format: "webp",
    output_compression: 80,
    moderation: "auto",
    ...(input.safetyIdentifier ? { safety_identifier: input.safetyIdentifier } : {}),
  };

  const deadline = Date.now() + input.timeoutMs;
  let attempt = 0;
  let lastError: unknown = null;

  while (attempt < 2) {
    attempt += 1;
    const remaining = deadline - Date.now();
    if (remaining <= 1000) break;

    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        // Marge de sécurité : la fonction doit rendre la main avant la
        // plateforme, pour pouvoir enregistrer l'échec et rendre le crédit.
        signal: AbortSignal.timeout(Math.min(remaining, 200_000)),
      });
    } catch (error) {
      lastError = new ImageProviderError(
        "provider_unreachable",
        0,
        redactSecret((error as Error)?.message ?? "Fournisseur injoignable."),
      );
      if (attempt >= 2) break;
      await sleep(1200);
      continue;
    }

    if (response.ok) {
      const body = (await response.json()) as {
        data?: Array<{ b64_json?: string }>;
        usage?: ImageUsage;
      };
      const b64 = body?.data?.[0]?.b64_json;
      if (!b64) {
        throw new ImageProviderError("provider_error", response.status, "Réponse sans image.");
      }
      const { bytes, contentType } = decodeImage(b64);
      const usage = body.usage ?? null;
      const outputTokens = Number(usage?.output_tokens ?? 0);
      const costUsd =
        Number.isFinite(outputTokens) && outputTokens > 0
          ? (outputTokens / 1_000_000) * OUTPUT_USD_PER_MTOK
          : null;
      return { bytes, contentType, usage, costUsd };
    }

    const body = await response.json().catch(() => null);
    const classified = classify(response.status, body);
    lastError = classified;

    if (!classified.retryable || attempt >= 2) break;
    await sleep(1200);
  }

  throw lastError instanceof ImageProviderError
    ? lastError
    : new ImageProviderError("provider_error", 502, "Échec de la génération.");
}

/**
 * Vérifie l'accès aux modèles sans générer d'image. `GET /v1/models` est
 * gratuit. Attention : un modèle listé n'est pas forcément appelable — seule
 * une sonde réelle tranche, et c'est un choix explicite de l'exploitant.
 */
export async function listModels(
  config: Pick<ImageConfig, "apiKey" | "baseUrl">,
): Promise<string[]> {
  const response = await fetch(`${config.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw classify(response.status, await response.json().catch(() => null));
  }
  const body = (await response.json()) as { data?: Array<{ id?: string }> };
  return (body?.data ?? []).map((entry) => String(entry.id ?? "")).filter(Boolean);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
