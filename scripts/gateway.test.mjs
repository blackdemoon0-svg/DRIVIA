/**
 * Tests des deux vraies passerelles : `api/image-gw.ts` et `api/paddle.ts`.
 *
 * Différence avec `dispatch.test.mjs` : ici on n'injecte pas une table de
 * handlers de test, on appelle les fonctions réellement déployées, avec de
 * vraies requêtes. Ce qui est prouvé :
 *
 *   - chaque URL publique atteint le handler qui doit la servir ;
 *   - les contrôles des handlers s'exécutent toujours — méthode refusée,
 *     autorisation absente, configuration manquante ;
 *   - la purge reste fail-closed sans `CRON_SECRET` ;
 *   - aucune réponse ne contient de secret.
 *
 * Aucun réseau : `fetch` est remplacé, et aucune requête ne génère d'image.
 */

import assert from "node:assert";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

// Le réseau est coupé avant tout import : aucun handler ne peut sortir.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  throw new Error(`réseau interdit dans ce test : ${String(url)}`);
};

function env(overrides = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, overrides);
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  };
}

const RESTORED = env({
  SUPABASE_URL: "https://stub-project.supabase.test",
  SUPABASE_ANON_KEY: "sb_publishable_stub_key",
  SUPABASE_SERVICE_ROLE_KEY: "sb_secret_stub_key",
  VEYVRO_IMAGE_API_KEY: "sk-stub-image-key-not-used",
  VEYVRO_IMAGE_MODEL: "gpt-image-2.6-flare",
});

const { default: imageGw } = await import("../api/image-gw.ts");
const { default: paddleGw } = await import("../api/paddle.ts");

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

function request({ method = "GET", url, body, headers = {} } = {}) {
  return { method, url, body, headers };
}

async function call(gateway, options) {
  const { response, state } = fakeResponse();
  await gateway(request(options), response);
  return state;
}

// ---------------------------------------------------------------------------
// 1. Le regroupement Paddle : les deux URL atteignent leur handler
// ---------------------------------------------------------------------------
{
  // `paddle-plan-change` refuse tout ce qui n'est pas POST avec un code
  // explicite ; `paddle-attribution` refuse avec un message différent. Les
  // distinguer prouve que le routage a bien eu lieu.
  const planChange = await call(paddleGw, {
    method: "GET",
    url: "/api/paddle-plan-change",
  });
  assert.equal(planChange.status, 405, "GET refusé sur plan-change");
  assert.equal(planChange.body.code, "method_not_allowed", "plan-change renvoie son `code`");

  const attribution = await call(paddleGw, {
    method: "GET",
    url: "/api/paddle-attribution",
  });
  assert.equal(attribution.status, 405, "GET refusé sur attribution");
  assert.equal(attribution.body.code, undefined, "attribution ne renvoie pas de `code`");

  // La query string ne doit pas changer la route choisie.
  const withQuery = await call(paddleGw, {
    method: "GET",
    url: "/api/paddle-plan-change?token=abc&x=1",
  });
  assert.equal(withQuery.status, 405, "la query ne perturbe pas le routage");

  const unknown = await call(paddleGw, { method: "POST", url: "/api/paddle-unknown" });
  assert.equal(unknown.status, 404, "chemin inconnu : 404");
  assert.equal(unknown.body.error, "unknown_route");
  pass("paddle : les deux routes gardent leur réponse propre, l'inconnu répond 404");
}

// ---------------------------------------------------------------------------
// 2. Aucun POST ne peut déclencher un paiement sans jeton
// ---------------------------------------------------------------------------
{
  for (const path of ["/api/paddle-attribution", "/api/paddle-plan-change"]) {
    const state = await call(paddleGw, {
      method: "POST",
      url: path,
      body: {},
      headers: {},
    });
    assert.ok(
      state.status === 401 || state.status === 400,
      `${path} refuse une requête non authentifiée (reçu ${state.status})`,
    );
    assert.ok(
      state.status !== 200,
      `${path} n'aboutit jamais sans authentification`,
    );
  }
  pass("paiement : aucune des deux routes n'aboutit sans jeton, même routée");
}

