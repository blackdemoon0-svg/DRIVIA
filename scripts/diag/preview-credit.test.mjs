/**
 * Aperçus vocaux : le parcours réel, du sélecteur jusqu'au fournisseur.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE SYMPTÔME QUI A MOTIVÉ CE FICHIER
 * ─────────────────────────────────────────────────────────────────────────────
 * Cliquer sur une voix ouvrait l'aperçu, puis :
 *
 *    « Impossible de vérifier votre solde d'aperçus pour le moment. »
 *
 * Vérifié sur le projet Supabase réel (`veyvro-preview`, en lecture seule) :
 *
 *   information_schema.tables  → voice_sessions, voice_usage_daily
 *   pg_proc (preview_claim)    → 0 ligne
 *   list_migrations            → avatars_storage, voice_usage
 *
 * `preview_usage` et `preview_claim` n'existent pas sur ce projet : la
 * migration `20261205140000_preview_usage.sql` n'a jamais été appliquée.
 * `claimPreview` répond donc `preview_claim answered 404`, la route refuse en
 * 503 `limiter_unavailable` — FAIL-CLOSED, ce qui est le comportement voulu.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI EST SIMULÉ, CE QUI EST RÉEL
 * ─────────────────────────────────────────────────────────────────────────────
 * SIMULÉ : le réseau (PostgREST et `POST /v1/live/sessions`). Aucun appel réel
 *          au fournisseur, aucune écriture en base.
 * RÉEL    : `api/voice-preview.ts`, `server/previewStore.ts`,
 *          `server/previewLimit.ts` — les modules du dépôt, non réécrits.
 */

import assert from "node:assert/strict";

import {
  consumePreviewCredit,
  previewCreditsLeft,
  refundPreviewCredit,
  PREVIEW_LIMIT_DEFAULT,
} from "../../server/previewLimit.ts";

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

const COMPTE = "11111111-1111-4111-8111-111111111111";
const AUTRE = "22222222-2222-4222-8222-222222222222";

// ── 1. Le bucket mémoire, y compris le remboursement ───────────────────────
console.log("─── 1. Le crédit n'est débité que si un aperçu est tenté ───");
{
  const neuf = "33333333-3333-4333-8333-333333333333";
  check("solde initial plein", previewCreditsLeft(neuf) === PREVIEW_LIMIT_DEFAULT, `${previewCreditsLeft(neuf)}`);

  const a = consumePreviewCredit(neuf);
  check("une consommation réussit", a.ok === true);
  check("le solde baisse d'exactement 1", previewCreditsLeft(neuf) === PREVIEW_LIMIT_DEFAULT - 1, `${previewCreditsLeft(neuf)}`);

  // ── LE CŒUR DU DÉFAUT ────────────────────────────────────────────────────
  // Sans remboursement, un refus qui n'ouvre aucune session coûtait un crédit.
  const rendu = refundPreviewCredit(neuf);
  check("le crédit est rendu", rendu.refunded === true);
  check(
    "le solde revient à sa valeur d'avant",
    previewCreditsLeft(neuf) === PREVIEW_LIMIT_DEFAULT,
    `${previewCreditsLeft(neuf)} / ${PREVIEW_LIMIT_DEFAULT}`,
  );

  // Un second remboursement ne doit pas créditer au-delà du solde.
  refundPreviewCredit(neuf);
  refundPreviewCredit(neuf);
  check(
    "deux remboursements ne dépassent jamais le solde",
    previewCreditsLeft(neuf) === PREVIEW_LIMIT_DEFAULT,
    `${previewCreditsLeft(neuf)}`,
  );
  refundPreviewCredit(neuf);
  check("un remboursement ne peut pas rendre le solde négatif", previewCreditsLeft(neuf) >= 0);

  // Le remboursement est propre à un compte.
  const avantAutre = previewCreditsLeft(AUTRE);
  refundPreviewCredit(AUTRE);
  check(
    "le remboursement d'un compte ne touche pas un autre",
    previewCreditsLeft(AUTRE) === avantAutre,
    `${avantAutre} → ${previewCreditsLeft(AUTRE)}`,
  );

  // Un compte jamais vu : rien à rendre, et aucune erreur.
  check("rembourser un compte inconnu ne casse rien", refundPreviewCredit("44444444-4444-4444-8444-444444444444").refunded === false);
}

