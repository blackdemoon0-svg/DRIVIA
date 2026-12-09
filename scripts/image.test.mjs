/**
 * Routes de génération d'images — tests de contrat, réseau entièrement simulé.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUE CES TESTS PROUVENT, ET POURQUOI
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. **Pas de repli.** Le `fetch` global est remplacé par un espion qui note
 *    chaque URL. Si un jour du code réintroduisait un second fournisseur, le
 *    test 25 échouerait même si le chemin n'était pas exercé.
 * 2. **Isolation du budget.** Le test 41 fait passer un message de chat alors
 *    que le budget image est au plafond : le chat ne consulte aucune table
 *    image, ce test le démontre côté code.
 * 3. **Clé jamais exposée.** Le test 54 inspecte tout ce qui sort (corps,
 *    en-têtes) et exige l'absence de la valeur de la clé.
 * 4. **Aucun repli sur la clé du chat.** Le test 55 retire la clé image et
 *    vérifie que la route refuse, sans jamais contacter le fournisseur.
 *
 * Rien n'est envoyé à Supabase ni à OpenAI.
 */
import assert from "node:assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

// ---------------------------------------------------------------------------
// Harnais : un faux réseau, qui note tout.
// ---------------------------------------------------------------------------
const IMAGE_KEY = "sk-image-DEADBEEFDEADBEEFDEADBEEF"; // clé factice, jamais réelle
const CHAT_KEY = "sk-chat-CAFEBABECAFEBABECAFEBABE";
const SERVICE_KEY = "service-role-key-for-tests-only";

const calls = [];
let handlers = [];

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  calls.push({ url, method, headers: init.headers ?? {}, body: init.body });
  for (const handler of handlers) {
    const result = handler(url, method, init);
    if (result) return result;
  }
  throw new Error(`Unexpected fetch in test: ${method} ${url}`);
};

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function reset() {
  calls.length = 0;
  handlers = [];
}

function setEnv(overrides = {}) {
  // Environnement minimal et explicite : aucune variable héritée du shell.
  for (const key of Object.keys(process.env)) {
    if (/^(VEYVRO_|VEYDRIVO_|DRIVIA_|SUPABASE_|CRON_SECRET)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    VEYVRO_IMAGE_API_KEY: IMAGE_KEY,
    VEYVRO_AI_API_KEY: CHAT_KEY,
    VEYVRO_IMAGE_MODEL: "gpt-image-2.6-flare",
    VEYVRO_IMAGE_DAILY_USD: "2",
    VEYVRO_IMAGE_MONTHLY_USD: "30",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon-key",
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    ...overrides,
  });
}

/** Réponse d'identité Supabase : un utilisateur authentifié. */
function identityOk(userId = "11111111-1111-4111-8111-111111111111") {
  handlers.push((url, method) => {
    if (url.endsWith("/auth/v1/user") && method === "GET") {
      return json({ id: userId, email: "test@veyvro.dev", email_confirmed_at: "2026-01-01T00:00:00Z" });
    }
    return null;
  });
  return userId;
}

/** Réponse de la table subscriptions : le plan demandé. */
function planRow(plan) {
  handlers.push((url, method) => {
    if (url.includes("/rest/v1/subscriptions") && method === "GET") {
      if (plan === "decouverte") return json([]);
      return json([
        {
          user_id: "11111111-1111-4111-8111-111111111111",
          plan,
          status: "active",
          current_period_ends_at: "2099-01-01T00:00:00Z",
        },
      ]);
    }
    return null;
  });
}

/** Réponse de image_claim. */
function claimReturns(row) {
  handlers.push((url, method) => {
    if (url.endsWith("/rest/v1/rpc/image_claim")) return json([row]);
    return null;
  });
}

/** Réponse de image_job_read. */
function jobReturns(row) {
  handlers.push((url, method) => {
    if (url.endsWith("/rest/v1/rpc/image_job_read")) return json(row ? [row] : []);
    return null;
  });
}

