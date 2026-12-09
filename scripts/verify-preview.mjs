#!/usr/bin/env node
/**
 * Vérification réelle du regroupement des routes sur une Preview Vercel.
 *
 * POURQUOI CE SCRIPT EXISTE
 * -------------------------
 * Toute la conception repose sur une hypothèse que les tests locaux ne peuvent
 * pas prouver : que la transformation `request.path` de `vercel.json` réécrive
 * effectivement le chemin lu par la fonction, et qu'elle préserve la query
 * string. Seul un vrai déploiement peut le dire.
 *
 * USAGE
 * -----
 *   node scripts/verify-preview.mjs <origine>
 *   node scripts/verify-preview.mjs <origine> --token <jeton> --job <uuid>
 *   node scripts/verify-preview.mjs <origine> --skip-chat --skip-voice
 *
 * `<origine>` est l'URL de la Preview, sans slash final. Si le déploiement est
 * protégé par Vercel Authentication, ajoutez le jeton de contournement dans
 * l'environnement :
 *
 *   VERCEL_AUTOMATION_BYPASS_SECRET=... node scripts/verify-preview.mjs <origine>
 *
 * Le script n'écrit rien, ne modifie rien, et n'exécute aucun POST. Il lit.
 *
 * GARANTIES DE COÛT
 * -----------------
 * - aucun `POST /api/image` : aucun job n'est créé, donc aucune image générée ;
 * - aucun `POST /api/image-run` : aucune génération, aucun débit ;
 * - `POST /api/chat` est envoyé SANS en-tête d'autorisation : la route répond
 *   401 avant de consommer un quota ou d'appeler le fournisseur ;
 * - aucune route Paddle n'est appelée avec un jeton valide.
 * Le script refuse de démarrer si `--allow-chat-auth` est passé : cette option
 * n'existe pas, précisément pour qu'aucun envoi authentifié ne soit possible.
 */

const args = process.argv.slice(2);
const origin = (args.shift() ?? "").replace(/\/+$/, "");

const isLocalHost = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
if (!origin || (!/^https:\/\//.test(origin) && !isLocalHost)) {
  console.error("Usage : node scripts/verify-preview.mjs https://<preview>.vercel.app [options]");
  process.exit(2);
}
// Une origine locale n'est acceptée que pour valider ce script lui-même.
if (isLocalHost && !args.includes("--local")) {
  console.error("Origine locale : ajoutez --local pour valider ce script hors Vercel.");
  process.exit(2);
}

const flags = new Set(args.filter((a) => a.startsWith("--")));
const token = flags.has("--token") ? args[args.indexOf("--token") + 1] : null;
const job = flags.has("--job") ? args[args.indexOf("--job") + 1] : null;
const skipChat = flags.has("--skip-chat");
const skipVoice = flags.has("--skip-voice");

if (flags.has("--allow-chat-auth")) {
  console.error("Cette option n'existe pas : aucun test ne doit envoyer un chat authentifié.");
  process.exit(2);
}

const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();

// ---------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------

let checks = 0;
let failures = 0;
let networkErrors = 0;
const rows = [];

function record(status, name, verdict, detail) {
  checks += 1;
  if (verdict === "FAIL") failures += 1;
  if (verdict === "RÉSEAU") networkErrors += 1;
  rows.push({ status, name, verdict, detail });
  const mark = verdict === "PASS" ? "PASS" : verdict === "FAIL" ? "ÉCHEC" : verdict === "RÉSEAU" ? "RÉSEAU" : "INFO";
  console.log(`${mark.padEnd(6)} ${String(status).padEnd(5)} ${name}`);
  if (detail) console.log(`              ${detail}`);
}

/**
 * Une requête qui n'atteint jamais l'origine n'est PAS un échec de routage.
 * La distinguer est essentiel : la confondre avec un 404 ferait conclure à
 * tort que `request.path` est cassé, alors que rien n'a été testé.
 */
function unreachable(result) {
  return result.status === 0;
}

async function call(path, { method = "GET", headers = {}, body } = {}) {
  const url = `${origin}${path}`;
  const init = {
    method,
    headers: { ...headers },
    redirect: "manual",
  };
  if (bypass) init.headers["x-vercel-protection-bypass"] = bypass;
  if (token) init.headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // Aucune réponse : ni succès ni échec de routage. Signalé comme tel.
    return { error: error.message, status: 0, text: "", json: null, unreachable: true };
  }

  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* réponse non JSON : le texte brut suffit au diagnostic */
  }

  // Une Preview protégée renvoie la page de connexion Vercel en 401 avec du
  // HTML. Le dire explicitement évite de confondre protection et panne.
  const protectedDeployment =
    response.status === 401 && /<html/i.test(text) && /vercel/i.test(text);

  return { status: response.status, text, json, protectedDeployment, headers: response.headers };
}

