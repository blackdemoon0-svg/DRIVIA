/**
 * Prérequis de la génération d'images — diagnostic en lecture seule.
 *
 *   node scripts/diag/image-readiness.mjs               # variables + bucket
 *   node scripts/diag/image-readiness.mjs --remote=https://xxx.vercel.app
 *
 * Ce que ce script tranche :
 *   P4 — un lien signé de 30 jours est-il accepté par ce projet Supabase ?
 *   P5 — la confirmation d'e-mail est-elle active ?
 *   P7 — la clé du chat est-elle présente sur le déploiement interrogé ?
 *   Et l'état du bucket `generated-images`, des RPC de purge, des budgets.
 *
 * Ce qu'il ne fait PAS :
 * - aucune écriture : pas de migration, pas d'insertion, pas de suppression,
 *   pas de création de bucket. Toutes les requêtes sont des GET ou des
 *   `select` vides ;
 * - aucun appel au fournisseur d'images : ce diagnostic ne peut pas dépenser
 *   un centime, ni ouvrir une session vocale ;
 * - il n'affiche jamais une valeur de clé, seulement présence et longueur ;
 * - il ne crée aucun objet dans le stockage : la vérification de signature
 *   porte sur un chemin qui n'existe probablement pas, ce qui suffit à
 *   prouver que l'API accepte la durée demandée.
 *
 * Codes de sortie : 0 = tout est vert · 1 = au moins un point bloquant
 * · 2 = configuration absente (rien n'a pu être vérifié).
 */
import { readFileSync, existsSync } from "node:fs";

const SECRET_NAMES = [
  "VEYVRO_IMAGE_API_KEY",
  "VEYVRO_AI_API_KEY",
  "VEYDRIVO_AI_API_KEY",
  "DRIVIA_AI_API_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "CRON_SECRET",
];

const SIGNED_URL_TARGET_S = 30 * 24 * 60 * 60; // 2 592 000 s
const BUCKET = process.env.VEYVRO_IMAGE_STORAGE_BUCKET?.trim() || "generated-images";
const REQUIRED_TABLES = ["image_jobs", "image_usage_day", "image_usage_month", "image_spend"];
const REQUIRED_FUNCTIONS = [
  "image_claim",
  "image_run_claim",
  "image_job_settle",
  "image_job_fail",
  "image_spend_release",
  "image_reap_user",
  "image_reap_stale",
  "image_mark_purged",
];

const args = process.argv.slice(2);
const remote = args.find((a) => a.startsWith("--remote="))?.slice("--remote=".length).replace(/\/+$/, "");
const jsonOut = args.includes("--json");

const checks = [];
function record(id, label, ok, detail, blocking = true) {
  checks.push({ id, label, ok, detail, blocking });
  if (!jsonOut) {
    const mark = ok === true ? "✓" : ok === false ? (blocking ? "✗" : "!") : "·";
    console.log(`  ${mark} ${label}${detail ? ` — ${detail}` : ""}`);
  }
}
function section(title) {
  if (!jsonOut) {
    console.log("");
    console.log(title);
  }
}

/** Masque toute valeur de secret avant écriture. Filet de sécurité. */
function redact(text) {
  let out = String(text ?? "");
  for (const name of SECRET_NAMES) {
    const value = process.env[name]?.trim();
    if (value && value.length >= 8) out = out.split(value).join("[redacted]");
  }
  return out
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{5,}/g, "[redacted-jwt]");
}
const say = (...p) => { if (!jsonOut) console.log(...p.map(redact)); };

/** `.env.local` n'est pas chargé par Node ; on l'accepte sans jamais l'écrire. */
function loadEnvLocal() {
  if (!existsSync(".env.local")) return false;
  let loaded = 0;
  for (const line of readFileSync(".env.local", "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    loaded += 1;
  }
  return loaded > 0;
}

function presence(names) {
  for (const name of names) {
    const raw = process.env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) return { name, present: false, length: 0 };
    return { name, present: true, length: trimmed.length, value: trimmed };
  }
  return { name: null, present: false, length: 0 };
}

loadEnvLocal();

if (!jsonOut) {
  console.log("── Prérequis génération d'images — diagnostic lecture seule ────────────");
  console.log("Aucune écriture, aucune migration, aucun déploiement, aucun appel facturé.");
}

// ══════════════════════════════════════════════════════════════════════════
// 1. Variables, et la promesse de non-régression
// ══════════════════════════════════════════════════════════════════════════
section("1. Variables");