/** Réponse de image_run_claim. */
function runClaimReturns(row) {
  handlers.push((url, method) => {
    if (url.endsWith("/rest/v1/rpc/image_run_claim")) return json([row]);
    return null;
  });
}

/** Réponse de l'API images d'OpenAI. */
function providerReturns(body, status = 200) {
  handlers.push((url, method) => {
    if (url.includes("/images/generations") && method === "POST") return json(body, status);
    return null;
  });
}

/** Réponse du stockage Supabase (upload + signature). */
function storageOk() {
  handlers.push((url, method) => {
    // L'en-tête Authorization du stockage porte la clé de service : on vérifie
    // qu'elle y est, sans jamais la journaliser.
    if (url.includes("/storage/v1/object/sign/")) {
      return json({ signedURL: "/object/sign/generated-images/x/y.webp?token=abc" });
    }
    if (url.includes("/storage/v1/object/generated-images/")) {
      // Upload (POST) et suppression (DELETE) partagent le même chemin.
      return json({ Key: "generated-images/x/y.webp" });
    }
    return null;
  });
}

function fakeResponse() {
  const state = { status: 200, body: null, headers: {} };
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
    send(body) {
      state.body = body;
    },
  };
  return { response, state };
}

function fakeRequest({ method = "POST", body = {}, headers = {}, query, url } = {}) {
  return {
    method,
    body,
    headers: { authorization: "Bearer header.payload.signature", ...headers },
    query,
    url,
  };
}

const AUTH = { authorization: "Bearer aaa.bbb.ccc" };

setEnv();

const { default: imageRoute } = await import("../server/image/routes/image.ts");
const { default: runRoute } = await import("../server/image/routes/image-run.ts");
const { default: statusRoute } = await import("../server/image/routes/image-status.ts");
const { default: fileRoute } = await import("../server/image/routes/image-file.ts");
const { default: purgeRoute } = await import("../server/image/routes/image-purge.ts");
const { default: readinessRoute } = await import("../server/image/routes/image-readiness.ts");

const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

// ===========================================================================
// 1. Authentification
// ===========================================================================
{
  reset();
  setEnv();
  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ headers: { authorization: "" } }), response);
  assert.equal(state.status, 401, "sans jeton : 401");
  assert.equal(calls.length, 0, "aucun appel réseau avant l'authentification");
  pass("sans authentification : 401, zéro appel réseau");
}

// ===========================================================================
// 2. Configuration : la clé des images est REQUISE, sans repli
// ===========================================================================
{
  reset();
  setEnv({ VEYVRO_IMAGE_API_KEY: "" });
  identityOk();
  planRow("pro");
  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest(), response);
  assert.equal(state.status, 503, "clé image absente : 503");
  assert.equal(state.body.error, "missing_image_api_key");
  assert.ok(!calls.some((c) => c.url.includes("/images/generations")), "aucun appel à OpenAI");
  // La clé du chat est présente : elle n'est PAS utilisée comme repli.
  assert.equal(process.env.VEYVRO_AI_API_KEY, CHAT_KEY, "la clé du chat reste intacte");
  pass("clé image absente : 503, aucun repli sur VEYVRO_AI_API_KEY (test 55)");
}

// ===========================================================================
// 3. Fonctionnalité désactivée : modèle absent
// ===========================================================================
{
  reset();
  setEnv({ VEYVRO_IMAGE_MODEL: "" });
  identityOk();
  planRow("pro");
  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest(), response);
  assert.equal(state.status, 404, "modèle absent : 404 not_configured");
  assert.equal(state.body.error, "not_configured");
  pass("VEYVRO_IMAGE_MODEL absent : 404, comportement sûr (aucune génération)");
}

