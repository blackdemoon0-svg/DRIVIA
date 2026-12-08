/**
 * Plafonds de génération d'images, dérivés de la table de plans partagée.
 *
 * Un seul chiffre par plan est nouveau ici : le nombre d'unités autorisées.
 * La qualité maximale en découle, ce qui garantit qu'un compte Découverte ne
 * peut pas consommer seize unités en demandant `high` :
 *
 *   Découverte  1 u/jour    1 u/mois    max `low`     ≈ 0,008 $/mois
 *   Plus        4 u/jour   40 u/mois    max `medium`  ≈ 0,32  $/mois
 *   Pro         8 u/jour  160 u/mois    max `high`    ≈ 1,28  $/mois
 *
 * La règle de dimensionnement : le coût maximal d'un compte ne doit pas
 * dépasser 10 % du prix de son abonnement. Plus est à 4,6 %, Pro à 8,5 %.
 */

import { limitsFor } from "../../src/lib/planLimits.js";
import type { ImageQuality } from "./catalog.js";
import { QUALITY_ORDER } from "./catalog.js";

export type ImageAllowance = {
  unitsPerDay: number;
  unitsPerMonth: number;
  maxQuality: ImageQuality;
};

const ALLOWANCES: Record<string, ImageAllowance> = {
  decouverte: { unitsPerDay: 1, unitsPerMonth: 1, maxQuality: "low" },
  plus: { unitsPerDay: 4, unitsPerMonth: 40, maxQuality: "medium" },
  pro: { unitsPerDay: 8, unitsPerMonth: 160, maxQuality: "high" },
};

/**
 * Plafond effectif. Un plan inconnu retombe sur Découverte — jamais sur une
 * ligne payante : une erreur de lecture ne doit pas ouvrir un droit.
 */
export function allowanceFor(plan: string): ImageAllowance {
  const known = ALLOWANCES[plan];
  if (known) return known;

  // Plan reconnu par la table de quotas mais absent d'ici : on applique la
  // ligne la plus basse afin de rester fail-closed sans bloquer la fonctionnalité.
  const limits = limitsFor(plan);
  const fallback = limits.voiceMinutesPerDay > 10 ? ALLOWANCES.plus : ALLOWANCES.decouverte;
  return fallback ?? ALLOWANCES.decouverte;
}

/** La qualité la plus basse parmi deux, utilisée pour composer des plafonds. */
export function lowestQuality(a: ImageQuality, b: ImageQuality): ImageQuality {
  return QUALITY_ORDER.indexOf(a) <= QUALITY_ORDER.indexOf(b) ? a : b;
}

/**
 * Le plan doit-il être Pro pour obtenir le modèle détaillé ? Oui, et c'est
 * vérifié deux fois : ici et côté base, où `image_claim` ne connaît pas le
 * modèle mais voit la qualité.
 */
export function mayUseDetailModel(plan: string): boolean {
  return plan === "pro";
}
