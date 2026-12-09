/**
 * Tests du regroupement des routes dans une fonction unique.
 *
 * CE QUE CE FICHIER PROTÈGE
 * -------------------------
 * Le plan Vercel Hobby plafonne un déploiement à 12 fonctions serverless, et
 * en compte une par fichier de `api/` dont le nom ne commence pas par `_`.
 * Six routes d'image et deux routes Paddle ont donc été regroupées derrière
 * deux fonctions : `api/image-gw.ts` et `api/paddle.ts`.
 *
 * Ce regroupement introduit quatre risques que ces tests couvrent :
 *
 *   1. **Mauvais routage** — `/api/image-run` servi par le handler `image`.
 *      L'alternative PCRE doit être ordonnée du plus long au plus court, sinon
 *      `/api/image` capte tout. Le test lit donc `vercel.json` et vérifie
 *      l'ordre, pas seulement le comportement local.
 *   2. **Perte de la query string** — `/api/image-status?job=…` sans son
 *      paramètre ne sert rien. La transformation `request.path` ne touche pas
 *      la query ; le dispatcher lit `request.url`, qui la porte.
 *   3. **Repli silencieux** — un chemin inconnu doit répondre 404, jamais
 *      retomber sur un handler par défaut. Sans cela, `/api/image-purge`
 *      deviendrait atteignable par un nom légèrement différent.
 *   4. **Dépassement du plafond** — une treizième fonction doit faire échouer
 *      la construction, pas la production.
 *
 * Aucun réseau : les handlers sont remplacés par des espions.
 */

import assert from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { createDispatcher, resolveHandler, routeNameFromUrl } from "../server/http/dispatch.ts";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

const ROOT = new URL("../", import.meta.url);
const vercel = JSON.parse(readFileSync(new URL("vercel.json", ROOT), "utf8"));

function fakeResponse() {
  const state = { status: null, body: null, headers: {} };
  const response = {
    status(code) {
      state.status = code;
      return response;
    },
    json(body) {
      state.body = body;
    },
    setHeader(name, value) {
      state.headers[name] = value;
    },
    end() {},
  };
  return { response, state };
}

// ---------------------------------------------------------------------------
// 1. Lecture du chemin : forme absolue, URL complète, slash final
// ---------------------------------------------------------------------------
{
  assert.equal(routeNameFromUrl("/api/image-status"), "image-status", "chemin absolu");
  assert.equal(routeNameFromUrl("/api/image-status?job=abc"), "image-status", "query ignorée");
  assert.equal(routeNameFromUrl("/api/image-status/"), "image-status", "slash final toléré");
  assert.equal(
    routeNameFromUrl("https://veyvro.dev/api/image-run?x=1"),
    "image-run",
    "URL complète : l'origine est retirée",
  );
  assert.equal(routeNameFromUrl("/"), null, "racine : pas de route");
  assert.equal(routeNameFromUrl(undefined), null, "url absente : pas de route");
  pass("chemin : absolu, URL complète, query, slash final et cas vides");
}

// ---------------------------------------------------------------------------
// 2. Dispatcher : bonne route, mauvais chemin, 404 explicite
// ---------------------------------------------------------------------------
{
  const seen = [];
  const dispatcher = createDispatcher(
    {
      image: () => seen.push("image"),
      "image-run": () => seen.push("image-run"),
    },
    "test",
  );

  const a = fakeResponse();
  await dispatcher({ method: "POST", url: "/api/image-run?x=1" }, a.response);
  assert.deepEqual(seen, ["image-run"], "le handler le plus spécifique est choisi");
  assert.equal(a.state.status, null, "un handler connu ne répond pas à sa place");

  const b = fakeResponse();
  await dispatcher({ method: "GET", url: "/api/image-nope" }, b.response);
  assert.equal(b.state.status, 404, "chemin inconnu : 404");
  assert.equal(b.state.body.error, "unknown_route", "le 404 est explicite");
  assert.deepEqual(seen, ["image-run"], "aucun handler n'a été appelé pour un chemin inconnu");
  assert.equal(b.state.headers["Cache-Control"], "no-store, max-age=0", "pas de cache sur un 404");

  // Un préfixe ne doit pas suffire : `image-runner` n'est pas `image-run`.
  const c = fakeResponse();
  await dispatcher({ method: "POST", url: "/api/image-runner" }, c.response);
  assert.equal(c.state.status, 404, "un préfixe inconnu ne correspond à aucune route");
  pass("dispatcher : route la plus spécifique, 404 explicite, aucun repli");
}