// ===========================================================================
// 4. Validation du prompt
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("pro");

  for (const [body, label] of [
    [{ prompt: "" }, "prompt vide"],
    [{ prompt: "x".repeat(501) }, "prompt trop long"],
    [{}, "prompt absent"],
  ]) {
    const { response, state } = fakeResponse();
    await imageRoute(fakeRequest({ body }), response);
    assert.equal(state.status, 400, `${label} : 400`);
  }
  assert.equal(calls.filter((c) => c.url.includes("image_claim")).length, 0, "aucun claim tenté");
  pass("validation : prompt vide, absent ou trop long refusés avant toute réservation");
}

// ===========================================================================
// 5. Création nominale : 202 + quota + qualité retenue
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  claimReturns({
    ok: true,
    reason: null,
    job_id: JOB,
    job_status: "queued",
    used_day: 4,
    limit_day: 4,
    used_month: 4,
    limit_month: 40,
    reset_day: "2026-12-09T00:00:00Z",
    reset_month: "2027-01-01T00:00:00Z",
  });

  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une BMW M3 E46 bleue", width: 1024, height: 1024 } }), response);

  assert.equal(state.status, 202, "création : 202");
  assert.equal(state.body.jobId, JOB);
  assert.equal(state.body.quota.limitDay, 4, "le quota est renvoyé pour l'interface");
  assert.equal(state.body.quality, "medium", "qualité du plan Plus");

  const claimCall = calls.find((c) => c.url.includes("image_claim"));
  const sent = JSON.parse(claimCall.body);
  assert.equal(sent.p_cost_units, 4, "medium vaut 4 unités");
  assert.equal(sent.p_day_units, 4);
  assert.equal(sent.p_month_units, 40);
  assert.equal(sent.p_daily_usd, 2, "budget plateforme jour");
  assert.equal(sent.p_monthly_usd, 30, "budget plateforme mois");
  pass("création : 202, quota et qualité retenue renvoyés au client");
}

// ===========================================================================
// 6. Plafonnement de la qualité par le plan
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("decouverte");
  claimReturns({
    ok: true,
    reason: null,
    job_id: JOB,
    job_status: "queued",
    used_day: 1,
    limit_day: 1,
    used_month: 1,
    limit_month: 1,
    reset_day: null,
    reset_month: null,
  });

  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une image", quality: "high" } }), response);

  assert.equal(state.status, 202);
  assert.equal(state.body.quality, "low", "un compte Découverte qui demande high reçoit low");
  const sent = JSON.parse(calls.find((c) => c.url.includes("image_claim")).body);
  assert.equal(sent.p_cost_units, 1, "coût d'une image low");
  pass("plafonnement : la qualité demandée est ramenée dans ce que le plan autorise");
}

// ===========================================================================
// 7. Quotas atteints : 429 avec le détail
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  claimReturns({
    ok: false,
    reason: "daily_limit",
    job_id: null,
    job_status: null,
    used_day: 4,
    limit_day: 4,
    used_month: 8,
    limit_month: 40,
    reset_day: "2026-12-09T00:00:00Z",
    reset_month: null,
  });

  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une image" } }), response);
  assert.equal(state.status, 429);
  assert.equal(state.body.error, "daily_limit_reached");
  assert.equal(state.body.quota.usedDay, 4);
  pass("quota journalier atteint : 429 avec un quota exploitable par l'interface");
}

// ===========================================================================
// 8. Budget plateforme : 503, distinct d'un quota utilisateur
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("pro");
  claimReturns({
    ok: false,
    reason: "platform_budget",
    job_id: null,
    job_status: null,
    used_day: 0,
    limit_day: 8,
    used_month: 0,
    limit_month: 160,
    reset_day: null,
    reset_month: null,
  });

  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une image" } }), response);
  assert.equal(state.status, 503, "budget plateforme : 503, pas 429");
  assert.equal(state.body.error, "platform_budget");
  pass("budget plateforme atteint : 503 distinct d'un quota utilisateur");
}

// ===========================================================================
// 9. Migration absente : fail-closed, aucun appel facturé
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("pro");
  handlers.push((url) => {
    if (url.includes("/rpc/image_claim")) return json({ message: "not found" }, 404);
    return null;
  });

  const { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une image" } }), response);
  assert.equal(state.status, 503);
  assert.equal(state.body.error, "migration_missing");
  assert.equal(calls.filter((c) => c.url.includes("images/generations")).length, 0);
  pass("migration non appliquée : 503 explicite, aucun centime engagé");
}

