/**
 * Harnais de test de `scripts/preview-probe.js`.
 *
 * POURQUOI CE FICHIER EXISTE
 * --------------------------
 * `preview-probe.js` est destiné à être collé dans une console de navigateur.
 * Il ne peut pas être vérifié par `node --check` seul, ni par un test unitaire
 * ordinaire : il lui faut un DOM, un `location`, `fetch`, `localStorage` et un
 * presse-papiers. `jsdom` fournit les premiers.
 *
 * Ce harnais ne remplace PAS la vérification sur la vraie Preview : il vérifie
 * que l'outil lui-même est correct, avant de le confier à l'utilisateur. La
 * vérification du routage, elle, se fait sur le déploiement réel.
 *
 * QUATRE SCÉNARIOS
 *   1. origine de PRODUCTION          → refus avant toute requête ;
 *   2. routage correct                → 0 échec ;
 *   3. `request.path` non appliqué    → échecs nommés, et non des silences ;
 *   4. jeton Supabase refusé          → « NON TESTÉ », jamais « ÉCHEC ».
 *
 * Aucun test ne prouve ici le comportement de Vercel : ils prouvent que la
 * sonde rapporte fidèlement ce qu'elle reçoit.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const PROBE = readFileSync(new URL("./preview-probe.js", import.meta.url), "utf8");

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

/**
 * Exécute la sonde dans un DOM simulé.
 *
 * @param {object} options
 * @param {string} options.hostname   hôte de la page (détermine Preview/Production)
 * @param {object} options.routes     chemin+requête → { statut, json }
 * @param {string|null} options.jeton jeton présent dans localStorage (null = absent)
 * @param {boolean} options.repondreAuth si false, 401 sur authorization
 */
async function runProbe({ hostname, routes, jeton = null, repondreAuth = true }) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: `https://${hostname}/`,
    pretendToBeVisual: true,
    // `outside-only` crée un vrai contexte de fenêtre : `location`, `fetch`,
    // `console` et `localStorage` sont ceux de la page simulée, exactement
    // comme dans une console de navigateur.
    runScripts: "outside-only",
  });
  const { window } = dom;

  // --- presse-papiers : on capture ce que la sonde y dépose ----------------
  const presse = { texte: null };
  window.navigator.clipboard = {
    writeText: async (texte) => {
      presse.texte = texte;
    },
  };

  // --- localStorage : session applicative éventuelle ------------------------
  if (jeton) {
    window.localStorage.setItem(
      "sb-stub-project-auth-token",
      JSON.stringify({ access_token: jeton }),
    );
  }

  // --- fetch simulé --------------------------------------------------------
  const appels = [];
  window.fetch = async (chemin, init) => {
    const options = init || {};
    const methode = options.method || "GET";
    appels.push({
      chemin,
      method: methode,
      authorization: (options.headers || {}).authorization ?? null,
      credentials: options.credentials,
    });

    // La réponse dépend de la MÉTHODE, comme sur le vrai serveur. C'est ce qui
    // permet de vérifier que `POST /api/image-purge` est refusé alors que le
    // `GET` répond 503, sans quoi le harnais mentirait sur le comportement.
    const cle = `${methode} ${chemin}`;
    const route = routes[cle] ?? routes[chemin] ?? routes[chemin.split("?")[0]] ?? null;

    if (route === "login") {
      return {
        status: 302,
        headers: { get: () => "https://vercel.com/login" },
        type: "basic",
        text: async () => "",
      };
    }

    if (!route) {
      return { status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: "not_found" }) };
    }

    const hasAuth = typeof options.headers?.authorization === "string";
    if (hasAuth && !repondreAuth) {
      return { status: 401, headers: { get: () => null }, text: async () => JSON.stringify({ error: "unauthorized" }) };
    }

    return {
      status: route.statut,
      headers: { get: () => null },
      text: async () => JSON.stringify(route.json ?? {}),
    };
  };

  // --- console capturée ----------------------------------------------------
  const journal = [];
  window.console = {
    log: (...args) => journal.push(args.filter((a) => typeof a === "string").join(" ")),
    error: (...args) => journal.push(args.filter((a) => typeof a === "string").join(" ")),
    warn: () => {},
  };

  // --- la sonde s'exécute dans ce contexte ---------------------------------
  // La sonde est une IIFE : on l'évalue dans la portée de la fenêtre simulée
  // pour que `location`, `fetch`, `console` et `localStorage` soient les siens.
  const corps = PROBE.replace(/^\/\*[\s\S]*?\*\/\s*/, "");
  window.eval(corps);

  // La sonde est asynchrone : on attend qu'elle ait produit son rapport, ou
  // qu'elle se soit arrêtée sur l'origine. Aucune attente arbitraire : on
  // scrute l'état qu'elle publie elle-même.
  const debut = Date.now();
  while (!window.__probeRapport && !window.__probeArret && Date.now() - debut < 5000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const resultat = window.__probeRapport ?? window.__probeArret ?? null;

  return { rapport: resultat, depose: window.__probeRapport, presse: presse.texte, appels, journal, dom };
}