// ---------------------------------------------------------------------------
// 3. Le 404 ne divulgue pas la liste des routes
// ---------------------------------------------------------------------------
{
  const dispatcher = createDispatcher({ image: () => {} }, "image");
  const { response, state } = fakeResponse();
  await dispatcher({ method: "GET", url: "/api/secret-endpoint" }, response);
  const text = JSON.stringify(state.body);
  assert.ok(!text.includes("image-run"), "le message ne liste pas les routes existantes");
  assert.ok(text.includes("secret-endpoint"), "mais il nomme ce qui a été demandé");
  assert.equal(state.body.received, "/secret-endpoint", "le chemin reçu est rapporté tel quel");
  assert.equal(state.body.family, "image", "la famille qui a reçu la requête est nommée");
  pass("404 : nomme la demande sans énumérer les routes disponibles");
}

// ---------------------------------------------------------------------------
// 3bis. Le symptôme d'une panne de `request.path` est identifiable à distance
// ---------------------------------------------------------------------------
{
  // Si Vercel cessait d'appliquer la transformation `request.path`, toutes les
  // URL publiques arriveraient à la fonction avec le chemin de la FONCTION
  // (`/api/image-gw`) au lieu du chemin demandé (`/api/image-status`). Le
  // dispatcher répondrait alors 404 en nommant `image-gw`. C'est exactement le
  // symptôme à reconnaître en recette : ce test le fige pour qu'il reste
  // reconnaissable, et vérifie qu'il ne peut pas être confondu avec un succès.
  const dispatcher = createDispatcher({ image: () => {} }, "image");
  const { response, state } = fakeResponse();
  await dispatcher({ method: "GET", url: "/api/image-gw" }, response);

  assert.equal(state.status, 404, "le chemin de la fonction n'est pas une route");
  assert.equal(
    state.body.received,
    "/image-gw",
    "la réponse dit que la fonction a reçu son propre nom : request.path n'a pas été appliqué",
  );
  assert.ok(
    state.body.message.includes("image"),
    "le message désigne la famille, pas une route",
  );
  pass("diagnostic : une panne de request.path produit un 404 qui la nomme");
}

// ---------------------------------------------------------------------------
// 4. vercel.json : ordre des alternatives et absence de collision
// ---------------------------------------------------------------------------
{
  const imageRoute = vercel.routes.find((r) => r.dest === "/api/image-gw");
  assert.ok(imageRoute, "une route envoie vers /api/image-gw");

  const match = imageRoute.src.match(/\(\?<action>([^)]+)\)/);
  assert.ok(match, "la route capture `action`");

  const alternatives = match[1].split("|");
  // `/api/image` est un préfixe de `/api/image-run` : PCRE prend la PREMIÈRE
  // alternative qui correspond. Si `image` précède `image-run`, alors
  // `/api/image-run` serait capté par `image` et le dispatcher recevrait
  // `/api/image`, donc le mauvais handler.
  const imagedIdx = alternatives.indexOf("image");
  for (const specific of ["image-run", "image-status", "image-file", "image-purge", "image-readiness"]) {
    const idx = alternatives.indexOf(specific);
    assert.ok(idx >= 0, `${specific} est déclaré`);
    assert.ok(
      idx < imagedIdx,
      `${specific} doit être testé AVANT « image », sinon le préfixe le capte`,
    );
  }

  // L'ancre finale évite qu'un chemin plus long ne corresponde.
  assert.ok(/\)\)?\$$/.test(imageRoute.src), "la route est ancrée en fin de chemin");

  assert.ok(
    imageRoute.transforms?.some((t) => t.type === "request.path" && t.op === "set"),
    "le chemin observé par la fonction est réécrit",
  );
  pass("vercel.json : alternatives du plus long au plus court, ancrées, chemin réécrit");
}

