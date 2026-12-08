/**
 * Accès aux fonctions de job côté Supabase.
 *
 * Tout passe par des RPC `security definer` réservées au service role :
 * aucune table image n'est lisible ou écrivable par le navigateur, et aucune
 * RPC n'est exécutable par `anon` ou `authenticated`.
 *
 * Ce module ne contient aucune décision : il transporte. Les plafonds sont
 * appliqués dans la migration, là où l'atomicité existe.
 */

import type { AccessEnv } from "../access.js";

export type JobRow = {
  id: string;
  status: "queued" | "running" | "ready" | "failed";
  storage_path: string | null;
  error_code: string | null;
  quality: string;
  model: string;
  size: string;
  prompt: string;
  cost_usd: number | null;
  created_at: string;
  settled_at: string | null;
  purged_at: string | null;
};

export type ClaimRow = {
  ok: boolean;
  reason: string | null;
  job_id: string | null;
  job_status: string | null;
  used_day: number;
  limit_day: number;
  used_month: number;
  limit_month: number;
  reset_day: string | null;
  reset_month: string | null;
};

export type RunClaimRow = {
  claimed: boolean;
  job_id: string;
  user_id: string | null;
  prompt: string | null;
  size: string | null;
  quality: string | null;
  model: string | null;
  attempts: number;
};

export class JobsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "JobsError";
    this.code = code;
  }
}

async function rpc<T>(
  env: AccessEnv,
  fn: string,
  args: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${env.url}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        apikey: env.serviceRoleKey,
        Authorization: `Bearer ${env.serviceRoleKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new JobsError("jobs_unreachable", `RPC ${fn} unreachable: ${(error as Error).message}`);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    // 404 sur une RPC = migration non appliquée. C'est un fait de déploiement
    // à signaler tel quel, pas une erreur à masquer.
    const code = response.status === 404 ? "migration_missing" : `rpc_${response.status}`;
    throw new JobsError(code, `RPC ${fn} failed (${response.status}): ${detail.slice(0, 200)}`);
  }

  return (await response.json()) as T;
}

export async function claim(
  env: AccessEnv,
  args: {
    userId: string;
    requestId: string;
    prompt: string;
    size: string;
    quality: string;
    model: string;
    costUnits: number;
    dayUnits: number;
    monthUnits: number;
    dailyUsd: number;
    monthlyUsd: number;
    estimateUsd: number;
    /** false pour une régénération de la même demande : budget engagé, quota non imputé. */
    meter: boolean;
  },
): Promise<ClaimRow> {
  const rows = await rpc<ClaimRow[] | ClaimRow>(env, "image_claim", {
    p_user_id: args.userId,
    p_request_id: args.requestId,
    p_prompt: args.prompt,
    p_size: args.size,
    p_quality: args.quality,
    p_model: args.model,
    p_cost_units: args.costUnits,
    p_day_units: args.dayUnits,
    p_month_units: args.monthUnits,
    p_daily_usd: args.dailyUsd,
    p_monthly_usd: args.monthlyUsd,
    p_estimate: args.estimateUsd,
    p_meter: args.meter,
  });
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) throw new JobsError("claim_empty", "image_claim returned no row.");
  return row;
}

export async function runClaim(
  env: AccessEnv,
  jobId: string,
  leaseSeconds = 320,
): Promise<RunClaimRow> {
  const rows = await rpc<RunClaimRow[] | RunClaimRow>(env, "image_run_claim", {
    p_job_id: jobId,
    p_lease_seconds: leaseSeconds,
  });
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) throw new JobsError("run_claim_empty", "image_run_claim returned no row.");
  return row;
}

export async function settle(
  env: AccessEnv,
  args: {
    userId: string;
    jobId: string;
    storagePath: string;
    usage: unknown;
    costUsd: number | null;
  },
): Promise<boolean> {
  return rpc<boolean>(env, "image_job_settle", {
    p_user_id: args.userId,
    p_job_id: args.jobId,
    p_storage_path: args.storagePath,
    p_usage: args.usage ?? null,
    p_cost_usd: args.costUsd,
  });
}

export async function fail(
  env: AccessEnv,
  userId: string,
  jobId: string,
  errorCode: string,
  refund = true,
): Promise<void> {
  await rpc<void>(env, "image_job_fail", {
    p_user_id: userId,
    p_job_id: jobId,
    p_error_code: errorCode,
    p_refund: refund,
  });
}

export async function read(env: AccessEnv, userId: string, jobId: string): Promise<JobRow | null> {
  const rows = await rpc<JobRow[]>(env, "image_job_read", {
    p_user_id: userId,
    p_job_id: jobId,
  });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

export async function markPurged(env: AccessEnv, jobIds: string[]): Promise<number> {
  return rpc<number>(env, "image_mark_purged", { p_job_ids: jobIds }, 30_000);
}

export async function reapStale(env: AccessEnv, graceSeconds = 420): Promise<number> {
  return rpc<number>(env, "image_reap_stale", { p_grace_seconds: graceSeconds }, 60_000);
}

export type PurgeCandidate = { id: string; storage_path: string };

/**
 * Jobs éligibles à la purge : prêts, jamais purgés, dont la régularisation
 * remonte à plus de `days`. Lecture directe par PostgREST avec la clé de
 * service — pas de RPC dédiée, la requête est un simple filtre.
 */
export async function purgeCandidates(
  env: AccessEnv,
  days: number,
  limit: number,
): Promise<PurgeCandidate[]> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const url =
    `${env.url}/rest/v1/image_jobs?select=id,storage_path` +
    `&status=eq.ready&purged_at=is.null&settled_at=lt.${encodeURIComponent(cutoff)}` +
    `&order=settled_at.asc&limit=${limit}`;

  const response = await fetch(url, {
    headers: {
      apikey: env.serviceRoleKey,
      Authorization: `Bearer ${env.serviceRoleKey}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new JobsError(`purge_select_${response.status}`, "Impossible de lister les jobs à purger.");
  }

  const rows = (await response.json()) as Array<{ id?: string; storage_path?: string | null }>;
  return rows
    .filter((row): row is { id: string; storage_path: string } =>
      Boolean(row?.id && row?.storage_path),
    )
    .map((row) => ({ id: row.id, storage_path: row.storage_path }));
}

/** Trace une exécution de purge. Ne lève jamais : la trace ne doit pas casser la purge. */
export async function recordPurgeRun(
  env: AccessEnv,
  run: {
    scanned: number;
    removed: number;
    failed: number;
    reaped: number;
    ok: boolean;
    detail?: string;
  },
): Promise<void> {
  try {
    await fetch(`${env.url}/rest/v1/image_purge_runs`, {
      method: "POST",
      headers: {
        apikey: env.serviceRoleKey,
        Authorization: `Bearer ${env.serviceRoleKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        finished_at: new Date().toISOString(),
        scanned: run.scanned,
        removed: run.removed,
        failed: run.failed,
        reaped: run.reaped,
        ok: run.ok,
        detail: run.detail?.slice(0, 300) ?? null,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* volontairement silencieux */
  }
}