const imageKey = presence(["VEYVRO_IMAGE_API_KEY"]);
const chatKey = presence(["VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY"]);

record("P8", "VEYVRO_IMAGE_API_KEY (images)", imageKey.present,
  imageKey.present ? `${imageKey.name}, ${imageKey.length} car.` : "absente — la génération répondra 503",
  true);

record("P7", "VEYVRO_AI_API_KEY (chat + voix)", chatKey.present,
  chatKey.present ? `${chatKey.name}, ${chatKey.length} car. — non lue par les images` : "absente — le chat et la voix seraient déjà en panne",
  true);

// La clé image ne doit jamais porter un préfixe VITE_ : c'est la garantie
// mécanique que Vite ne l'injecte pas dans le bundle.
const viLeak = Object.keys(process.env).filter((name) => /^VITE_.*IMAGE/i.test(name));
record("V-", "aucune variable VITE_*IMAGE*", viLeak.length === 0,
  viLeak.length === 0 ? "aucune" : `trouvée(s) : ${viLeak.join(", ")} — elles seraient exposées au navigateur`, true);

const sameKey = imageKey.present && chatKey.present && imageKey.value === chatKey.value;
record("V=", "clés image et chat distinctes", sameKey ? false : imageKey.present && chatKey.present,
  sameKey
    ? "IDENTIQUES — le budget image ne serait pas isolé ; utiliser la clé du projet `veyvro-images`"
    : imageKey.present && chatKey.present ? "oui" : "indéterminé (une clé manque)",
  true);

const model = process.env.VEYVRO_IMAGE_MODEL?.trim();
record("V-", "VEYVRO_IMAGE_MODEL", Boolean(model),
  model ? `« ${model} »` : "absent ⇒ /api/image répond 404 not_configured (comportement sûr)",
  false);

for (const name of ["VEYVRO_IMAGE_QUALITY", "VEYVRO_IMAGE_DAILY_USD", "VEYVRO_IMAGE_MONTHLY_USD"]) {
  const raw = process.env[name]?.trim();
  record("V-", name, Boolean(raw), raw ?? "non défini (valeur par défaut du code)", false);
}