console.log("\n─── 2. Le plafond tient toujours : un remboursement ne le contourne pas ───");
{
  const compte = "55555555-5555-4555-8555-555555555555";
  const limite = 3;
  for (let i = 0; i < limite; i += 1) consumePreviewCredit(compte, { limit: limite });
  const refuse = consumePreviewCredit(compte, { limit: limite });
  check("plafond atteint → refus", refuse.ok === false, `limite ${limite}`);
  check("le refus porte un Retry-After", refuse.ok === false && refuse.retryAfterSeconds > 0);

  // Un remboursement rend un crédit, mais le plafond reste le même.
  refundPreviewCredit(compte);
  const apres = consumePreviewCredit(compte, { limit: limite });
  check("après remboursement, un crédit est de nouveau disponible", apres.ok === true);
  const encore = consumePreviewCredit(compte, { limit: limite });
  check("le plafond n'a PAS été relevé", encore.ok === false);
}

// ── 3. La route réelle : store absent → 503, et le crédit est rendu ────────
console.log("\n─── 3. Store absent : refus explicite, étape nommée, crédit rendu ───");

process.env.SUPABASE_URL = "https://stub.supabase.test";
process.env.SUPABASE_ANON_KEY = "sb_publishable_stub";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_stub";
process.env.VEYVRO_AI_API_KEY = "sk-test-provider-key";
process.env.VEYVRO_AI_BASE_URL = "https://api.openai.test/v1";

const SDP_VALIDE = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=ice-ufrag:8hhY",
  "a=ice-pwd:asd88fgpdd777uzjYhagZg",
  "a=fingerprint:sha-256 11:22:33:44:55:66:77:88",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=recvonly",
  "a=candidate:1 1 udp 2130706431 192.168.1.10 54321 typ host",
].join("\r\n") + "\r\n";

/**
 * Un jeton de forme valide : `authorizeRequest` rejette tout ce qui n'a pas
 * trois segments AVANT d'appeler le réseau. Le format doit donc être réaliste —
 * l'identité, elle, est celle que le stub renvoie. Ce n'est pas un secret.
 */
const JETON = "en-tete-test.charge-test.signature-test";

