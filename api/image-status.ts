/**
 * GET /api/image-status?job=<uuid> — état d'un job, et son URL si prête.
 *
 * 200 { status: "queued" | "running" | "ready" | "failed", url?, ... }
 * 404 job inconnu ou appartenant à quelqu'un d'autre — indistinguables.
 * 410 image supprimée après 90 jours.
 *
 * C'est la route que le navigateur interroge pendant qu'une génération
 * s'exécute : elle ne déclenche rien, ne facture rien, et peut donc être
 * appelée librement.
 */

import { authorizeRequest, readAccessEnv } from "../server/access.js";
import { readImageConfig } from "../server/image/config.js";
import { read, JobsError } from "../server/image/jobs.js";
import { signWithFallback } from "../server/image/storage.js";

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
      const value = parsed.searchParams.get("job") ?? parsed.searchParams.get("jobId");
      if (value) return value;
    } catch {
      /* URL illisible : traité comme absence de paramètre */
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
  if (!jobId) {
    response.status(400).json({ error: "missing_job" });
    return;
  }

  let job;
  try {
    job = await read(env, access.userId, jobId);
  } catch (error) {
    if (error instanceof JobsError && error.code === "migration_missing") {
      response.status(503).json({ error: "migration_missing" });
      return;
    }
    response.status(503).json({ error: "jobs_unavailable" });
    return;
  }

  if (!job) {
    response.status(404).json({ error: "job_not_found" });
    return;
  }

  if (job.status === "failed") {
    response.status(200).json({ status: "failed", code: job.error_code ?? "failed" });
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
    response.status(200).json({ status: job.status });
    return;
  }

  try {
    const signed = await signWithFallback({ ...env, bucket: config.bucket }, job.storage_path, SIGNED_URL_SECONDS);
    response.status(200).json({
      status: "ready",
      url: signed.signedUrl,
      expiresAt: new Date(Date.now() + signed.expiresIn * 1000).toISOString(),
      quality: job.quality,
      size: job.size,
      model: job.model,
      costUsd: job.cost_usd,
    });
  } catch {
    response.status(503).json({ error: "storage_unavailable", status: "ready" });
  }
}