// ---------------------------------------------------------------------------
// Jeu de réponses « routage correct »
// ---------------------------------------------------------------------------

function routesCorrectes() {
  return {
    "/api/image-readiness": {
      statut: 200,
      json: { deployment: { environment: "preview", commit: "8b0c677" } },
    },
    "/api/image": { statut: 405, json: { error: "method_not_allowed" } },
    "GET /api/image-purge": { statut: 503, json: { error: "purge_not_configured" } },
    "POST /api/image-purge": { statut: 405, json: { error: "method_not_allowed" } },
    "GET /api/paddle-attribution": { statut: 405, json: { error: "Only POST requests are supported." } },
    "GET /api/chat": { statut: 405, json: { error: "method_not_allowed" } },
    // `image-run` : GET refusé, POST refuse aussi sans jeton (mais autrement).
    "GET /api/image-run": { statut: 405, json: { error: "method_not_allowed" } },
    "POST /api/image-run": { statut: 401, json: { error: "unauthorized" } },
    "/api/image-run": { statut: 405, json: { error: "method_not_allowed" } },
    "/api/image-file?job=00000000-0000-4000-8000-000000000000": {
      statut: 404,
      json: { error: "job_not_found" },
    },
    "/api/image-purge": { statut: 503, json: { error: "purge_not_configured" } },
    "/api/image-status": { statut: 400, json: { error: "missing_job" } },
    "/api/image-status?job=00000000-0000-4000-8000-000000000000": {
      statut: 404,
      json: { error: "job_not_found" },
    },
    "/api/paddle-attribution": {
      statut: 401,
      json: { error: "A valid Supabase access token is required." },
    },
    "/api/paddle-plan-change": { statut: 400, json: { error: "invalid_body", code: "invalid_body" } },
    "/api/voice-readiness": { statut: 200, json: { deployment: { environment: "preview" } } },
    "/api/chat": { statut: 401, json: { error: "unauthorized" } },
  };
}

// ---------------------------------------------------------------------------
// 1. Origine de PRODUCTION : refus avant toute requête
// ---------------------------------------------------------------------------
{
  const { rapport, appels } = await runProbe({
    hostname: "www.veyvro.dev",
    routes: routesCorrectes(),
  });

  assert.equal(rapport?.arrete, true, "la sonde s'arrête sur la Production");
  assert.equal(rapport.raison, "origine_production", "la raison est nommée");
  assert.equal(appels.length, 0, `aucune requête ne doit partir (reçues : ${appels.length})`);
  pass("sécurité : sur www.veyvro.dev, la sonde refuse sans émettre une seule requête");
}

