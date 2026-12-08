/**
 * POST /api/image-run — exécute un job déjà créé et réservé.
 *
 * 200 { status: "ready", url, expiresAt, quality, size, model, costUsd }
 * 200 { status: "failed", code, message }            (déjà arrivé à son terme)
 * 410 job purgé     | 404 inconnu     | 503 configuration/base
 *
 * Cette route est appelée par le navigateur juste après /api/image, avec le
 * même jeton. Elle est longue par nature (maxDuration 300) : la fonction
 * travaille pendant que le client attend, et le job reste consultable même si
 * le client a fermé l'onglet — c'est tout l'intérêt d'avoir séparé création
 * et exécution.
 *
 * Deux garde-fous :
 *  - le bail `image_run_claim` garantit qu'un seul appelant facture une
 *    génération donnée, même si deux onglets appellent en même temps ;
 *  - en cas d'échec, le crédit est rendu et la réservation libérée, une
 *    seule fois (idempotent côté SQL).
 */

import { authorizeRequest, readAccessEnv } from "../server/access.js";
import { readImageConfig, IMAGE_ENV_KEYS } from "../server/image/config.js";
import { runClaim, settle, fail, read } from "../server/image/jobs.js";
import { generate, ImageProviderError } from "../server/image/provider.js";
import { upload, signWithFallback, ownerPath, StorageError } from "../server/image/storage.js";
import { isUuid } from "../server/image/validate.js";
import { quotaKey } from "../server/access.js";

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
  maxDuration: 300,
  api: { bodyParser: { sizeLimit: "16kb" } },
};

/** Durée de validité demandée pour le lien. La route de re-signature prend le relais. */
const SIGNED_URL_SECONDS = 30 * 24 * 3600;