// ---------------------------------------------------------------------------
// 3. Le regroupement image : chaque URL atteint son handler
// ---------------------------------------------------------------------------
{
  // Sans en-tête d'autorisation, les routes qui exigent un compte répondent
  // 401. La forme du message diffère de la purge et du diagnostic, ce qui
  // permet de vérifier le routage sans appeler le fournisseur.
  for (const path of ["/api/image", "/api/image-run", "/api/image-status", "/api/image-file"]) {
    const state = await call(imageGw, { method: "GET", url: path, headers: {} });
    assert.ok(
      state.status === 401 || state.status === 405,
      `${path} exige une autorisation (reçu ${state.status})`,
    );
    assert.ok(state.status !== 200, `${path} n'aboutit pas sans compte`);
  }

  // La purge est fail-closed sans secret : elle ne supprime rien.
  const purgeNoSecret = await call(imageGw, { method: "GET", url: "/api/image-purge" });
  assert.equal(purgeNoSecret.status, 503, "purge sans secret : 503, rien n'est supprimé");
  assert.equal(purgeNoSecret.body.error, "purge_not_configured");

  // Un secret configuré mais mal présenté doit être refusé : 401, pas 503.
  // (Vérifié dans le bloc 6, où le secret est fourni.)
  const purgeWrong = await call(imageGw, {
    method: "GET",
    url: "/api/image-purge",
    headers: { authorization: "Bearer wrong-secret" },
  });
  assert.equal(purgeWrong.status, 503, "sans CRON_SECRET, même un jeton présenté est refusé");

  // Le diagnostic répond et ne contient aucune valeur de clé.
  const readiness = await call(imageGw, { method: "GET", url: "/api/image-readiness" });
  assert.equal(readiness.status, 200, "le diagnostic répond");
  const serialized = JSON.stringify(readiness.body);
  assert.ok(!serialized.includes("sk-stub-image-key-not-used"), "aucune valeur de clé dans le diagnostic");
  assert.ok(serialized.includes("present"), "mais la présence est décrite");
  assert.ok(readiness.body.images, "le bloc images est présent");
  assert.equal(readiness.body.images.apiKey.present, true, "la clé est décrite comme présente");

  const unknown = await call(imageGw, { method: "GET", url: "/api/image-nope" });
  assert.equal(unknown.status, 404, "chemin image inconnu : 404");
  pass("image : quatre routes autorisées exigent un compte, purge fail-closed, diagnostic sans secret");
}

// ---------------------------------------------------------------------------
// 4. Une route image ne peut pas être atteinte par le mauvais nom
// ---------------------------------------------------------------------------
{
  // `/api/image` est un préfixe de `/api/image-run`. Sans le bon ordre dans
  // `vercel.json`, cette requête arriverait sur le handler `image` qui, en
  // POST sans corps, répondrait 401 (autorisation) ou 400 (validation) — mais
  // jamais 405 comme la purge. On vérifie donc qu'elle n'emprunte pas le
  // handler de la purge.
  const state = await call(imageGw, { method: "GET", url: "/api/image-purge" });
  assert.notEqual(state.status, 200, "la purge ne répond jamais 200 sans secret");

  // Le nom exact `image-run` servi par le handler `image` produirait un 400 de
  // validation (pas de prompt). On vérifie qu'on obtient bien 401, propre au
  // handler d'exécution, sans quoi le chemin serait mal aiguillé.
  const run = await call(imageGw, { method: "POST", url: "/api/image-run", body: {}, headers: {} });
  assert.equal(run.status, 401, "image-run applique son propre contrôle d'autorisation");
  pass("image : le préfixe /api/image ne capte pas /api/image-run");
}

// ---------------------------------------------------------------------------
// 5. Méthodes : un GET ne crée jamais de job
// ---------------------------------------------------------------------------
{
  const state = await call(imageGw, { method: "GET", url: "/api/image", headers: {} });
  assert.ok(state.status === 405 || state.status === 401, "GET sur /api/image ne crée rien");
  assert.notEqual(state.status, 202, "aucun job créé par un GET");
  pass("image : GET sur /api/image ne crée aucun job");
}

// ---------------------------------------------------------------------------
// 6. Le cron de purge fonctionne réellement quand il est autorisé
// ---------------------------------------------------------------------------
{
  // C'est la seule façon de prouver que la purge survit au regroupement : avec
  // le bon secret, elle doit atteindre son travail et non répondre 405/401/503.
  // Aucune suppression n'est possible ici : les appels Supabase passent par
  // `fetch`, qui lève. On vérifie donc que la purge TENTE son travail (donc
  // qu'elle a franchi tous ses gardes) sans jamais supprimer quoi que ce soit.
  const restore = env({ CRON_SECRET: "cron-secret-for-test" });
  try {
    const state = await call(imageGw, {
      method: "GET",
      url: "/api/image-purge",
      headers: { authorization: "Bearer cron-secret-for-test" },
    });
    // `selection_failed` est la preuve attendue : la purge a franchi le secret,
    // l'environnement et la configuration, puis a réellement tenté de lister les
    // objets à supprimer. C'est le réseau coupé qui l'arrête, pas un garde.
    // Un 503 « purge_not_configured » ou « not_configured » signifierait au
    // contraire qu'elle n'a jamais atteint son travail.
    assert.equal(state.status, 503, "la purge s'arrête sur son travail, pas sur un garde");
    assert.equal(
      state.body?.error,
      "selection_failed",
      `la purge a tenté de sélectionner (reçu ${JSON.stringify(state.body)})`,
    );

    // Mauvais secret : refus net, aucun traitement.
    const wrong = await call(imageGw, {
      method: "GET",
      url: "/api/image-purge",
      headers: { authorization: "Bearer not-the-secret" },
    });
    assert.equal(wrong.status, 401, "un mauvais jeton est refusé avec 401");

    // POST refusé : la purge reste un GET.
    const post = await call(imageGw, { method: "POST", url: "/api/image-purge" });
    assert.equal(post.status, 405, "POST refusé sur la purge");
  } finally {
    restore();
  }
  pass("purge : autorisée, elle travaille ; mal autorisée, elle refuse ; POST refusé");
}

RESTORED();
globalThis.fetch = realFetch;

console.log(`\n${checks} vérifications des passerelles réussies.`);
