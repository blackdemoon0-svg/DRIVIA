/**
 * POST /api/image         crée le job (202)
 * POST /api/image-run     exécute le job (300 s)
 * GET  /api/image-status  état du job
 * GET  /api/image-file    re-signe une URL expirée
 * GET  /api/image-purge   rétention 90 jours (cron)
 * GET  /api/image-readiness diagnostic
 *
 * Une seule fonction serverless pour six URL publiques.
 *
 * Vercel Hobby plafonne un déploiement à 12 fonctions et en compte une par
 * fichier de `api/`. Six routes distinctes auraient porté le projet à 18 et
 * fait refuser le déploiement. `vercel.json` envoie les six chemin vers
 * celle-ci en réécrivant `request.path`, si bien que `request.url` porte le
 * chemin d'origine : le dispatcher lit donc la route demandée, sans jamais se
 * fier à un en-tête que le client pourrait forger.
 *
 * Chaque handler conserve son code, ses contrôles et ses codes d'erreur : ce
 * fichier ne fait que choisir lequel s'exécute.
 */

import { createDispatcher } from "../server/http/dispatch.js";
import image from "../server/image/routes/image.js";
import imageRun from "../server/image/routes/image-run.js";
import imageStatus from "../server/image/routes/image-status.js";
import imageFile from "../server/image/routes/image-file.js";
import imagePurge from "../server/image/routes/image-purge.js";
import imageReadiness from "../server/image/routes/image-readiness.js";

/**
 * `maxDuration` vient de la génération d'image, qui peut durer 240 s. Les
 * autres routes héritent de cette borne sans en avoir besoin ; c'est le prix
 * d'une fonction unique, et il n'ouvre aucun droit supplémentaire.
 */
export const config = {
  maxDuration: 300,
};

export default createDispatcher(
  {
    image,
    "image-run": imageRun,
    "image-status": imageStatus,
    "image-file": imageFile,
    "image-purge": imagePurge,
    "image-readiness": imageReadiness,
  },
  "image",
);