// ══════════════════════════════════════════════════════════════════════════
// 2. Déploiement interrogé (P7, en conditions réelles)
// ══════════════════════════════════════════════════════════════════════════
if (remote) {
  section(`2. Déploiement interrogé : ${remote}`);
  try {
    const response = await fetch(`${remote}/api/voice-readiness`, {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => null);
    const deployment = body?.deployment ?? {};
    record("P7", "/api/voice-readiness joignable", response.status === 200,
      `HTTP ${response.status}`, true);
    if (body) {
      record("V-", "environnement Vercel", true,
        `${deployment.environment ?? "?"} · commit ${deployment.commit ?? "?"} · ${deployment.region ?? "?"}`, false);
      record("P7", "clé IA présente sur CE déploiement", Boolean(body?.voice?.apiKey?.present),
        `variable ${body?.voice?.apiKey?.name ?? "aucune"} · ${body?.voice?.apiKey?.length ?? 0} car.`, true);
      record("P7", "voix prête", Boolean(body?.voice?.ready),
        (body?.voice?.missing ?? []).length ? `manque : ${body.voice.missing.join(", ")}` : "ready", true);
      // L'état de la table preview_usage est un indicateur indirect utile :
      // il prouve que la connexion Supabase de CE déploiement fonctionne.
      const limiter = body?.previewLimiter ?? body?.preview ?? null;
      if (limiter) {
        record("V-", "connexion Supabase du déploiement", limiter.table === "present",
          `table ${limiter.table ?? "?"}, projet ${limiter.projectRef ?? "?"}`, false);
      }
    }
  } catch (error) {
    record("P7", "/api/voice-readiness joignable", false, error.message, true);
    say("  → Vérifiez l'URL, ou que Deployment Protection n'exige pas une authentification.");
  }
} else {
  section("2. Déploiement interrogé");
  record("P7", "vérification distante", null,
    "non exécutée — relancer avec --remote=https://<preview>.vercel.app", false);
  say("  En Preview, la clé du chat ne peut être constatée que depuis la fonction.");
}

// ══════════════════════════════════════════════════════════════════════════
// 3. Supabase — tables, RPC, bucket, et P4 (durée de signature)
// ══════════════════════════════════════════════════════════════════════════
section("3. Supabase");

const supaUrl = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const projectRef = supaUrl ? /([a-z0-9]{20})\.supabase\.co$/.exec(supaUrl)?.[1] ?? null : null;
const migrationApplied = !existsSync("supabase/migrations/20261208120000_image_generation.sql");

record("P4/2", "SUPABASE_URL", Boolean(supaUrl), supaUrl ? `projet ${projectRef ?? "?"}` : "absente", false);
record("P4/2", "SUPABASE_SERVICE_ROLE_KEY", Boolean(serviceKey),
  serviceKey ? `présente, ${serviceKey.length} car. (jamais affichée)` : "absente — le stockage ne peut pas être vérifié", false);

if (supaUrl && serviceKey) {
  const rest = (path) =>
    fetch(`${supaUrl}/rest/v1/${path}`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  const storage = (path, init = {}) =>
    fetch(`${supaUrl}/storage/v1/${path}`, {
      ...init,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(20_000),
    });

  // 3a. Tables de la migration
  for (const table of REQUIRED_TABLES) {
    try {
      const response = await rest(`${table}?select=*&limit=0`);
      const applied = response.status === 200 || response.status === 206;
      record("M", `table ${table}`, applied,
        applied ? "présente (0 ligne lue)" : `HTTP ${response.status} — migration non appliquée`,
        false);
    } catch (error) {
      record("M", `table ${table}`, false, error.message, false);
    }
  }

  if (migrationApplied) {
    say("");
    say("  ℹ️  Le fichier de migration n'existe pas encore dans le dépôt :");
    say("     c'est normal, il appartient à la phase 2. Les tables ci-dessus");
    say("     seront donc absentes — ce n'est PAS un blocage de diagnostic.");
  }

  // 3b. RPC — délibérément NON exécutées : ce diagnostic est en lecture seule.
  // Les RPC de phase 2 écrivent des réservations ; les appeler ici violerait
  // la promesse « aucune écriture ».
  say("");
  say(`  RPC attendues en phase 2 : ${REQUIRED_FUNCTIONS.join(", ")}`);
  say("  (non vérifiables sans exécution — volontairement non exécutées ici)");

  // 3c. Bucket
  try {
    const response = await storage("bucket");
    const buckets = response.ok ? await response.json().catch(() => []) : [];
    const bucket = Array.isArray(buckets) ? buckets.find((b) => b.id === BUCKET) : null;
    record("S", `bucket ${BUCKET}`, Boolean(bucket),
      bucket
        ? `private=${bucket.public === false ? "oui" : "NON"} · limite ${Math.round((bucket.file_size_limit ?? 0) / 1024 / 1024) || "?"} Mo`
        : `absent — la migration le crée (HTTP ${response.status})`,
      false);
    if (bucket && bucket.public !== false) {
      record("S", "bucket privé", false, "le bucket est PUBLIC : les images seraient accessibles sans lien signé", true);
    }
  } catch (error) {
    record("S", `bucket ${BUCKET}`, false, error.message, false);
  }

  // 3d. P4 — la seule vraie question : 30 jours sont-ils acceptés ?
  // On signe un chemin qui n'existe probablement pas. La signature peut
  // réussir sans que l'objet existe : c'est la durée qu'on teste, pas le
  // fichier. Aucun objet n'est créé, aucune écriture n'a lieu.
  try {
    const response = await storage("object/sign/" + BUCKET + "/readiness-probe/nonexistent.webp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: SIGNED_URL_TARGET_S }),
    });
    const body = await response.json().catch(() => null);
    const signed = typeof body?.signedURL === "string" && body.signedURL.length > 0;
    const expired = body?.errorCode === "InvalidJWT" || body?.statusCode === 401;
    record("P4", `signature valable ${SIGNED_URL_TARGET_S} s (30 j)`, signed,
      signed
        ? "acceptée — la rétention peut reposer sur une URL de 30 jours"
        : `refusée : HTTP ${response.status}${body?.error ? ` — ${body.error}` : ""}`,
      false);
    if (!signed && !expired) {
      say("  → Si la durée est refusée, descendre à 7 jours : la route");
      say("    GET /api/image-file re-signe alors à la demande.");
    }
  } catch (error) {
    record("P4", `signature valable ${SIGNED_URL_TARGET_S} s (30 j)`, false, error.message, false);
  }

  // 3e. P5 — confirmation d'e-mail (lecture des réglages d'authentification)
  try {
    const response = await fetch(`${supaUrl}/auth/v1/settings`, {
      headers: { apikey: serviceKey },
      signal: AbortSignal.timeout(15_000),
    });
    const settings = await response.json().catch(() => null);
    const mailer = settings?.mailer_autoconfirm;
    const disabled = settings?.disable_signup;
    // mailer_autoconfirm=true ⇒ AUCUNE confirmation n'est exigée.
    record("P5", "confirmation d'e-mail exigée", mailer === false,
      mailer === false
        ? "oui (mailer_autoconfirm = false)"
        : mailer === true
          ? "NON — inscription immédiate : un attaquant peut créer N comptes gratuits"
          : `indéterminé (HTTP ${response.status})`,
      false);
    if (mailer === true) {
      say("  → Atténuation prévue au plan : 1 image `low`/mois en Découverte,");
      say("    budget plateforme 2 $/jour. La confirmation reste recommandée.");
    }
    if (disabled === false) {
      record("P5", "inscriptions ouvertes", true, "oui (attendu pour un lancement)", false);
    }
  } catch (error) {
    record("P5", "confirmation d'e-mail exigée", null, error.message, false);
  }

  // 3f. Budget image : réservations en attente (fuite de bail)
  try {
    const response = await rest("image_spend?select=period_kind,period_key,usd,reserved_usd,jobs");
    if (response.ok) {
      const rows = await response.json().catch(() => []);
      const stuck = Array.isArray(rows) ? rows.filter((r) => Number(r.reserved_usd) > 0) : [];
      record("B", "réservations image en attente", stuck.length === 0,
        stuck.length === 0
          ? "aucune"
          : `${stuck.length} période(s) avec reserved_usd > 0 — vérifier des jobs bloqués`,
        false);
      for (const row of stuck.slice(0, 5)) {
        say(`     ${row.period_kind} ${row.period_key} : usd ${row.usd}, réservé ${row.reserved_usd}, ${row.jobs} job(s)`);
      }
    } else {
      record("B", "image_spend", false, `HTTP ${response.status} (migration non appliquée ?)`, false);
    }
  } catch (error) {
    record("B", "image_spend", false, error.message, false);
  }

  // 3g. Surveillance de la purge : jobs éligibles et jamais purgés
  try {
    const response = await rest(
      "image_jobs?select=id,settled_at&status=eq.ready&purged_at=is.null&settled_at=lt." +
        new Date(Date.now() - 90 * 86400_000).toISOString() + "&limit=1",
      { headers: { Prefer: "count=exact" } },
    );
    if (response.ok) {
      const count = response.headers.get("content-range")?.split("/")?.[1];
      record("G", "jobs éligibles à la purge non encore purgés", count === "0",
        count ? `${count} job(s) de plus de 90 jours` : "count indisponible", false);
    }
  } catch (error) {
    record("G", "purge", null, error.message, false);
  }
} else {
  record("P4", "vérification Supabase", null,
    "non exécutée — SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY requis", false);
}

// ══════════════════════════════════════════════════════════════════════════
// 4. P6 — plan Vercel : non interrogeable, à constater dans le tableau de bord
// ══════════════════════════════════════════════════════════════════════════
section("4. Vercel");
record("P6", "plan du projet", null,
  "non interrogeable par script (le connecteur refuse cette lecture) — à constater dans Settings → Plan", false);
say("  Hobby suffit : 300 s de fonction, cron quotidien à ±59 min.");
say("  Pro requis seulement si vous voulez > 800 s ou un cron plus fréquent.");

// ══════════════════════════════════════════════════════════════════════════
// Verdict
// ══════════════════════════════════════════════════════════════════════════
const blocking = checks.filter((c) => c.blocking && c.ok === false);

if (jsonOut) {
  console.log(JSON.stringify({ checks, blocking: blocking.map((c) => c.id) }, null, 2));
} else {
  console.log("");
  console.log("── Verdict ─────────────────────────────────────────────────────────────");
  const decided = checks.filter((c) => c.ok === true).length;
  const undecided = checks.filter((c) => c.ok === null).length;
  console.log(`  ${decided} point(s) confirmé(s) · ${blocking.length} bloquant(s) · ${undecided} à constater manuellement`);
  if (blocking.length > 0) {
    console.log("");
    for (const c of blocking) console.log(`  ✗ ${c.id} ${c.label} — ${c.detail}`);
  }
  console.log("");
  console.log("  Ce diagnostic n'a rien modifié, rien migré, rien déployé, rien facturé.");
  console.log("  Seule dépense possible de la phase 0 : la sonde de ai:images --smoke.");
}

process.exit(blocking.length > 0 ? 1 : 0);
