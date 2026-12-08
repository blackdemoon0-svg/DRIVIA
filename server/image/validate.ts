/**
 * Validation stricte d'une demande de génération.
 *
 * Le client ne décide de rien : il propose un prompt et une intention de
 * dimensions. Le serveur choisit le modèle, la qualité et la taille. Toute
 * valeur hors contrat est écartée plutôt que relayée au fournisseur — une
 * requête forgée ne doit pas pouvoir demander `quality: "high"` sur un compte
 * gratuit, ni une taille que l'API refuserait.
 */

export type ImageRequest = {
  prompt: string;
  width: number;
  height: number;
};

export class ValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

export const MAX_PROMPT = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * Un prompt est nettoyé, pas « assaini » : on retire les caractères de
 * contrôle qui casseraient le JSON, on normalise les espaces, et on borne la
 * longueur. Aucune tentative d'interprétation du contenu — c'est le
 * fournisseur qui applique sa modération.
 */
export function validateRequest(body: unknown): ImageRequest {
  if (!body || typeof body !== "object") {
    throw new ValidationError("invalid_body", "Requête invalide.");
  }

  const raw = body as Record<string, unknown>;
  const prompt = String(raw.prompt ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!prompt) throw new ValidationError("invalid_prompt", "Le prompt de l'image est vide.");
  if (prompt.length > MAX_PROMPT) {
    throw new ValidationError("invalid_prompt", `Le prompt est trop long (${MAX_PROMPT} caractères maximum).`);
  }

  const width = clampDimension(raw.width);
  const height = clampDimension(raw.height);

  return { prompt, width, height };
}

function clampDimension(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1024;
  return Math.min(Math.max(Math.round(number), 256), 2048);
}

/**
 * Extrait l'identifiant de requête. Il rend un double-clic inoffensif : le
 * second appel retrouve le job du premier au lieu d'en créer un nouveau.
 * Absent, on en fabrique un — mais alors l'idempotence ne joue pas, et c'est
 * au client de fournir un identifiant stable.
 */
export function requestIdFrom(body: unknown): string {
  const value = (body as Record<string, unknown> | null)?.requestId;
  if (isUuid(value)) return value;
  return crypto.randomUUID();
}

/**
 * Une régénération réutilise l'identifiant de la demande d'origine. Le client
 * l'obtient de `/api/image` (champ `requestId`) et le renvoie : le serveur
 * retrouve la trace, engage le budget, mais n'impute pas une seconde fois le
 * quota de l'utilisateur. Le champ est optionnel et validé comme un UUID.
 */
export function isRegeneration(body: unknown): boolean {
  const value = (body as Record<string, unknown> | null)?.regenerate;
  return value === true;
}