// ---------------------------------------------------------------------------
// 2. Origine non reconnue : refus aussi
// ---------------------------------------------------------------------------
{
  const { rapport, appels } = await runProbe({
    hostname: "exemple.test",
    routes: routesCorrectes(),
  });
  assert.equal(rapport?.arrete, true);
  assert.equal(rapport.raison, "origine_non_preview");
  assert.equal(appels.length, 0, "aucune requête émise");
  pass("sécurité : un hôte inconnu est refusé avant toute requête");
}

// ---------------------------------------------------------------------------
// 3. Routage correct : aucune requête dangereuse, aucun échec
// ---------------------------------------------------------------------------
{
  const { rapport, presse, appels } = await runProbe({
    hostname: "drivia-git-arena-6a5a0c22-drivia-projets.vercel.app",
    routes: routesCorrectes(),
    jeton: "jeton-de-test-factice",
  });

  assert.ok(rapport, "la sonde rend un rapport");
  assert.equal(rapport.resume.echecs, 0, `aucun échec attendu (${JSON.stringify(rapport.resume)})\n` +
    rapport.verifications.filter(v=>v.verdict==="ÉCHEC").map(v=>`  · ${v.nom} [${v.statut}] — ${v.detail}`).join("\n"));
  assert.equal(rapport.resume.nonTestees, 0, "aucun point non testé");

  // Aucun POST sur /api/image : aucun job donc aucune génération.
  const postImage = appels.filter((a) => a.chemin === "/api/image" && a.method === "POST");
  assert.equal(postImage.length, 0, "aucun POST /api/image : aucune image générée");

  // Aucun POST sur /api/image-run avec un identifiant.
  const postRun = appels.filter(
    (a) => a.chemin === "/api/image-run" && a.method === "POST",
  );
  for (const appel of postRun) {
    assert.equal(appel.authorization, null, "POST /api/image-run part sans jeton : ne peut pas générer");
  }

  // Aucune suppression.
  const suppressions = appels.filter((a) => a.method === "DELETE");
  assert.equal(suppressions.length, 0, "aucune requête DELETE");

  // Les requêtes sont bien same-origin avec cookies automatiques.
  for (const appel of appels) {
    assert.equal(appel.credentials, "same-origin", "chaque requête demande les cookies same-origin");
  }

  // Le rapport ne contient aucun secret.
  const serialise = presse ?? JSON.stringify(rapport);
  assert.ok(!serialise.includes("jeton-de-test-factice"), "le jeton n'est pas dans le rapport");

  pass("routage correct : 0 échec, aucun POST dangereux, aucun secret dans le rapport");
}

// ---------------------------------------------------------------------------
// 4. `request.path` non appliqué : les échecs sont nommés
// ---------------------------------------------------------------------------
{
  const routes = {};
  for (const cle of Object.keys(routesCorrectes())) {
    routes[cle] = { statut: 404, json: { error: "unknown_route", received: "/image-gw" } };
  }
  routes["/api/voice-readiness"] = { statut: 200, json: { deployment: { environment: "preview" } } };
  routes["/api/chat"] = { statut: 401, json: { error: "unauthorized" } };

  const { rapport } = await runProbe({
    hostname: "drivia-git-preview-projets.vercel.app",
    routes,
    jeton: "jeton-de-test-factice",
  });

  assert.ok(rapport.resume.echecs > 0, "des échecs doivent être rapportés");
  const detail = rapport.verifications
    .filter((v) => v.verdict === "ÉCHEC")
    .map((v) => v.detail)
    .join(" | ");
  assert.ok(
    /request\.path NON appliqué|request\.path non appliqué/.test(detail),
    `la cause doit être nommée, reçu : ${detail.slice(0, 200)}`,
  );
  pass("routage cassé : les échecs nomment explicitement request.path");
}

