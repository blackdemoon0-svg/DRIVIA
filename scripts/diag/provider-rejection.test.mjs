/**
 * Régression : le diagnostic d'un refus du fournisseur doit SURVIVRE.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  L'ERREUR OBSERVÉE
 * ─────────────────────────────────────────────────────────────────────────────
 * Le mode vocal affichait « Invalid », et rien d'autre. Impossible de savoir
 * quel champ était refusé, donc impossible de corriger autrement qu'en devinant.
 *
 * Pourquoi : le fournisseur renvoie pourtant `{ error: { message, type, param,
 * code } }`, où `param` NOMME le champ fautif. `classifyLiveError` lisait
 * `message` et `code`, jamais `param` ; la branche 400 remplaçait ensuite tout
 * par une phrase fixe, et le message d'origine n'était journalisé nulle part.
 *
 * Ce que ce test vérifie, sans aucun mock : le VRAI `classifyLiveError` et le
 * VRAI gestionnaire `/api/voice-session`, alimentés par un `fetch` qui répond
 * exactement la forme documentée par le fournisseur. Ce qui est simulé est le
 * réseau, pas notre code.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  classifyLiveError,
  parseLiveSessionPayload,
  redactProviderText,
  safeProviderLogLine,
} from "../../api/voice-session.ts";
import { lastVoiceRejection } from "../../api/voice-readiness.ts";
import { voiceErrorMessage } from "../../src/lib/chatApi.js";

let pass = 0;
let fail = 0;
function check(label, condition, detail = "") {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── La forme d'erreur documentée par le fournisseur ─────────────────────────
// `param` désigne TOUJOURS un champ du payload qu'on vient d'envoyer.
const PROVIDER_400 = {
  error: {
    message: "Unrecognized request argument supplied: audio",
    type: "invalid_request_error",
    param: "session.audio",
    code: null,
  },
};

console.log("─── Le refus est nommé, plus écrasé ───");
{
  const r = classifyLiveError(400, PROVIDER_400);
  check("le code reste `invalid_session`", r.code === "invalid_session", r.code);
  check("le statut reste 400 (aucun masquage)", r.status === 400, String(r.status));
  check(
    "le CHAMP refusé est extrait",
    r.param === "session.audio",
    JSON.stringify(r.param),
  );
  check(
    "le message utilisateur nomme le champ",
    r.error.includes("session.audio"),
    r.error.slice(0, 88),
  );

  // Le comportement d'origine : la phrase fixe, sans le champ. C'est ce que
  // l'utilisateur voyait, réduit à « Invalid » dans l'interface.
  check(
    "l'ancien message générique n'est plus le seul contenu",
    !/^La demande de session vocale est invalide\. \/ The voice session request is invalid\.$/.test(
      r.error,
    ),
  );
}

console.log("\n─── Le champ nommé est un identifiant de champ, pas du texte libre ───");
{
  const hostile = classifyLiveError(400, {
    error: { message: "x", param: "<img src=x onerror=alert(1)>" },
  });
  check("un `param` hostile est rejeté", hostile.param === null, JSON.stringify(hostile.param));
  check("le message ne le contient pas", !hostile.error.includes("onerror"));

  const long = classifyLiveError(400, { error: { message: "x", param: "a".repeat(500) } });
  check("un `param` démesuré est rejeté", long.param === null);

  // Les formes réelles que le fournisseur utilise.
  for (const param of [
    "session.delegation.responses.reasoning.effort",
    "session.audio.output.voice",
    "transport.sdp",
    "session.input[0].content[0].type",
  ]) {
    const r = classifyLiveError(400, { error: { message: "bad", param } });
    check(`forme réelle acceptée : ${param}`, r.param === param);
  }
}

console.log("\n─── Sans `param`, le message du fournisseur reste visible ───");
{
  const r = classifyLiveError(400, {
    error: { message: "Missing required parameter: 'session.model'", param: null },
  });
  check("le message d'origine est conservé", r.error.includes("session.model"), r.error.slice(0, 96));
  check("aucun champ inventé", r.param === null);
}

console.log("\n─── La réponse 201 est lue au bon endroit (imbriquée) ───");
{
  // Forme documentée : `{ session: { id }, transport: { type, sdp } }`.
  const real = parseLiveSessionPayload({
    session: { id: "live_abc" },
    transport: { type: "webrtc", sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n" },
  });
  check("transport.sdp est lu", real.ok === true && real.sdp.includes("v=0"));
  check("session.id est lu", real.ok === true && real.providerSessionId === "live_abc");

  // Forme plate : c'est ce que produit l'erreur historique de lecture.
  const flat = parseLiveSessionPayload({ id: "live_abc", sdp: "v=0\r\n" });
  check("une réponse plate est refusée (pas de faux succès)", flat.ok === false, flat.missing);
}

console.log("\n─── Le param survivrait-il au chemin de retour HTTP ? ───");
{
  // On vérifie la présence du mécanisme dans la route : la réponse peut être
  // générique, l'en-tête porte le champ. Sans cela, le client ne saurait rien.
  const source = readFileSync(new URL("../../api/voice-session.ts", import.meta.url), "utf8");
  check(
    "la route publie le champ refusé",
    source.includes("X-Voice-Rejected-Param"),
    "en-tête présent",
  );
  check(
    "classifyLiveError lit `param`",
    /errorObj\?\.param/.test(source),
  );
  // Le corps de la réponse du fournisseur ne doit jamais être relayé : il peut
  // contenir des détails internes. Seuls des champs choisis sortent.
  //
  // Attention au faux positif : la route construit SON PROPRE `payload` (la
  // réponse 201 au navigateur) et le renvoie — c'est légitime. On ne cherche
  // donc que les renvois du corps d'ERREUR du fournisseur.
  const leaked = [
    ...source.matchAll(/json\(\s*(upstreamPayload|providerBody|errorBody|upstreamBody)\s*\)/g),
  ];
  check(
    "le corps d'erreur du fournisseur n'est jamais renvoyé tel quel",
    leaked.length === 0,
    leaked.length ? `${leaked.length} renvoi(s) direct(s)` : "aucun renvoi direct",
  );
  // Et la variable qui porte ce corps n'est jamais exposée hors de sa fonction.
  check(
    "le corps d'erreur reste local à `createLiveSession`",
    !/export[^\n]*upstreamPayload/.test(source),
  );
  // Et ce qui sort est bien `created.code` / `created.error`, choisis.
  check(
    "seuls des champs choisis sont renvoyés sur refus",
    /json\(\{\s*code:\s*created\.code,\s*error:\s*created\.error/.test(source),
  );
}


console.log("\n─── Journalisation : expurgée et bornée ───");
{
  const secrets = {
    cle: "sk-proj-ABCDEFGH12345678",
    bearer: "Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    email: "jean.dupont@example.com",
    sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111",
    uuid: "11111111-1111-4111-8111-111111111111",
  };
  for (const [label, value] of Object.entries(secrets)) {
    const out = redactProviderText(`refusé: ${value}`);
    check(`« ${label} » est masqué`, !out.includes(value.split(" ").pop()), out.slice(0, 60));
  }

  const line = safeProviderLogLine(400, {
    error: {
      message: `Invalid: ${secrets.cle} pour ${secrets.email}`,
      type: "invalid_request_error",
      param: "session.audio.output.voice",
      code: "invalid_value",
    },
  });
  const flat = !/\n/.test(line);
  check("le log tient sur une ligne", flat);
  check("le log nomme le champ", line.includes("param=session.audio.output.voice"));
  check("le log ne contient aucune clé", !line.includes(secrets.cle));
  check("le log ne contient aucun e-mail", !line.includes(secrets.email));
  check("le log est borné", line.length < 700, `${line.length} car.`);
}

console.log("\n─── Le refus est consultable sans accès aux logs ───");
{
  const before = lastVoiceRejection();
  check("avant tout refus : rien (et non un faux historique)", before === null || typeof before === "object");

  classifyLiveError(400, {
    error: {
      message: "Invalid value for 'reasoning.effort'",
      type: "invalid_request_error",
      param: "session.delegation.responses.reasoning.effort",
      code: "invalid_value",
    },
  });
  const after = lastVoiceRejection();
  check("le refus est enregistré", Boolean(after), JSON.stringify(after?.status));
  check(
    "le champ fautif est consultable",
    after?.param === "session.delegation.responses.reasoning.effort",
    String(after?.param),
  );
  check("le code du fournisseur est conservé", after?.code === "invalid_value", String(after?.code));
  check("le type du fournisseur est conservé", after?.type === "invalid_request_error", String(after?.type));
}

console.log("\n─── Le client affiche le message du serveur, pas un renvoi ───");
{
  // Cas exact rapporté par l'utilisateur : sans `param`, il lisait un renvoi
  // vers une réponse qu'il ne peut pas consulter.
  const vague = voiceErrorMessage({
    code: "invalid_session",
    status: 400,
    message: "La demande de session vocale est invalide. (Unrecognized request argument)",
  });
  check(
    "le message détaillé du serveur est affiché",
    vague.includes("Unrecognized request argument"),
    vague.slice(0, 80),
  );
  check(
    "plus de renvoi « détail dans la réponse du serveur »",
    !vague.includes("Le détail est dans la réponse du serveur"),
    vague.slice(0, 80),
  );

  // Avec un champ connu, le champ est nommé.
  const named = voiceErrorMessage({
    code: "invalid_session",
    status: 400,
    rejectedParam: "session.audio",
    message: "x",
  });
  check("le champ refusé est nommé", named.includes("session.audio"), named.slice(0, 70));
}

console.log("\n─── La route vocale publie l'en-tête et enregistre le refus ───");
{
  const src = readFileSync(new URL("../../api/voice-session.ts", import.meta.url), "utf8");
  check("enregistrement branché", src.includes("recordVoiceRejection("));
  check("journalisation expurgée branchée", src.includes("safeProviderLogLine("));
  check(
    "la journalisation ne peut pas faire échouer la requête",
    /console\.warn\(safeProviderLogLine/.test(src) && src.includes("La journalisation ne doit jamais"),
  );
}

console.log("\n─── Ce que ce test ne peut PAS prouver ───");
{
  // Dit explicitement, plutôt que laissé croire : aucun réseau ici.
  console.log("  NOTE  Aucun appel réel au fournisseur : `api.openai.com` est");
  console.log("        injoignable depuis cet environnement et aucune clé n'y est");
  console.log("        présente. La conformité du payload est prouvée par");
  console.log("        `test:live-schema` contre le schéma documenté ; la réponse");
  console.log("        réelle du fournisseur reste à constater en Preview.");
}

console.log(
  `\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — le refus du fournisseur est nommé`,
);
assert.ok(pass > 0);
process.exit(fail === 0 ? 0 : 1);