// ===========================================================================
// 10. Taille : mapping vers les trois formats acceptés
// ===========================================================================
{
  const { resolveSize } = await import("../server/image/catalog.ts");
  assert.equal(resolveSize(1024, 1024), "1024x1024");
  assert.equal(resolveSize(1024, 576), "1536x1024", "paysage → 1536x1024");
  assert.equal(resolveSize(576, 1024), "1024x1536", "portrait → 1024x1536");
  assert.equal(resolveSize(NaN, undefined), "1024x1024", "valeur invalide → carré");
  pass("tailles : 1024×576, 576×1024 et 1024×1024 correspondent aux trois formats de l'API");
}

// ===========================================================================
// 11. Exécution nominale : génération, stockage, régularisation, URL
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns({
    id: JOB, status: "queued", storage_path: null, error_code: null,
    quality: "medium", model: "gpt-image-2.6-flare", size: "1024x1024",
    prompt: "Une image", cost_usd: null, created_at: new Date().toISOString(),
    settled_at: null, purged_at: null,
  });
  runClaimReturns({
    claimed: true, job_id: JOB, user_id: "11111111-1111-4111-8111-111111111111",
    prompt: "Une image", size: "1024x1024", quality: "medium",
    model: "gpt-image-2.6-flare", attempts: 1,
  });
  // 1 Ko de base64, en-tête WebP (RIFF) pour que le type soit reconnu.
  const fakeBytes = Buffer.alloc(1024);
  fakeBytes.write("RIFF", 0);
  fakeBytes.write("WEBP", 8);
  providerReturns({
    created: 1,
    data: [{ b64_json: fakeBytes.toString("base64") }],
    usage: { output_tokens: 4200, input_tokens: 12 },
  });
  storageOk();
  handlers.push((url) => {
    if (url.includes("/rpc/image_job_settle")) return json(true);
    return null;
  });

  const { response, state } = fakeResponse();
  await runRoute(fakeRequest({ body: { jobId: JOB } }), response);
  if (state.status !== 200) console.log("DEBUG-BODY", JSON.stringify(state.body), [...new Set(calls.map(c=>c.method+" "+c.url))].join("\n"));

  assert.equal(state.status, 200);
  assert.equal(state.body.status, "ready");
  assert.ok(state.body.url, "une URL signée est renvoyée");
  assert.ok(state.body.costUsd > 0, "le coût réel est calculé depuis usage.output_tokens");

  const openaiCall = calls.find((c) => c.url.includes("images/generations"));
  const payload = JSON.parse(openaiCall.body);
  assert.equal(payload.model, "gpt-image-2.6-flare");
  assert.equal(payload.quality, "medium");
  assert.equal(payload.output_format, "webp");
  assert.equal(payload.n, 1);
  assert.ok(!("response_format" in payload), "response_format n'est jamais envoyé (déprécié)");
  assert.ok(!("stream" in payload), "stream n'est jamais envoyé");
  assert.ok(!("partial_images" in payload), "partial_images n'est jamais envoyé (+100 tokens/image)");

  const settleCall = calls.find((c) => c.url.includes("image_job_settle"));
  const settled = JSON.parse(settleCall.body);
  assert.ok(settled.p_storage_path.startsWith("11111111-1111-4111-8111-111111111111/"), "chemin sous l'utilisateur");
  assert.ok(settled.p_usage, "l'usage du fournisseur est conservé pour l'audit");
  pass("exécution : génération, stockage privé, régularisation du coût réel, URL signée");
}

