/**
 * GET /api/image-file?job=<uuid> — re-signe une URL expirée, ou explique son absence.
 *
 * 302 → URL signée fraîche
 * 404 job inconnu / pas le propriétaire
 * 410 image supprimée après 90 jours de conservation
 * 503 stockage indisponible
 *
 * Pourquoi une redirection plutôt qu'un flux : l'image est servie directement
 * par le stockage, avec son cache, sans faire transiter des mégaoctets par une
 * fonction. C'est aussi ce qui permet à une conversation ancienne de continuer
 * à afficher ses images quand le lien signé a expiré — le composant réessaie
 * une fois sur cette route avant d'afficher l'état d'erreur.
 *
 * Aucune donnée n'est révélée sur un job qui n'appartient pas à l'appelant :
 * la RPC filtre sur `user_id`, donc « pas à toi » et « n'existe pas » donnent
 * exactement la même réponse.
 */

import { authorizeRequest, readAccessEnv } from "../server/access.js";
import { readImageConfig } from "../server/image/config.js";
import { read } from "../server/image/jobs.js";
import { signWithFallback } from "../server/image/storage.js";
import { isUuid } from "../server/image/validate.js";

type ApiRequest = {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
};

type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export const config = { maxDuration: 10 };

const SIGNED_URL_SECONDS = 30 * 24 * 3600;

function readRequestHeader(request: ApiRequest, name: string): string | null {
  const headers = request.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === "string" && value ? value : null;
}

function jobIdFrom(request: ApiRequest): string | null {
  const direct = request.query?.job ?? request.query?.jobId;
  if (typeof direct === "string" && direct) return direct;
  if (Array.isArray(direct) && typeof direct[0] === "string") return direct[0];
  if (request.url) {
    try {
      const parsed = new URL(request.url, "https://veyvro.local");
      return parsed.searchParams.get("job") ?? parsed.searchParams.get("jobId");
    } catch {
      return null;
    }
  }
  return null;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store, max-age=0");

  if (request.method && request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET");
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
  if (!config || !env) {
    response.status(503).json({ error: "not_configured" });
    return;
  }

  const jobId = jobIdFrom(request);
  if (!isUuid(jobId)) {
    response.status(400).json({ error: "invalid_job" });
    return;
  }

  const job = await read(env, access.userId, jobId).catch(() => null);
  if (!job) {
    response.status(404).json({ error: "job_not_found" });
    return;
  }

  if (job.purged_at) {
    response.status(410).json({
      error: "image_expired",
      message: "Cette image a été supprimée après 90 jours de conservation.",
    });
    return;
  }

  if (job.status !== "ready" || !job.storage_path) {
    response.status(409).json({ error: "not_ready", status: job.status });
    return;
  }

  try {
    const signed = await signWithFallback({ ...env, bucket: config.bucket }, job.storage_path, SIGNED_URL_SECONDS);
    response.setHeader("Location", signed.signedUrl);
    response.status(302).json({ url: signed.signedUrl });
  } catch {
    response.status(503).json({ error: "storage_unavailable" });
  }
}