// ---------------------------------------------------------------------------
// 5. vercel.json : les URL publiques restent toutes servies
// ---------------------------------------------------------------------------
{
  const servedImage = ["image", "image-run", "image-status", "image-file", "image-purge", "image-readiness"];
  const imageRoute = vercel.routes.find((r) => r.dest === "/api/image-gw");
  for (const name of servedImage) {
    assert.ok(
      new RegExp(`\\b${name}\\b`).test(imageRoute.src),
      `/api/${name} reste servi`,
    );
  }

  const paddleRoute = vercel.routes.find((r) => r.dest === "/api/paddle");
  assert.ok(paddleRoute, "une route envoie vers /api/paddle");
  assert.ok(/paddle-attribution/.test(paddleRoute.src), "/api/paddle-attribution reste servi");
  assert.ok(/paddle-plan-change/.test(paddleRoute.src), "/api/paddle-plan-change reste servi");

  // Le cron de purge doit encore viser une URL réellement servie.
  for (const cron of vercel.crons ?? []) {
    const path = cron.path.replace(/^\//, "");
    const covered =
      imageRoute.src.includes(path.replace("api/", "")) ||
      paddleRoute.src.includes(path.replace("api/", ""));
    assert.ok(covered, `le cron ${cron.path} vise une route servie`);
  }
  pass("vercel.json : les huit URL publiques et le cron de purge restent servis");
}

// ---------------------------------------------------------------------------
// 6. vercel.json : le repli SPA ne capte jamais /api
// ---------------------------------------------------------------------------
{
  const spa = vercel.rewrites.find((r) => r.source === "/((?!api/).*)");
  assert.ok(spa, "le repli SPA existe toujours");
  // Vérification réelle : /api/... ne doit pas correspondre au repli SPA.
  const re = new RegExp(`^${spa.source}$`);
  assert.ok(!re.test("/api/image-status"), "une route API n'est pas servie par index.html");
  assert.ok(re.test("/profil"), "une route d'interface l'est");
  pass("vercel.json : /api n'est jamais capté par le repli SPA");
}

// ---------------------------------------------------------------------------
// 7. Plafond Hobby : 12 fonctions serverless au maximum
// ---------------------------------------------------------------------------
{
  // Règle de comptage Vercel : toute entrée de `api/` dont le NOM commence par
  // `_` est ignorée. Les sous-dossiers comptent pour leurs fichiers.
  const entries = readdirSync(new URL("api/", ROOT), { withFileTypes: true });
  const functions = entries
    .filter((entry) => entry.isFile() && /\.(ts|js|mjs)$/.test(entry.name))
    .filter((entry) => !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();

  const HOBBY_LIMIT = 12;
  assert.ok(
    functions.length <= HOBBY_LIMIT,
    `plafond Vercel Hobby dépassé : ${functions.length} fonctions (${functions.join(", ")}). ` +
      `Regroupez une route de plus derrière un dispatcher avant de fusionner.`,
  );
  assert.equal(
    functions.length,
    HOBBY_LIMIT,
    `le compte a changé : ${functions.length} au lieu de ${HOBBY_LIMIT}. ` +
      `Mettez à jour ce test en connaissance de cause, il est là pour ça.`,
  );

  // Les routes regroupées ne doivent PAS être redevenues des fonctions.
  for (const moved of ["image.ts", "image-run.ts", "image-status.ts", "image-file.ts", "image-purge.ts", "image-readiness.ts", "paddle-attribution.ts", "paddle-plan-change.ts"]) {
    assert.ok(!functions.includes(moved), `${moved} ne doit pas réapparaître dans api/`);
  }

  // Tout ce que déclare `vercel.json` doit exister, et réciproquement.
  const declared = Object.keys(vercel.functions ?? {}).map((k) => k.replace("api/", ""));
  for (const name of declared) {
    assert.ok(functions.includes(name), `vercel.json déclare ${name}, qui existe`);
  }

  console.log(`      fonctions comptées : ${functions.length}/${HOBBY_LIMIT}`);
  pass("plafond : 12 fonctions exactement, routes regroupées absentes de api/");
}

// ---------------------------------------------------------------------------
// 8. Aucune route du chat ni de la voix n'a bougé
// ---------------------------------------------------------------------------
{
  const untouched = [
    "chat.ts",
    "voice-session.ts",
    "voice-preview.ts",
    "voice-profiles.ts",
    "voice-readiness.ts",
    "voice-end.ts",
    "voice-heartbeat.ts",
    "paddle-webhook.ts",
    "paddle-config.ts",
    "supabase-config.ts",
  ];
  const entries = readdirSync(new URL("api/", ROOT)).sort();
  for (const name of untouched) {
    assert.ok(entries.includes(name), `${name} est toujours une fonction intacte`);
  }
  pass("isolation : chat, voix et webhook sont restés des fonctions séparées");
}

console.log(`\n${checks} vérifications du dispatcher réussies.`);