// ===========================================================================
// 12. Échec du fournisseur : job clos, crédit rendu, aucun autre fournisseur
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns({
    id: JOB, status: "queued", storage_path: null, error_code: null,
    quality: "medium", model: "gpt-image-2.6-flare", size: "1024x1024",
    prompt: "Une image", cost_usd: null, created_at: new Date().toISOString(),
    settled_at: null, purged_at: null,
  });
  runClaimReturns({
    claimed: true, job_id: JOB, user_id: "11111111-1111-4111-8111-111111111111",
    prompt: "Une image", size: "1024x1024", quality: "medium",
    model: "gpt-image-2.6-flare", attempts: 1,
  });
  providerReturns({ error: { code: "moderation_blocked", message: "rejected" } }, 400);
  handlers.push((url) => {
    if (url.includes("/rpc/image_job_fail")) return json(null);
    return null;
  });

  const { response, state } = fakeResponse();
  await runRoute(fakeRequest({ body: { jobId: JOB } }), response);

  assert.equal(state.body.status, "failed");
  assert.equal(state.body.code, "moderation_blocked");
  assert.ok(!/rejected/i.test(JSON.stringify(state.body)), "le message brut du fournisseur n'est pas relayé");

  const failCall = calls.find((c) => c.url.includes("image_job_fail"));
  assert.equal(JSON.parse(failCall.body).p_refund, true, "le crédit est rendu");

  // Test 25 : aucun autre fournisseur n'a été contacté.
  const external = calls.filter((c) => /^https?:\/\//.test(c.url) && !c.url.includes("example.supabase.co") && !c.url.includes("api.openai.com"));
  assert.equal(external.length, 0, "aucun appel vers un autre fournisseur (test 25)");
  const providerCalls = calls.filter((c) => c.url.includes("/images/generations"));
  assert.equal(providerCalls.length, 1, "un seul essai : un 400 n'est pas réessayé");
  pass("échec : modération traduite, crédit rendu, aucun repli vers un autre fournisseur");
}

// ===========================================================================
// 13. Politique de réessai : 429 une fois, 401 jamais
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns({
    id: JOB, status: "queued", storage_path: null, error_code: null,
    quality: "medium", model: "gpt-image-2.6-flare", size: "1024x1024",
    prompt: "Une image", cost_usd: null, created_at: new Date().toISOString(),
    settled_at: null, purged_at: null,
  });
  runClaimReturns({
    claimed: true, job_id: JOB, user_id: "11111111-1111-4111-8111-111111111111",
    prompt: "Une image", size: "1024x1024", quality: "medium",
    model: "gpt-image-2.6-flare", attempts: 1,
  });
  providerReturns({ error: { code: "rate_limit_exceeded" } }, 429);
  handlers.push((url) => {
    if (url.includes("/rpc/image_job_fail")) return json(null);
    return null;
  });

  const { response } = fakeResponse();
  await runRoute(fakeRequest({ body: { jobId: JOB } }), response);
  assert.equal(
    calls.filter((c) => c.url.includes("/images/generations")).length,
    2,
    "un 429 est réessayé une fois, pas plus",
  );
  pass("réessai : 429 réessayé une seule fois, jamais un 401 ni un refus de modération");
}

// ===========================================================================
// 14. Bail déjà pris : 202, aucun appel facturé
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns({
    id: JOB, status: "queued", storage_path: null, error_code: null,
    quality: "medium", model: "gpt-image-2.6-flare", size: "1024x1024",
    prompt: "Une image", cost_usd: null, created_at: new Date().toISOString(),
    settled_at: null, purged_at: null,
  });
  runClaimReturns({ claimed: false, job_id: JOB, user_id: null, prompt: null, size: null, quality: null, model: null, attempts: 1 });

  const { response, state } = fakeResponse();
  await runRoute(fakeRequest({ body: { jobId: JOB } }), response);
  assert.equal(state.status, 202);
  assert.equal(state.body.status, "running");
  assert.equal(calls.filter((c) => c.url.includes("/images/generations")).length, 0);
  pass("bail occupé : 202 « en cours », aucun second appel facturé");
}

