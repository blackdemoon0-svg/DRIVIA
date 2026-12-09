#!/usr/bin/env node
/**
 * Produit la commande unique à coller dans la console de la Preview.
 *
 * Le script est encodé en base64 puis évalué. Pourquoi l'encodage : une
 * commande d'une seule ligne contenant du JavaScript multiligne serait
 * fragile au copier-coller, et certaines consoles réécrivent les retours à la
 * ligne. Encodé, il n'y a ni saut de ligne, ni guillemet, ni caractère que le
 * terminal pourrait interpréter.
 *
 * L'usage d'`eval` est ici assumé et sans risque : le code évalué est le
 * contenu de `scripts/preview-probe.js`, présent dans le dépôt, et l'utilisateur
 * le colle lui-même dans SA propre console. Aucun code distant n'est chargé.
 */
import { readFileSync, writeFileSync } from "node:fs";

const probe = readFileSync(new URL("./preview-probe.js", import.meta.url), "utf8");

// Le bloc de commentaires d'en-tête ne sert à rien une fois dans la console :
// le fichier source le conserve, la commande collée s'en passe.
const sansEnTete = probe.replace(/^\/\*[\s\S]*?\*\/\s*/, "");
const encoded = Buffer.from(sansEnTete, "utf8").toString("base64");

const snippet = `eval(decodeURIComponent(escape(atob("${encoded}"))))`;
writeFileSync(new URL("../PREVIEW-PROBE.txt", import.meta.url), snippet + "\n");

console.log(`Commande générée (${snippet.length} caractères).`);
console.log("Fichier : PREVIEW-PROBE.txt");
console.log(`Script : ${sansEnTete.length} octets, base64 : ${encoded.length} caractères.`);
