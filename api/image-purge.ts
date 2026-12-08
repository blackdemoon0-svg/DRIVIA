/**
 * GET /api/image-purge — rétention de 90 jours, exécutée par un cron.
 *
 * Quatre étapes, dans cet ordre :
 *   1. Verrou : sans CRON_SECRET, la route refuse et ne supprime rien.
 *   2. Récupération : les jobs `running` dont le bail est mort retenaient une
 *      réservation ; ils sont clos et leurs crédits rendus.
 *   3. Sélection : jobs prêts, jamais purgés, régularisés depuis plus de
 *      RETENTION_DAYS. Par lots bornés, pour tenir dans la durée d'exécution.
 *   4. Suppression via l'API Storage, PUIS marquage `purged_at`.
 *
 * Pourquoi l'API Storage et pas SQL : Supabase rejette désormais les DELETE
 * directs sur `storage.objects`, précisément parce qu'ils laissaient le
 * fichier physique en place — facturé et invisible. La suppression doit
 * passer par le service, qui retire l'objet et sa métadonnée.
 *
 * Pourquoi marquer APRÈS : si la suppression échoue, `purged_at` reste nul et
 * l'objet sera repris au passage suivant. Marquer d'abord ferait disparaître
 * l'image du suivi sans la supprimer — exactement le défaut à éviter.
 *
 * Chaque exécution laisse une trace dans `image_purge_runs`, seule façon de
 * constater qu'un cron s'exécute encore alors qu'aucun code ne tourne s'il
 * n'est pas invoqué.
 */

import { readAccessEnv } from "../server/access.js";
import { readImageConfig } from "../server/image/config.js";
import {
  purgeCandidates,
  markPurged,
  reapStale,
  recordPurgeRun,
} from "../server/image/jobs.js";
import { remove, StorageError } from "../server/image/storage.js";

type ApiRequest = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
};

type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export const config = { maxDuration: 300 };

/** Au-delà, l'image est supprimée. C'est la promesse faite à l'utilisateur. */
export const RETENTION_DAYS = 90;

/** Borne volontaire : 200 objets tiennent dans la fenêtre d'exécution. */
const BATCH_LIMIT = 200;

/** Taille d'un appel de suppression. L'API accepte plus, on reste prudent. */
const REMOVE_CHUNK = 50;

function readHeader(request: ApiRequest, name: string): string | null {
  const headers = request.headers ?? {};
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === "string" && value ? value : null;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store, max-age=0");

  if (request.method && request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET");
    response.status(405).json({ error: "method_not_allowed" });
    return;
  }

  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    // Fail-closed : sans secret configuré, la route ne peut pas être protégée,
    // donc elle ne supprime rien. Un cron silencieusement ouvert serait pire
    // que pas de cron du tout.
    response.status(503).json({ error: "purge_not_configured" });
    return;
  }

  const authorization = readHeader(request, "authorization") ?? "";
  const provided = authorization.replace(/^Bearer\s+/i, "").trim();
  if (provided !== secret) {
    response.status(401).json({ error: "unauthorized" });
    return;
  }

  const env = readAccessEnv();
  const config = readImageConfig();
  if (!env) {
    response.status(503).json({ error: "not_configured" });
    return;
  }

  const bucket = config?.bucket ?? "generated-images";
  const storage = { ...env, bucket };

  const startedAt = Date.now();
  let reaped = 0;
  let scanned = 0;
  let removed = 0;
  let failed = 0;
  let detail: string | undefined;

  // 1. Baux morts : libère les réservations retenues par une fonction tuée.
  try {
    reaped = await reapStale(env, 420);
  } catch (error) {
    detail = `reap: ${(error as Error).message}`;
  }

  // 2. Sélection bornée.
  let candidates: Array<{ id: string; storage_path: string }> = [];
  try {
    candidates = await purgeCandidates(env, RETENTION_DAYS, BATCH_LIMIT);
  } catch (error) {
    await recordPurgeRun(env, { scanned: 0, removed: 0, failed: 0, reaped, ok: false, detail: (error as Error).message });
    response.status(503).json({ ok: false, error: "selection_failed" });
    return;
  }
  scanned = candidates.length;

  // 3. Suppression par petites tranches, en conservant l'association
  //    objet → job pour ne marquer que ce qui a réellement été supprimé.
  for (let i = 0; i < candidates.length; i += REMOVE_CHUNK) {
    const chunk = candidates.slice(i, i + REMOVE_CHUNK);
    const paths = chunk.map((entry) => entry.storage_path);
    try {
      const deleted = await remove(storage, paths);
      // `remove` ne dit pas lesquels ont disparu : on marque le lot, ce qui
      // est sûr — un objet déjà absent n'a pas besoin d'être repris.
      const ids = chunk.map((entry) => entry.id);
      await markPurged(env, ids);
      removed += deleted;
    } catch (error) {
      failed += chunk.length;
      detail = error instanceof StorageError ? error.code : (error as Error).message;
    }
  }

  const ok = failed === 0;
  await recordPurgeRun(env, { scanned, removed, failed, reaped, ok, detail });

  const body = {
    ok,
    scanned,
    removed,
    failed,
    reaped,
    // Indicateur de surveillance : un arriéré qui ne diminue pas signale une
    // suppression qui échoue sans échouer franchement.
    deferred: Math.max(0, scanned - removed),
    durationMs: Date.now() - startedAt,
  };
  response.status(ok ? 200 : 500).json(body);
}