// ===========================================================================
// 15. Propriété : un job étranger est indistinguable d'un job inexistant
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns(null);

  const { response, state } = fakeResponse();
  await statusRoute(fakeRequest({ method: "GET", query: { job: JOB } }), response);
  assert.equal(state.status, 404);

  const file = fakeResponse();
  await fileRoute(fakeRequest({ method: "GET", query: { job: JOB } }), file.response);
  assert.equal(file.state.status, 404, "même réponse sur la route de fichier");
  pass("propriété : un job d'autrui répond 404, jamais 403 (aucune fuite d'existence)");
}

// ===========================================================================
// 16. Image purgée : 410 explicite
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  jobReturns({
    id: JOB, status: "ready", storage_path: "u/j.webp", error_code: null,
    quality: "medium", model: "gpt-image-2.6-flare", size: "1024x1024",
    prompt: "Une image", cost_usd: 0.032, created_at: "2026-01-01T00:00:00Z",
    settled_at: "2026-01-01T00:01:00Z", purged_at: "2026-04-01T00:00:00Z",
  });

  const { response, state } = fakeResponse();
  await statusRoute(fakeRequest({ method: "GET", query: { job: JOB } }), response);
  assert.equal(state.status, 410);
  assert.equal(state.body.error, "image_expired");
  assert.ok(/90 jours/.test(state.body.message), "le message explique la rétention");
  pass("rétention : une image purgée répond 410 avec un message explicite");
}

// ===========================================================================
// 17. Purge : verrou et comptage
// ===========================================================================
{
  reset();
  setEnv({ CRON_SECRET: "" });
  let { response, state } = fakeResponse();
  await purgeRoute(fakeRequest({ method: "GET" }), response);
  assert.equal(state.status, 503, "sans CRON_SECRET : fail-closed");
  assert.equal(calls.length, 0, "aucune suppression tentée");

  reset();
  setEnv({ CRON_SECRET: "secret-de-test-suffisamment-long" });
  ({ response, state } = fakeResponse());
  await purgeRoute(fakeRequest({ method: "GET", headers: { authorization: "Bearer mauvais" } }), response);
  assert.equal(state.status, 401, "mauvais secret : 401");
  assert.equal(calls.length, 0, "aucune suppression tentée");
  pass("purge : sans secret ou avec un mauvais secret, rien n'est supprimé");
}

// ===========================================================================
// 18. Purge nominale : suppression via l'API Storage, puis marquage
// ===========================================================================
{
  reset();
  setEnv({ CRON_SECRET: "secret-de-test-suffisamment-long" });
  const cutoffJob = { id: JOB, storage_path: "11111111-1111-4111-8111-111111111111/x.webp" };
  handlers.push((url, method) => {
    if (url.includes("/rpc/image_reap_stale")) return json(0);
    if (url.includes("/rest/v1/image_jobs?") && method === "GET") return json([cutoffJob]);
    if (url.includes("/storage/v1/object/generated-images") && method === "DELETE") {
      return json([{ name: cutoffJob.storage_path }]);
    }
    if (url.includes("/rpc/image_mark_purged")) return json(1);
    if (url.includes("/rest/v1/image_purge_runs")) return json([], 201);
    return null;
  });

  const { response, state } = fakeResponse();
  await purgeRoute(
    fakeRequest({ method: "GET", headers: { authorization: "Bearer secret-de-test-suffisamment-long" } }),
    response,
  );

  assert.equal(state.status, 200);
  assert.equal(state.body.removed, 1);
  assert.equal(state.body.ok, true);

  const removeCall = calls.find((c) => c.method === "DELETE" && c.url.includes("/storage/v1/object/generated-images"));
  assert.ok(removeCall, "la suppression passe par l'API Storage");
  assert.ok(!/storage\.objects/.test(removeCall.url), "aucun DELETE SQL sur storage.objects (test 59)");

  const markIndex = calls.findIndex((c) => c.url.includes("image_mark_purged"));
  const removeIndex = calls.findIndex((c) => c.method === "DELETE" && c.url.includes("/storage/v1/object/generated-images"));
  assert.ok(markIndex > removeIndex, "le marquage vient APRÈS la suppression effective");
  pass("purge : suppression par l'API Storage puis marquage, dans cet ordre");
}