// ---------------------------------------------------------------------------
// 5. Jeton refusé : « NON TESTÉ », jamais « ÉCHEC »
// ---------------------------------------------------------------------------
{
  const { rapport } = await runProbe({
    hostname: "drivia-git-preview-projets.vercel.app",
    routes: routesCorrectes(),
    jeton: "jeton-expire",
    repondreAuth: false, // toute requête authentifiée reçoit 401
  });

  const query = rapport.verifications.find((v) => v.nom === "conservation de la query string");
  assert.ok(query, "la vérification de query string est présente");
  assert.equal(
    query.verdict,
    "NON TESTÉ",
    `un jeton refusé ne doit jamais produire un échec (reçu : ${query.verdict})`,
  );
  assert.equal(rapport.resume.echecs, 0, "et le bilan ne compte aucun échec");
  pass("jeton expiré : « NON TESTÉ » et non « ÉCHEC » — pas de faux négatif");
}

// ---------------------------------------------------------------------------
// 6. Session Vercel expirée : détectée, pas interprétée
// ---------------------------------------------------------------------------
{
  // Toutes les routes redirigent vers la connexion Vercel.
  const routes = {};
  for (const cle of Object.keys(routesCorrectes())) routes[cle] = "login";
  const { rapport } = await runProbe({
    hostname: "drivia-git-preview-projets.vercel.app",
    routes,
    jeton: "jeton-de-test-factice",
  });

  assert.equal(rapport.resume.echecs, 0,
    "une session expirée n'est pas un échec de routage : " +
    rapport.verifications.filter(v=>v.verdict==="ÉCHEC").map(v=>v.nom).join(", "));
  assert.ok(rapport.resume.nonTestees > 0, "elle est rapportée comme non testée");
  pass("session expirée : détectée et rapportée comme non testée");
}

// ---------------------------------------------------------------------------
// 7. Aucun accès aux cookies, en aucune circonstance
// ---------------------------------------------------------------------------
{
  // Le code de la sonde ne doit contenir aucune lecture de cookie, hors
  // commentaire : la garantie est structurelle, pas déclarative.
  const sansCommentaires = PROBE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(
    !/document\s*\.\s*cookie/.test(sansCommentaires),
    "la sonde ne lit jamais document.cookie",
  );
  assert.ok(
    !/localStorage\s*\.\s*setItem/.test(sansCommentaires),
    "la sonde n'écrit jamais dans le stockage",
  );
  assert.ok(
    !/sessionStorage/.test(sansCommentaires),
    "la sonde ne touche pas au stockage de session",
  );
  pass("garantie structurelle : aucune lecture de cookie, aucune écriture de stockage");
}

// ---------------------------------------------------------------------------
// 8. La commande à coller se décode et s'évalue correctement
// ---------------------------------------------------------------------------
{
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, readFileSync: lire, unlinkSync } = await import("node:fs");

  execFileSync("node", ["scripts/make-probe-snippet.mjs"], { stdio: "ignore", cwd: new URL("../", import.meta.url) });

  const snippetPath = new URL("../PREVIEW-PROBE.txt", import.meta.url);
  const snip = lire(snippetPath, "utf8").trim();

  assert.ok(snip.startsWith("eval(decodeURIComponent(escape(atob("), "la commande décode du base64");
  assert.ok(!snip.includes("\n"), "la commande tient sur une seule ligne, copiable d'un bloc");

  const encoded = snip.match(/atob\("([^"]+)"\)/)[1];
  const source = Buffer.from(encoded, "base64").toString("utf8");
  assert.ok(source.includes("verifierPreview"), "le code décodé est bien la sonde");
  assert.ok(/^\s*/.test(source), "le décodage ne perd rien");

  // Le code décodé doit être syntaxiquement valide et identique au source
  // privé de son en-tête de commentaires.
  writeFileSync("/tmp/_probe-decoded.js", source);
  execFileSync("node", ["--check", "/tmp/_probe-decoded.js"], { stdio: "ignore" });
  unlinkSync("/tmp/_probe-decoded.js");

  const attendu = PROBE.replace(/^\/\*[\s\S]*?\*\/\s*/, "");
  assert.equal(source, attendu, "la commande colle exactement le script du dépôt");
  pass("commande : décodage vérifié, ligne unique, code identique au dépôt");
}

console.log(`\n${checks} vérifications de la sonde navigateur réussies.`);