const appelsFournisseur = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  // Le compte est authentifié et possède une formule avec voix.
  if (u.includes("/auth/v1/user")) {
    return new Response(JSON.stringify({ id: COMPTE, email: "test@example.test" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  // La table `preview_usage` n'existe pas : PostgREST répond 404, exactement
  // comme sur le projet réel `veyvro-preview` aujourd'hui.
  if (u.includes("/rest/v1/rpc/preview_claim")) {
    return new Response(JSON.stringify({ message: "Could not find the function" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (u.includes("/rest/v1/subscriptions")) {
    return new Response(JSON.stringify([{ plan: "pro", status: "active", current_period_end: null }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (u.includes("/live/sessions")) {
    appelsFournisseur.push(u);
    return new Response("{}", { status: 201, headers: { "Content-Type": "application/json" } });
  }
  return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
};

const { default: previewHandler } = await import("../../api/voice-preview.ts");

const callPreview = async (compte = COMPTE) => {
  let out = null;
  const res = {
    status: (code) => {
      out = { ...(out ?? {}), status: code };
      return res;
    },
    json: (payload) => {
      out = { ...(out ?? {}), ...payload };
    },
    setHeader: (name, value) => {
      out = { ...(out ?? {}), [`h:${name}`]: value };
    },
  };
  // Le jeton est intercepté plus haut : l'identité renvoyée est `COMPTE`.
  await previewHandler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${JETON}` },
      body: { voice: "brise", sdp: SDP_VALIDE, trace: "v-previewtest1" },
    },
    res,
  );
  return out ?? {};
};

{
  const avant = previewCreditsLeft(COMPTE);
  const out = await callPreview();

  check("la route refuse en 503", out.status === 503, `statut ${out.status}`);
  check("le code est `limiter_unavailable`", out.code === "limiter_unavailable", String(out.code));
  check(
    "l'étape fautive est nommée (le compteur, pas l'audio)",
    out.stage === "preview_store",
    String(out.stage ?? "absente"),
  );
  check(
    "l'étape survit dans un en-tête",
    out["h:X-Voice-Stage"] === "preview_store",
    String(out["h:X-Voice-Stage"] ?? "absent"),
  );
  check(
    "le détail dit que la fonction manque (404), sans corps fournisseur",
    String(out.detail ?? "").includes("404"),
    String(out.detail ?? ""),
  );
  check("aucun appel au fournisseur", appelsFournisseur.length === 0, `${appelsFournisseur.length}`);

  // ── LE CRÉDIT EST RENDU ──────────────────────────────────────────────────
  // C'est ce qui évitait d'épuiser les 40 aperçus en cliquant sur des voix
  // qui n'ont jamais rien joué.
  const apres = previewCreditsLeft(COMPTE);
  check(
    "le crédit est rendu : le solde ne baisse pas",
    apres === avant,
    `${avant} → ${apres}`,
  );
}

console.log("\n─── 4. Une rafale de clics n'épuise pas le budget ───");
{
  const compte = "66666666-6666-4666-8666-666666666666";
  const avant = previewCreditsLeft(compte);
  for (let i = 0; i < 10; i += 1) await callPreview(compte);
  const apres = previewCreditsLeft(compte);
  check(
    "dix clics sur des aperçus impossibles ne coûtent AUCUN crédit",
    apres === avant,
    `${avant} → ${apres}`,
  );
  check(
    "le solde reste plein, donc aucune fausse erreur « 40 aperçus utilisés »",
    apres === PREVIEW_LIMIT_DEFAULT,
    `${apres}`,
  );
}

// ── 4 bis. Store PRÉSENT : l'aperçu va jusqu'au fournisseur ────────────────
console.log("\n─── 4 bis. Une fois le SQL appliqué, le parcours continue ───");
{
  // Le scénario inverse du précédent : `preview_claim` répond 200 avec un
  // verdict « accordé », exactement ce que renverra la RPC une fois créée.
  // Il prouve que le blocage est bien le SEUL point manquant : rien d'autre
  // dans la chaîne ne s'oppose à l'ouverture de la session d'aperçu.
  const compteStore = "77777777-7777-4777-8777-777777777777";
  const appels = [];
  const fetchAvant = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/rest/v1/rpc/preview_claim")) {
      return new Response(
        JSON.stringify([
          { ok: true, used: 1, limit: 40, remaining: 39, reset_at: "2026-12-06T00:00:00+00:00" },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("/live/sessions")) {
      appels.push({ url: u, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ session: { id: "live_sess_preview" }, transport: { type: "webrtc", sdp: SDP_VALIDE } }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }
    return fetchAvant(url, init);
  };

  let out = null;
  const res = {
    status: (code) => {
      out = { ...(out ?? {}), status: code };
      return res;
    },
    json: (payload) => {
      out = { ...(out ?? {}), ...payload };
    },
    setHeader: () => {},
  };
  await previewHandler(
    {
      method: "POST",
      headers: { authorization: `Bearer ${JETON}` },
      body: { voice: "sillage", sdp: SDP_VALIDE, trace: "v-previewtest2" },
    },
    res,
  );

  check("le compteur accorde → plus de 503", out?.status !== 503, `statut ${out?.status}`);
  check("le fournisseur est appelé une fois", appels.length === 1, `${appels.length}`);
  check(
    "le SDP transmis est celui du navigateur, CRLF compris",
    appels[0]?.body?.transport?.sdp === SDP_VALIDE,
    `${appels[0]?.body?.transport?.sdp?.length} / ${SDP_VALIDE.length}`,
  );
  check("le transport est bien webrtc", appels[0]?.body?.transport?.type === "webrtc");
  check(
    "la voix demandée est celle du catalogue (sillage)",
    appels[0]?.body?.session?.audio?.output?.voice === "sillage",
    String(appels[0]?.body?.session?.audio?.output?.voice),
  );
  check(
    "la session d'aperçu n'a NI délégation NI quota vocal",
    appels[0]?.body?.session?.delegation === undefined &&
      appels[0]?.body?.session?.max_response_output_tokens === undefined,
  );
  check(
    "une réponse exploitable est renvoyée au client",
    out?.status === 200 && typeof out?.sdp === "string" && out.sdp.length > 0,
    `statut ${out?.status}`,
  );
  check(
    "la voix réellement utilisée est annoncée (`sampleVoice`)",
    out?.sampleVoice === "sillage" || out?.voice === "sillage",
    String(out?.sampleVoice ?? out?.voice),
  );
  // Un crédit consommé pour un aperçu RÉELLEMENT tenté n'est pas remboursé :
  // c'est la règle inverse du cas précédent, et elle doit être mesurée, pas
  // affirmée. (Une assertion `true` ne prouverait rien.)
  const soldeApres = previewCreditsLeft(COMPTE);
  check(
    "un aperçu réellement ouvert CONSOMME un crédit (pas de remboursement indu)",
    soldeApres === PREVIEW_LIMIT_DEFAULT - 1,
    `${PREVIEW_LIMIT_DEFAULT} → ${soldeApres}`,
  );

  globalThis.fetch = fetchAvant;
}

console.log("\n─── 5. La cause est bien la table absente, pas le code ───");
{
  const fs = await import("node:fs");
  const route = fs.readFileSync(new URL("../../api/voice-preview.ts", import.meta.url), "utf8");
  const store = fs.readFileSync(new URL("../../server/previewStore.ts", import.meta.url), "utf8");

  check(
    "la route consulte le compteur partagé avant le fournisseur",
    route.indexOf("claimPreview(") > 0 &&
      route.indexOf("claimPreview(") < route.indexOf("/live/sessions"),
    `claim@${route.indexOf("claimPreview(")} < provider@${route.indexOf("/live/sessions")}`,
  );
  check("l'échec du store est FAIL-CLOSED", route.includes('store.reason === "store_unavailable"'));
  check("le crédit est rendu sur cet échec", route.includes("refundPreviewCredit(access.userId)"));
  check("l'appel RPC nomme la fonction attendue", store.includes("/rpc/preview_claim"));
  check("les paramètres RPC sont ceux du SQL", store.includes("p_user_id") && store.includes("p_limit") && store.includes("p_now"));

  // La migration doit exister dans le dépôt : c'est elle qui manque en base.
  const migration = fs.readFileSync(
    new URL("../../supabase/migrations/20261205140000_preview_usage.sql", import.meta.url),
    "utf8",
  );
  check("la migration crée la table", migration.includes("create table if not exists public.preview_usage"));
  check("la migration crée la fonction", migration.includes("create or replace function public.preview_claim"));
  check("elle est purement additive", !/drop\s+(table|function)/i.test(migration));
  check("elle ne touche pas au quota vocal", !/voice_usage_daily|voice_sessions/i.test(migration.replace(/--.*$/gm, "")));
  check("elle ne touche pas aux abonnements", !/update\s+public\.subscriptions/i.test(migration));
}

console.log("\n─── Ce que ce test ne peut PAS prouver ───");
{
  console.log("  NOTE  Aucune écriture en base, aucun appel réel au fournisseur.");
  console.log("        Le parcours complet (son réellement entendu) reste à");
  console.log("        constater dans un navigateur, après application du SQL.");
}

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — aperçus : crédit, refus et cause`);
assert.ok(pass > 0);
process.exit(fail === 0 ? 0 : 1);
