/**
 * Stockage privé des images générées, côté serveur uniquement.
 *
 * Trois opérations, toutes via l'API Storage de Supabase — jamais par SQL :
 *   upload    envoie l'octet renvoyé par le fournisseur, sans ré-encodage
 *   sign       délivre une URL temporaire après vérification du propriétaire
 *   remove     supprime des objets (purge à 90 jours)
 *
 * Pourquoi jamais SQL : un `delete from storage.objects` est rejeté par
 * Supabase et laisserait le fichier physique en place — facturé, invisible.
 * La suppression doit passer par l'API, qui retire les deux.
 *
 * La clé de service n'est jamais renvoyée ni journalisée ; elle n'est utilisée
 * que dans les en-têtes de ces requêtes.
 */

import type { AccessEnv } from "../access.js";

export type StorageConfig = AccessEnv & { bucket: string };

export type UploadResult = { path: string };

/** Un chemin est `<user>/<job>.<ext>` : il doit commencer par l'utilisateur. */
export function ownerPath(userId: string, jobId: string, ext: string): string {
  const safeExt = /^[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : "webp";
  return `${userId}/${jobId}.${safeExt}`;
}

export function pathBelongsTo(path: string, userId: string): boolean {
  if (typeof path !== "string" || !path) return false;
  if (path.includes("..") || path.startsWith("/")) return false;
  return path.startsWith(`${userId}/`);
}

function headers(config: StorageConfig, extra: Record<string, string> = {}) {
  return {
    apikey: config.serviceRoleKey,
    Authorization: `Bearer ${config.serviceRoleKey}`,
    ...extra,
  };
}

/**
 * Envoie l'image telle que le fournisseur l'a produite.
 *
 * `upsert: false` est volontaire : un chemin déjà occupé est une erreur, pas
 * un écrasement silencieux. Si le job est rejoué, l'appelant traite le 409
 * comme un succès (l'objet existe déjà) plutôt que de dupliquer.
 */
export async function upload(
  config: StorageConfig,
  path: string,
  body: Uint8Array,
  contentType: string,
): Promise<UploadResult> {
  const response = await fetch(
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodePath(path)}`,
    {
      method: "POST",
      headers: headers(config, {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "x-upsert": "false",
      }),
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(45_000),
    },
  );

  if (response.ok) return { path };

  const detail = await response.text().catch(() => "");
  // Déjà présent : ce n'est pas une erreur de notre côté, l'objet est là.
  if (response.status === 409) return { path };

  throw new StorageError(
    `upload_failed_${response.status}`,
    `Storage upload failed (${response.status}): ${detail.slice(0, 200)}`,
  );
}

/**
 * Délivre une URL signée. `expiresIn` est en secondes.
 *
 * La durée maximale n'est pas documentée ; l'appelant doit gérer un refus en
 * retombant sur une durée plus courte, la route `/api/image-file` servant
 * alors de filet permanent.
 */
export async function sign(
  config: StorageConfig,
  path: string,
  expiresIn: number,
): Promise<{ signedUrl: string; expiresIn: number }> {
  const response = await fetch(
    `${config.url}/storage/v1/object/sign/${encodeURIComponent(config.bucket)}/${encodePath(path)}`,
    {
      method: "POST",
      headers: headers(config, { "Content-Type": "application/json" }),
      body: JSON.stringify({ expiresIn }),
      signal: AbortSignal.timeout(20_000),
    },
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new StorageError(
      `sign_failed_${response.status}`,
      `Storage sign failed (${response.status}): ${detail.slice(0, 200)}`,
    );
  }

  const body = (await response.json()) as { signedURL?: string };
  if (!body?.signedURL) {
    throw new StorageError("sign_empty", "Storage sign returned no URL.");
  }

  // L'API renvoie un chemin relatif : on le rend absolu pour le navigateur.
  const absolute = /^https?:\/\//.test(body.signedURL)
    ? body.signedURL
    : `${config.url}/storage/v1${body.signedURL.startsWith("/") ? "" : "/"}${body.signedURL}`;

  return { signedUrl: absolute, expiresIn };
}

/** Signe en essayant la durée demandée, puis des durées décroissantes. */
export async function signWithFallback(
  config: StorageConfig,
  path: string,
  wanted: number,
): Promise<{ signedUrl: string; expiresIn: number }> {
  const attempts = [wanted, 7 * 24 * 3600, 24 * 3600].filter(
    (value, index, all) => all.indexOf(value) === index && value <= wanted,
  );
  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      return await sign(config, path, attempt);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new StorageError("sign_failed", "Storage sign failed.");
}

/**
 * Supprime un lot d'objets. Renvoie le nombre effectivement supprimé.
 *
 * L'API accepte 1 000 chemins par appel ; on reste bien en dessous, car un
 * lot volumineux n'entre pas dans la fenêtre d'exécution d'une fonction.
 */
export async function remove(config: StorageConfig, paths: string[]): Promise<number> {
  if (paths.length === 0) return 0;

  const response = await fetch(`${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}`, {
    method: "DELETE",
    headers: headers(config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ prefixes: paths }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new StorageError(
      `remove_failed_${response.status}`,
      `Storage remove failed (${response.status}): ${detail.slice(0, 200)}`,
    );
  }

  const body = (await response.json().catch(() => null)) as Array<{ name?: string }> | null;
  return Array.isArray(body) ? body.length : paths.length;
}

/** Encode chaque segment sans toucher aux séparateurs de chemin. */
function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export class StorageError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}