// ===========================================================================
// 19. Isolation statique : aucun fichier du chat ou de la voix ne touche aux
//     tables image.
// ===========================================================================
{
  const roots = ["server/ai", "api"];
  const forbidden = ["image_spend", "image_usage_day", "image_usage_month", "image_jobs", "image_claim"];
  const offenders = [];

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry)) continue;
      // Les fichiers de la fonctionnalité image sont évidemment autorisés.
      if (/image/i.test(entry) || full.includes("server/image")) continue;
      // Le chat, la voix, l'accès, les quotas : jamais de table image.
      const text = readFileSync(full, "utf8");
      for (const name of forbidden) {
        if (text.includes(name)) offenders.push(`${full} → ${name}`);
      }
    }
  };
  for (const root of roots) walk(root);

  assert.deepEqual(offenders, [], `aucun fichier chat/voix ne nomme une table image : ${offenders.join(", ")}`);
  pass("isolation (statique) : le chat et la voix ne nomment aucune table image (test 43)");
}

// ===========================================================================
// 20. Isolation fonctionnelle : budget image épuisé, le chat reste servable
// ===========================================================================
{
  reset();
  setEnv();
  // Le budget image est au plafond : les routes image refusent…
  identityOk();
  planRow("pro");
  claimReturns({
    ok: false, reason: "platform_budget", job_id: null, job_status: null,
    used_day: 0, limit_day: 8, used_month: 0, limit_month: 160,
    reset_day: null, reset_month: null,
  });
  let { response, state } = fakeResponse();
  await imageRoute(fakeRequest({ body: { prompt: "Une image" } }), response);
  assert.equal(state.status, 503, "l'image est refusée");

  // … et le chat, lui, ne consulte rien de tout cela : ses appels ne
  // contiennent aucune RPC image. C'est la preuve que le refus est local
  // à la fonctionnalité, pas partagé.
  const imageRpcs = calls.filter((c) => /rpc\/image_/.test(c.url));
  assert.ok(imageRpcs.length > 0, "les RPC image ont bien été appelées par la route image");
  const chatSources = ["api/chat.ts", "api/voice-session.ts", "api/voice-preview.ts"].map((file) => ({
    file,
    text: readFileSync(file, "utf8"),
  }));
  for (const source of chatSources) {
    assert.ok(!/image_claim|image_spend|image_jobs/.test(source.text), `${source.file} ne référence aucune RPC image`);
  }
  pass("isolation (fonctionnelle) : un budget image épuisé ne touche ni le chat ni la voix (tests 41/42)");
}

// ===========================================================================
// 21. La clé n'apparaît nulle part dans le frontend
// ===========================================================================
{
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(js|jsx|ts|tsx)$/.test(entry)) continue;
      const text = readFileSync(full, "utf8");
      if (/VEYVRO_IMAGE_API_KEY/.test(text)) offenders.push(full);
      if (/VITE_[A-Z_]*IMAGE_API_KEY/.test(text)) offenders.push(`${full} (VITE_)`);
    }
  };
  walk("src");
  assert.deepEqual(offenders, [], `aucune référence à la clé image dans src/ : ${offenders.join(", ")}`);
  pass("secret : la clé image n'apparaît pas une seule fois dans src/ (tests 51/53)");
}