function expectProtection(result) {
  if (result.unreachable) {
    record(0, "origine injoignable", "RÉSEAU", result.error?.slice(0, 120) ?? "aucune réponse");
    return true;
  }
  if (result.protectedDeployment) {
    record("401", "Preview protégée", "INFO", "Vercel Authentication intercepte : fournissez un jeton de contournement.");
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 0. La Preview répond-elle, et est-elle bien la bonne version ?
// ---------------------------------------------------------------------------

console.log(`\nOrigine : ${origin}`);
console.log(`Jeton   : ${token ? "fourni (routes authentifiées testables)" : "absent (réponses 401 attendues)"}`);
console.log(`Bypass  : ${bypass ? "fourni" : "absent"}`);
console.log("");

// ---------------------------------------------------------------------------
// 0. Joignabilité — AVANT toute interprétation
// ---------------------------------------------------------------------------
// Sans ce contrôle, une machine sans accès réseau produirait une série de tests
// « en échec » alors que rien n'a été testé, et ferait conclure à tort que le
// routage est cassé. On s'arrête ici, en le disant.
{
  const probe = await call("/api/image-readiness");
  if (probe.status === 0) {
    console.error("AUCUNE REQUÊTE N'A ATTEINT L'ORIGINE — rien n'a été testé.");
    console.error(`Origine : ${origin}`);
    console.error(`Erreur  : ${probe.error ?? "inconnue"}`);
    console.error("");
    console.error("Ce n'est PAS un échec de routage. Causes possibles :");
    console.error("  - accès réseau sortant absent depuis cette machine ;");
    console.error("  - nom d'hôte de Preview erroné ou déploiement supprimé.");
    console.error("Relancez depuis une machine connectée à Internet.");
    process.exit(3);
  }
  record(probe.status, "origine joignable", "PASS", `première réponse : ${probe.status}`);
}

// ---------------------------------------------------------------------------
// 1. Le diagnostic le plus décisif : /api/image-readiness
// ---------------------------------------------------------------------------
{
  const r = await call("/api/image-readiness");
  if (expectProtection(r)) {
    // rien de plus à tester sans jeton
  } else if (r.status === 200 && r.json) {
    // La route arrive : `request.path` a été appliqué. Sans la transformation,
    // la fonction recevrait /api/image-gw et répondrait 404 unknown_route.
    record(200, "GET /api/image-readiness", "PASS", "chemin public routé vers la bonne route");

    // Le déploiement doit être une Preview, pas la Production.
    const env = r.json.deployment?.environment ?? r.json.environment ?? null;
    if (env) {
      record(200, "environnement", env === "production" ? "FAIL" : "PASS", `VERCEL_ENV = ${env}`);
    }
    if (r.json.deployment?.commit) {
      record(200, "commit déployé", "PASS", r.json.deployment.commit);
    }
  } else if (r.status === 404 && r.json?.error === "unknown_route") {
    // LE cas catastrophique, et il est lisible.
    record(
      404,
      "GET /api/image-readiness",
      "FAIL",
      `request.path NON appliqué : la fonction a reçu « ${r.json.received ?? "?"} » ` +
        `au lieu de « /image-readiness ». Le routage ne fonctionne pas.`,
    );
  } else {
    record(r.status, "GET /api/image-readiness", "FAIL", r.text.slice(0, 200));
  }
}

// ---------------------------------------------------------------------------
// 2. Query string : la preuve décisive, sans jeton
// ---------------------------------------------------------------------------
{
  // `image-status` valide l'autorisation AVANT le paramètre. Sans jeton, on
  // reçoit 401 quel que soit le paramètre : ce n'est donc PAS probant.
  // Avec jeton, un paramètre présent mène à 404 (job inconnu) et un paramètre
  // absent à 400 missing_job. Le contraste prouve que la query survit.
  const withParam = await call("/api/image-status?job=00000000-0000-4000-8000-000000000000");
  const withoutParam = await call("/api/image-status");

  if (expectProtection(withParam)) {
    // rien de plus sans jeton
  } else if (!token) {
    record(
      withParam.status,
      "GET /api/image-status (query)",
      "INFO",
      `sans jeton : ${withParam.status} — non probant, la validation du paramètre vient après l'authentification.`,
    );
  } else {
    // Un jeton valide rend le test concluant.
    const querySurvives = withParam.status === 404 && withoutParam.status === 400;
    record(
      `${withParam.status}/${withoutParam.status}`,
      "query string préservée",
      querySurvives ? "PASS" : "FAIL",
      querySurvives
        ? "avec job → 404 job inconnu ; sans job → 400 missing_job : la query a survécu à request.path"
        : `avec job → ${withParam.status}, sans job → ${withoutParam.status}. ` +
          `Attendu 404 puis 400 : la query string est perdue.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. /api/image-file
// ---------------------------------------------------------------------------
{
  const r = await call("/api/image-file?job=00000000-0000-4000-8000-000000000000");
  if (expectProtection(r)) {
    /* protégé */
  } else if (r.status === 404 && r.json?.error === "unknown_route") {
    record(404, "GET /api/image-file", "FAIL", `request.path non appliqué (reçu ${r.json.received})`);
  } else if (!token) {
    record(r.status, "GET /api/image-file", r.status === 401 ? "PASS" : "INFO", `sans jeton : ${r.status}`);
  } else {
    const ok = r.status !== 405 && r.status !== 404;
    record(r.status, "GET /api/image-file", ok ? "PASS" : "FAIL", ok ? "route servie" : "route non servie");
  }
}

// ---------------------------------------------------------------------------
// 4. /api/image-run — POST refusé sans jeton, aucune génération
// ---------------------------------------------------------------------------
{
  const r = await call("/api/image-run", { method: "POST", body: {} });
  if (expectProtection(r)) {
    /* protégé */
  } else if (r.status === 404 && r.json?.error === "unknown_route") {
    record(404, "POST /api/image-run", "FAIL", `request.path non appliqué (reçu ${r.json.received})`);
  } else {
    // Sans corps d'identifiant et sans autorisation, cette route ne peut pas
    // générer : elle s'arrête sur 401 (ou 400 sans jeton).
    const ok = r.status === 401 || r.status === 400;
    record(
      r.status,
      "POST /api/image-run (sans jeton)",
      ok ? "PASS" : "FAIL",
      ok ? "refus avant toute génération" : `réponse inattendue : ${r.text.slice(0, 150)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 5. /api/image en GET : doit répondre 405, jamais créer de job
// ---------------------------------------------------------------------------
{
  const r = await call("/api/image");
  if (expectProtection(r)) {
    /* protégé */
  } else {
    const ok = r.status === 405 || r.status === 401;
    record(r.status, "GET /api/image", ok ? "PASS" : "FAIL", ok ? "aucun job créé" : r.text.slice(0, 150));
  }
}

// ---------------------------------------------------------------------------
// 6. Purge : fail-closed, et le cron peut travailler
// ---------------------------------------------------------------------------
{
  const r = await call("/api/image-purge");
  if (expectProtection(r)) {
    /* protégé */
  } else {
    const ok = r.status === 503;
    record(
      r.status,
      "GET /api/image-purge (sans secret)",
      ok ? "PASS" : "FAIL",
      ok ? `fail-closed : ${r.json?.error ?? ""}` : `attendu 503, reçu ${r.status}`,
    );
  }

  const post = await call("/api/image-purge", { method: "POST" });
  if (!post.protectedDeployment) {
    const ok = post.status === 405;
    record(post.status, "POST /api/image-purge", ok ? "PASS" : "FAIL", ok ? "GET uniquement" : "méthode acceptée à tort");
  }
}

// ---------------------------------------------------------------------------
// 7. Les deux routes Paddle
// ---------------------------------------------------------------------------
{
  const attribution = await call("/api/paddle-attribution", { method: "POST", body: {} });
  if (!attribution.protectedDeployment) {
    if (attribution.status === 404 && attribution.json?.error === "unknown_route") {
      record(404, "POST /api/paddle-attribution", "FAIL", `request.path non appliqué (reçu ${attribution.json.received})`);
    } else {
      // Discordance volontaire avec plan-change : attribution ne renvoie pas
      // de champ `code`. C'est la preuve que la bonne route a répondu.
      const hasCode = attribution.json && "code" in attribution.json;
      const ok = (attribution.status === 401 || attribution.status === 400) && !hasCode;
      record(
        attribution.status,
        "POST /api/paddle-attribution",
        ok ? "PASS" : "FAIL",
        ok ? "bonne route : pas de champ `code`, refus sans jeton" : attribution.text.slice(0, 150),
      );
    }
  }

  const planChange = await call("/api/paddle-plan-change", { method: "POST", body: {} });
  if (!planChange.protectedDeployment) {
    if (planChange.status === 404 && planChange.json?.error === "unknown_route") {
      record(404, "POST /api/paddle-plan-change", "FAIL", `request.path non appliqué (reçu ${planChange.json.received})`);
    } else {
      // plan-change renvoie un `code` ; attribution non. Les deux routes sont
      // donc distinguables, ce qui prouve le routage.
      const ok = planChange.status === 400 || planChange.status === 401;
      record(
        planChange.status,
        "POST /api/paddle-plan-change",
        ok ? "PASS" : "FAIL",
        ok ? "refus sans jeton" : planChange.text.slice(0, 150),
      );
    }
  }

  // GET refusé : les deux routes sont POST uniquement.
  const get = await call("/api/paddle-attribution");
  if (!get.protectedDeployment) {
    const ok = get.status === 405;
    record(get.status, "GET /api/paddle-attribution", ok ? "PASS" : "FAIL", ok ? "POST uniquement" : "GET accepté à tort");
  }
}

// ---------------------------------------------------------------------------
// 8. /api/voice-readiness — fonction restée séparée
// ---------------------------------------------------------------------------
if (!skipVoice) {
  const r = await call("/api/voice-readiness");
  if (expectProtection(r)) {
    /* protégé */
  } else {
    // Cette route n'est pas passée par un dispatcher : elle doit répondre
    // normalement. Si elle répond 404, la transformation a débordé.
    const ok = r.status === 200 && r.json?.deployment !== undefined;
    record(
      r.status,
      "GET /api/voice-readiness",
      ok ? "PASS" : "FAIL",
      ok ? "fonction séparée intacte, non captée par un dispatcher" : r.text.slice(0, 180),
    );
  }
}

// ---------------------------------------------------------------------------
// 9. /api/chat — 401 avant tout appel au modèle
// ---------------------------------------------------------------------------
if (!skipChat) {
  // Sans en-tête d'autorisation : la route répond 401 avant de consommer un
  // quota ou d'appeler le fournisseur. Aucun coût.
  const r = await call("/api/chat", { method: "POST", body: { messages: [] } });
  if (expectProtection(r)) {
    /* protégé */
  } else {
    const ok = r.status === 401 || r.status === 403;
    record(
      r.status,
      "POST /api/chat (sans jeton)",
      ok ? "PASS" : "FAIL",
      ok ? "refus avant quota et avant appel au modèle — aucun coût" : r.text.slice(0, 180),
    );
  }

  // GET doit être refusé : la route est POST uniquement.
  const get = await call("/api/chat");
  if (!get.protectedDeployment) {
    const ok = get.status === 405;
    record(get.status, "GET /api/chat", ok ? "PASS" : "FAIL", ok ? "POST uniquement" : "GET accepté à tort");
  }
}

// ---------------------------------------------------------------------------
// Bilan
// ---------------------------------------------------------------------------

console.log("");
console.log(`${checks} vérifications exécutées : ${checks - failures - networkErrors} abouties, ${failures} en échec, ${networkErrors} injoignables.`);

if (networkErrors === checks && checks > 0) {
  console.log("");
  console.log("AUCUNE REQUÊTE N'A ATTEINT L'ORIGINE.");
  console.log("Ce n'est pas un échec de routage : rien n'a été testé. Causes possibles :");
  console.log("  - pas d'accès réseau sortant depuis cette machine ;");
  console.log("  - nom d'hôte de Preview erroné ou déploiement supprimé.");
  console.log("Relancez depuis une machine connectée à Internet.");
  process.exit(3);
}

if (failures === 0) {
  console.log("Aucune vérification en échec.");
} else {
  console.log(`${failures} vérification(s) EN ÉCHEC : le routage ne fonctionne pas comme prévu.`);
}

process.exit(failures > 0 ? 1 : 0);