/** Messages destinés à l'utilisateur. Volontairement génériques sur la modération. */
const MESSAGES: Record<string, string> = {
  moderation_blocked: "Cette demande a été refusée par les règles de contenu. Reformulez-la.",
  image_budget_exhausted: "Le budget de génération d'images de la plateforme est atteint.",
  organization_budget_exhausted: "Le service de génération est suspendu. Réessayez plus tard.",
  quota_exhausted: "Le service de génération est temporairement indisponible.",
  rate_limited: "Trop de demandes. Réessayez dans quelques secondes.",
  model_unavailable: "Le modèle d'image demandé n'est pas disponible.",
  provider_unreachable: "Le service de génération est injoignable. Réessayez.",
  invalid_request: "La demande n'a pas pu être traitée. Reformulez-la.",
  provider_error: "La génération a échoué. Réessayez.",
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

  const access = await authorizeRequest(readRequestHeader(request, "authorization"));
  if (!access.ok) {
    response.status(access.status).json({ error: access.code, message: access.error });
    return;
  }

  const config = readImageConfig();
  const env = readAccessEnv();
  if (!config || !config.model || !env) {
    response.status(503).json({
      error: "not_configured",
      message: "La génération d'images n'est pas configurée sur ce déploiement.",
      key: config ? null : IMAGE_ENV_KEYS.apiKey,
    });
    return;
  }

  const jobId = (request.body as Record<string, unknown> | null)?.jobId;
  if (!isUuid(jobId)) {
    response.status(400).json({ error: "invalid_job", message: "Identifiant de tâche invalide." });
    return;
  }

  // 1. Propriété : la RPC filtre sur user_id, donc un job étranger est
  //    indistinguable d'un job inexistant. On ne révèle jamais l'existence.
  let job;
  try {
    job = await read(env, access.userId, jobId);
  } catch (error) {
    response.status(503).json({ error: "jobs_unavailable", message: "Service indisponible." });
    return;
  }
  if (!job) {
    response.status(404).json({ error: "job_not_found" });
    return;
  }

  // 2. Déjà arrivé à son terme : on répond l'état, sans rien refacturer.
  if (job.status === "failed") {
    response.status(200).json({ status: "failed", code: job.error_code ?? "failed", message: MESSAGES[job.error_code ?? ""] ?? "La génération a échoué." });
    return;
  }
  if (job.purged_at) {
    response.status(410).json({ error: "image_expired", message: "Cette image a été supprimée après 90 jours de conservation." });
    return;
  }
  if (job.status === "ready" && job.storage_path) {
    try {
      const signed = await signWithFallback(
        { ...env, bucket: config.bucket },
        job.storage_path,
        SIGNED_URL_SECONDS,
      );
      response.status(200).json({
        status: "ready",
        url: signed.signedUrl,
        expiresAt: new Date(Date.now() + signed.expiresIn * 1000).toISOString(),
        quality: job.quality,
        size: job.size,
        model: job.model,
        costUsd: job.cost_usd,
      });
      return;
    } catch (error) {
      response.status(503).json({ error: "storage_unavailable", message: "Image momentanément inaccessible." });
      return;
    }
  }

  // 3. Bail : un seul appelant facture cette génération.
  let lease;
  try {
    lease = await runClaim(env, jobId, 320);
  } catch (error) {
    response.status(503).json({ error: "jobs_unavailable", message: "Service indisponible." });
    return;
  }

  if (!lease.claimed) {
    // Un autre appelant l'exécute, ou le bail a déjà été consommé. On indique
    // « en cours » : le client réessaiera via /api/image-status.
    response.status(202).json({ status: "running", jobId });
    return;
  }

  // 4. Génération. Aucun repli : en cas d'échec, le job est clos et le crédit rendu.
  let output;
  try {
    output = await generate(
      { apiKey: config.apiKey, baseUrl: config.baseUrl },
      {
        model: lease.model ?? config.model,
        prompt: lease.prompt ?? "",
        size: lease.size ?? "1024x1024",
        quality: lease.quality ?? config.quality,
        safetyIdentifier: quotaKey(access.userId),
        timeoutMs: config.timeoutMs,
      },
    );
  } catch (error) {
    const providerError =
      error instanceof ImageProviderError
        ? error
        : new ImageProviderError("provider_error", 502, String((error as Error)?.message ?? ""));

    try {
      await fail(env, access.userId, jobId, providerError.code, true);
    } catch {
      /* le bail expirera et sera récupéré par image_reap_user / image_reap_stale */
    }

    response.status(200).json({
      status: "failed",
      code: providerError.code,
      message: MESSAGES[providerError.code] ?? "La génération a échoué.",
    });
    return;
  }

  // 5. Stockage, tel quel : aucun ré-encodage, donc aucune perte de qualité
  //    et aucune altération des métadonnées de provenance du fournisseur.
  const ext = output.contentType === "image/png" ? "png" : "webp";
  const path = ownerPath(access.userId, jobId, ext);

  try {
    await upload({ ...env, bucket: config.bucket }, path, output.bytes, output.contentType);
  } catch (error) {
    try {
      await fail(env, access.userId, jobId, "storage_upload_failed", true);
    } catch {
      /* idem */
    }
    response.status(200).json({
      status: "failed",
      code: "storage_upload_failed",
      message: "L'image a été générée mais n'a pas pu être conservée. Réessayez.",
    });
    return;
  }

  // 6. Régularisation : la réservation devient la dépense réelle.
  try {
    await settle(env, {
      userId: access.userId,
      jobId,
      storagePath: path,
      usage: output.usage,
      costUsd: output.costUsd,
    });
  } catch {
    /* le job reste 'running' ; la purge le récupérera, sans double facturation */
  }

  try {
    const signed = await signWithFallback({ ...env, bucket: config.bucket }, path, SIGNED_URL_SECONDS);
    response.status(200).json({
      status: "ready",
      url: signed.signedUrl,
      expiresAt: new Date(Date.now() + signed.expiresIn * 1000).toISOString(),
      quality: lease.quality ?? config.quality,
      size: lease.size ?? "1024x1024",
      model: lease.model ?? config.model,
      costUsd: output.costUsd,
    });
  } catch (error) {
    const storageError = error instanceof StorageError ? error.code : "sign_failed";
    // L'image existe : on le dit, et le client pourra la récupérer plus tard.
    response.status(200).json({
      status: "ready",
      url: null,
      code: storageError,
      message: "Image générée et conservée, mais le lien est momentanément indisponible.",
      quality: lease.quality ?? config.quality,
      size: lease.size ?? "1024x1024",
      model: lease.model ?? config.model,
    });
  }
}
