/**
 * POST /api/image — crée un job de génération d'image.
 *
 * 202 { jobId, status, quota } : la génération est engagée, pas terminée.
 * Le client interroge /api/image-status, ce qui évite de tenir une connexion
 * ouverte pendant les 30 à 120 secondes que prend un modèle d'image.
 *
 * Réponses :
 *   202 job créé            | 400 prompt invalide
 *   401 non authentifié     | 403 plan sans droit image
 *   404 fonctionnalité désactivée (VEYVRO_IMAGE_MODEL absent)
 *   429 quota atteint       | 503 configuration ou base indisponible
 *
 * La clé utilisée est UNIQUEMENT VEYVRO_IMAGE_API_KEY. Si elle manque, cette
 * route répond 503 et le chat continue de fonctionner : c'est la garantie
 * qu'une panne d'images ne se propage pas au reste du produit.
 */

import { authorizeRequest, readAccessEnv } from "../server/access.js";
import { readImageConfig, presenceOnly, IMAGE_ENV_KEYS } from "../server/image/config.js";
import { claim, JobsError } from "../server/image/jobs.js";
import { allowanceFor, mayUseDetailModel } from "../server/image/limits.js";
import {
  QUALITY_UNITS,
  QUALITY_USD,
  resolveModel,
  resolveSize,
  clampQuality,
} from "../server/image/catalog.js";
import { validateRequest, requestIdFrom, isRegeneration, ValidationError } from "../server/image/validate.js";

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
  maxDuration: 15,
  api: { bodyParser: { sizeLimit: "16kb" } },
};

function readRequestHeader(request: ApiRequest, name: string): string | null {
  const headers = request.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === "string" && value ? value : null;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store, max-age=0");

  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ error: "method_not_allowed" });
    return;
  }

  // 1. Authentification : la même fonction que /api/chat. Aucun second
  //    système, aucun jeton maison.
  const access = await authorizeRequest(readRequestHeader(request, "authorization"));
  if (!access.ok) {
    response.status(access.status).json({ error: access.code, message: access.error });
    return;
  }

  // 2. Configuration. L'absence de modèle est un interrupteur d'activation :
  //    tant qu'il n'est pas posé, la fonctionnalité répond 404 proprement.
  const config = readImageConfig();
  if (!config) {
    response.status(503).json({
      error: "missing_image_api_key",
      message: "La génération d'images n'est pas configurée sur ce déploiement.",
      key: presenceOnly([IMAGE_ENV_KEYS.apiKey]),
    });
    return;
  }
  if (!config.model) {
    response.status(404).json({
      error: "not_configured",
      message: "La génération d'images n'est pas encore activée.",
    });
    return;
  }

  const env = readAccessEnv();
  if (!env) {
    response.status(503).json({ error: "not_configured", message: "Service de comptes indisponible." });
    return;
  }

  // 3. Validation. Le client propose un prompt et une intention de dimensions.
  let parsed;
  try {
    parsed = validateRequest(request.body);
  } catch (error) {
    if (error instanceof ValidationError) {
      response.status(400).json({ error: error.code, message: error.message });
      return;
    }
    throw error;
  }

  // 4. Plafonds du plan. Le serveur décide de la qualité, jamais le client.
  const allowance = allowanceFor(access.plan);
  const requestedQuality = (request.body as Record<string, unknown> | null)?.quality;
  const quality = clampQuality(requestedQuality ?? config.quality, allowance.maxQuality);
  const model = resolveModel(Boolean(config.modelDetail), access.plan);
  const size = resolveSize(parsed.width, parsed.height);
  const costUnits = QUALITY_UNITS[quality];
  const estimateUsd = QUALITY_USD[quality];

  // Modèle détaillé : réservé au plan Pro ET à un accès prouvé.
  const effectiveModel = mayUseDetailModel(access.plan) && config.modelDetail ? model : config.model;

  // Une régénération garde l'identifiant de la demande d'origine : elle
  // engage le budget de la plateforme (la génération a bien lieu) mais ne
  // réimpute pas le quota de l'utilisateur, déjà payé au premier envoi.
  const regen = isRegeneration(request.body);
  const rid = requestIdFrom(request.body);

  try {
    const result = await claim(env, {
      userId: access.userId,
      requestId: rid,
      prompt: parsed.prompt,
      size,
      quality,
      model: effectiveModel,
      costUnits,
      dayUnits: allowance.unitsPerDay,
      monthUnits: allowance.unitsPerMonth,
      dailyUsd: config.dailyUsd,
      monthlyUsd: config.monthlyUsd,
      estimateUsd,
      meter: !regen,
    });

    if (!result.ok) {
      const status = result.reason === "platform_budget" ? 503 : 429;
      const message =
        result.reason === "daily_limit"
          ? `Quota quotidien atteint (${result.used_day}/${result.limit_day} unités).`
          : result.reason === "monthly_limit"
            ? `Quota mensuel atteint (${result.used_month}/${result.limit_month} unités).`
            : "La génération d'images est momentanément suspendue (budget de la plateforme).";

      response.status(status).json({
        error: result.reason === "platform_budget" ? "platform_budget" : `${result.reason}_reached`,
        message,
        // Le quota est décrit pour que l'interface puisse afficher un état
        // utile plutôt qu'une erreur opaque.
        quota: {
          usedDay: result.used_day,
          limitDay: result.limit_day,
          usedMonth: result.used_month,
          limitMonth: result.limit_month,
          resetDay: result.reset_day,
          resetMonth: result.reset_month,
        },
      });
      return;
    }

    response.status(202).json({
      jobId: result.job_id,
      // Renvoyé pour que le client puisse régénérer sans consommer un crédit.
      requestId: rid,
      status: result.job_status,
      // La qualité réellement retenue, pas celle demandée : c'est ce qui rend
      // le plafonnement visible au lieu d'être une surprise.
      quality,
      size,
      model: effectiveModel,
      quota: {
        usedDay: result.used_day,
        limitDay: result.limit_day,
        usedMonth: result.used_month,
        limitMonth: result.limit_month,
        resetDay: result.reset_day,
        resetMonth: result.reset_month,
      },
    });
  } catch (error) {
    if (error instanceof JobsError) {
      // Migration absente ou base injoignable : fail-closed, aucun appel au
      // fournisseur n'a eu lieu, donc aucune dépense.
      response.status(503).json({
        error: error.code === "migration_missing" ? "migration_missing" : "jobs_unavailable",
        message:
          error.code === "migration_missing"
            ? "La migration de génération d'images n'est pas appliquée sur cette base."
            : "Le service de génération est momentanément indisponible.",
      });
      return;
    }
    throw error;
  }
}
