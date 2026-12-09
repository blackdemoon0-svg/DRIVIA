/**
 * POST /api/paddle-attribution  preuve d'attribution avant paiement
 * POST /api/paddle-plan-change  changement de formule en place
 *
 * Deux URL publiques, une fonction serverless.
 *
 * Raison identique à `api/image-gw.ts` : le plan Vercel Hobby plafonne un
 * déploiement à 12 fonctions. Ce regroupement libère la place nécessaire pour
 * que la génération d'images tienne dans ce plafond.
 *
 * Les deux handlers sont inchangés, y compris leurs codes d'erreur — dont la
 * différence est volontaire : `plan-change` renvoie un champ `code` que
 * l'interface lit, `attribution` n'en renvoie pas.
 *
 * Les deux routes répondent uniquement à POST. La méthode ne permettant pas de
 * les distinguer, c'est le chemin qui décide — et un chemin inconnu répond 404,
 * jamais un repli sur l'un des deux.
 */

import { createDispatcher } from "../server/http/dispatch.js";
import attribution from "../server/paddle/routes/paddle-attribution.js";
import planChange from "../server/paddle/routes/paddle-plan-change.js";

/** Un changement de formule interroge Paddle : 30 s suffisent largement. */
export const config = {
  maxDuration: 30,
};

export default createDispatcher(
  {
    "paddle-attribution": attribution,
    "paddle-plan-change": planChange,
  },
  "paddle",
);
