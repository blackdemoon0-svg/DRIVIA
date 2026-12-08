/**
 * Catalogue des modèles d'image, tailles et unités de coût.
 *
 * Le serveur seul choisit : le client ne peut demander ni un modèle, ni une
 * qualité, ni une taille arbitraire. C'est ce qui rend un quota exprimable
 * en dépense plutôt qu'en nombre d'images.
 *
 * Les identifiants et les tailles viennent de la référence API OpenAI
 * (consultée le 2026-12-08) :
 *   size   auto | 1024x1024 | 1536x1024 | 1024x1536
 *   quality low | medium | high  (xhigh / max réservés à gpt-image-2.5-*)
 *   output_format png | webp | jpeg | gif | svg
 * `response_format` est déprécié : on ne l'envoie jamais, on lit b64_json.
 */

/** Modèle par défaut. `sunburst` n'est activé que si l'accès est prouvé. */
export const MODEL_DEFAULT = "gpt-image-2.6-flare";
export const MODEL_DETAIL = "gpt-image-2.6-sunburst";

/**
 * Une image `low` vaut 1 unité. La grille suit les tokens de sortie constatés
 * pour gpt-image-2 (4 / 16 / 64 mille tokens), au tarif de 30 $ par million.
 * Les valeurs sont vérifiées en phase 5 par une mesure réelle ; si l'écart
 * dépasse 20 %, c'est cette table qu'il faut corriger, pas le quota.
 */
export const QUALITY_UNITS: Record<ImageQuality, number> = {
  low: 1,
  medium: 4,
  high: 16,
};

/** Estimation en USD, pour la réservation du budget plateforme. */
export const QUALITY_USD: Record<ImageQuality, number> = {
  low: 0.008,
  medium: 0.032,
  high: 0.125,
};

export type ImageQuality = "low" | "medium" | "high";

export const QUALITY_ORDER: ImageQuality[] = ["low", "medium", "high"];

/** Qualité par défaut, conforme à la préférence produit. */
export const QUALITY_DEFAULT: ImageQuality = "medium";

/**
 * Le client envoie une intention en pixels ; l'API n'accepte que trois
 * formats. On garde donc une table explicite plutôt qu'un calcul : une
 * dimension inattendue retombe sur le carré, jamais sur un 400.
 */
const SIZE_BY_ASPECT: Array<{ test: (w: number, h: number) => boolean; size: string }> = [
  { test: (w, h) => h > w * 1.2, size: "1024x1536" },
  { test: (w, h) => w > h * 1.2, size: "1536x1024" },
];

export const SIZE_DEFAULT = "1024x1024";

export function resolveSize(width: unknown, height: unknown): string {
  const w = Number(width) || 1024;
  const h = Number(height) || 1024;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return SIZE_DEFAULT;
  for (const entry of SIZE_BY_ASPECT) {
    if (entry.test(w, h)) return entry.size;
  }
  return SIZE_DEFAULT;
}

/**
 * Une qualité demandée est ramenée dans ce que le plan autorise. On ne
 * refuse jamais : on applique un plafond et on le dit dans la réponse.
 */
export function clampQuality(requested: unknown, max: ImageQuality): ImageQuality {
  const value = String(requested ?? "").toLowerCase();
  if (!(value in QUALITY_UNITS)) return max;
  const wanted = value as ImageQuality;
  return QUALITY_ORDER.indexOf(wanted) > QUALITY_ORDER.indexOf(max) ? max : wanted;
}

/** Choisit le modèle : le détaillé n'est retenu que si l'accès est activé. */
export function resolveModel(detailEnabled: boolean, plan: string): string {
  if (detailEnabled && plan === "pro") return MODEL_DETAIL;
  return MODEL_DEFAULT;
}