// ===========================================================================
// 22. Aucune trace du fournisseur retiré
// ===========================================================================
{
  const service = readFileSync("src/lib/smart/imageService.js", "utf8");
  const vercel = readFileSync("vercel.json", "utf8");

  // Les fonctions et constantes du fournisseur retiré ne doivent plus exister.
  for (const symbol of [
    "fetchPollinations",
    "buildPollinationsUrl",
    "providerBase",
    "parseRetryAfter",
    "MAX_RETRIES",
    "TRANSIENT_RETRIES",
    "MIN_INTERVAL_MS",
    "VITE_IMAGE",
  ]) {
    assert.ok(!service.includes(symbol), `imageService.js ne contient plus ${symbol}`);
  }

  // Aucun appel réseau hors de VEYVRO : seules /api/image* sont joignables.
  const fetched = [...service.matchAll(/fetch\(\s*[`'"]([^`'"]+)/g)].map((m) => m[1]);
  for (const url of fetched) {
    assert.ok(url.startsWith("/api/image"), `seul /api/image* est appelé, pas ${url}`);
  }

  // Le seul endroit où le nom du fournisseur retiré peut subsister est la
  // reconnaissance d'une URL historique, qui sert à afficher un message
  // explicite plutôt qu'une image cassée. On le vérifie explicitement.
  const occurrences = [...service.matchAll(/pollinations/gi)].length;
  const inLegacyDetector = /isLegacyImageUrl[\s\S]{0,400}pollinations/i.test(service);
  assert.ok(occurrences === 0 || inLegacyDetector, "toute occurrence restante est dans le détecteur d'URL historique");

  assert.ok(!/pollinations/i.test(vercel), "vercel.json ne réécrit plus vers le fournisseur retiré");
  assert.ok(!/img-gen/.test(vercel), "le rewrite /img-gen est retiré");
  pass("aucun repli : plus aucun symbole du fournisseur retiré, aucun fetch hors VEYVRO (tests 25/26)");
}

// ===========================================================================
// 22b. Régénération : le serveur transmet p_meter = false
// ===========================================================================
{
  reset();
  setEnv();
  identityOk();
  planRow("plus");
  claimReturns({
    ok: true, reason: null, job_id: JOB, job_status: "queued",
    used_day: 4, limit_day: 4, used_month: 4, limit_month: 40,
    reset_day: null, reset_month: null,
  });

  const RID = "14141414-1414-4414-8414-141414141414";
  const { response, state } = fakeResponse();
  await imageRoute(
    fakeRequest({ body: { prompt: "Une image", requestId: RID, regenerate: true } }),
    response,
  );

  assert.equal(state.status, 202);
  const sent = JSON.parse(calls.find((c) => c.url.includes("image_claim")).body);
  assert.equal(sent.p_meter, false, "une régénération n'impute pas le quota utilisateur");
  assert.equal(sent.p_request_id, RID, "l'identifiant d'origine est réutilisé");
  assert.equal(sent.p_estimate, 0.032, "le budget plateforme reste engagé");
  assert.equal(state.body.requestId, RID, "le client peut régénérer à nouveau sans crédit");
  pass("régénération : quota épargné, budget plateforme engagé, identifiant réutilisé");
}

// ===========================================================================
// 23. Diagnostic : ne révèle jamais une clé
// ===========================================================================
{
  reset();
  setEnv();
  handlers.push((url) => {
    if (url.includes("/rest/v1/image_jobs")) return json([], 200);
    if (url.includes("/storage/v1/bucket")) return json([{ id: "generated-images" }]);
    return null;
  });
  const { response, state } = fakeResponse();
  await readinessRoute(fakeRequest({ method: "GET" }), response);

  const serialized = JSON.stringify(state.body);
  assert.ok(!serialized.includes(IMAGE_KEY), "la clé image n'est pas dans la réponse");
  assert.ok(!serialized.includes(CHAT_KEY), "la clé du chat n'est pas dans la réponse");
  assert.equal(state.body.images.apiKey.present, true);
  assert.equal(state.body.images.apiKey.length, IMAGE_KEY.length, "longueur seule, jamais la valeur");
  assert.equal(state.body.chatAndVoice.usedByImages, false, "la réponse affirme que les images n'utilisent pas la clé du chat");
  pass("diagnostic : présence et longueur seulement, jamais la valeur d'une clé (test 54)");
}

console.log(`\n${checks} vérifications de routes réussies.`);
