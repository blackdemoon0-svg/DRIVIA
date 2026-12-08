/**
 * Vérifie l'accès réel aux modèles d'image, avec la clé DÉDIÉE aux images.
 *
 *   npm run ai:images                 # liste + catalogue (gratuit)
 *   npm run ai:images -- --smoke      # + une image 1024² `low` (~0,008 $)
 *   npm run ai:images -- --smoke --model=gpt-image-2.6-sunburst
 *
 * Ce que ce script tranche :
 *   P2 — `gpt-image-2.6-flare` est-il réellement appelable par cette clé ?
 *   P3 — `gpt-image-2.6-sunburst` l'est-il ?
 *   P8 — la clé du projet `veyvro-images` fonctionne-t-elle ?
 *
 * Ce qu'il ne fait PAS :
 * - il ne lit QUE `VEYVRO_IMAGE_API_KEY`. Aucun repli sur `VEYVRO_AI_API_KEY`
 *   (la clé du chat et de la voix) : en phase de diagnostic, emprunter cette
 *   clé ferait exactement ce que l'architecture interdit. Si elle manque, le
 *   script s'arrête avec un code 2 et ne contacte personne ;
 * - il n'affiche, ne transmet et ne journalise jamais la valeur d'une clé :
 *   seulement sa présence et sa longueur, comme `/api/voice-readiness` ;
 *   toute occurrence accidentelle est masquée par `redact()` ;
 * - il n'utilise pas le SDK : un seul `fetch`, donc aucun coût caché.
 *
 * Codes de sortie : 0 = tout est vert · 1 = un modèle cible est indisponible
 * · 2 = problème de configuration ou fournisseur injoignable · 3 = sonde
 * refusée (403) alors que la liste semblait correcte.
 */
import { readFileSync, existsSync } from "node:fs";

/** Clé du projet d'images — et rien d'autre. */
const KEY_NAMES = ["VEYVRO_IMAGE_API_KEY"];
const DEFAULT_BASE_URL = "https://api.openai.com/v1";

const TARGETS = {
  default: "gpt-image-2.6-flare",
  detail: "gpt-image-2.6-sunburst",
};

/** Tarif de sortie des modèles d'image, en $ par million de tokens.
 *  Sert UNIQUEMENT à donner un ordre de grandeur : le coût opposable est
 *  celui de la console OpenAI. À reconfronter sur la page tarifs. */
const OUTPUT_USD_PER_MTOK = 30;

const args = process.argv.slice(2);
const smoke = args.includes("--smoke");
const jsonOut = args.includes("--json");
const requestedModel = valueOf("--model") ?? TARGETS.default;

function valueOf(flag) {
  const hit = args.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1).trim() : undefined;
}

/** Masque toute valeur ressemblant à une clé dans un texte qu'on s'apprête
 *  à écrire. Filet de sécurité : rien ne doit sortir par accident. */
function redact(text) {
  let out = String(text ?? "");
  for (const name of [...KEY_NAMES, "VEYVRO_AI_API_KEY"]) {
    const value = process.env[name]?.trim();
    if (value && value.length >= 8) out = out.split(value).join("[redacted]");
  }
  return out.replace(/\bsk-[A-Za-z0-9_\-]{8,}/g, "[redacted]");
}

function say(...parts) {
  console.log(...parts.map((p) => redact(p)));
}
function fail(...parts) {
  console.error(...parts.map((p) => redact(p)));
}

/**
 * `.env.local` n'est pas chargé automatiquement : Node ne le fait que sur
 * `--env-file`, et les variables Vercel n'existent pas en local. On accepte
 * les deux, sans jamais créer de fichier.
 */
function loadEnvLocal() {
  if (!existsSync(".env.local")) return false;
  let loaded = 0;
  for (const line of readFileSync(".env.local", "utf8").split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const [, name, raw] = match;
    if (process.env[name] !== undefined) continue; // l'environnement gagne
    process.env[name] = raw.replace(/^["']|["']$/g, "");
    loaded += 1;
  }
  return loaded > 0;
}

const envFileUsed = loadEnvLocal();

function readKey() {
  for (const name of KEY_NAMES) {
    const raw = process.env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    // Déclarée mais vide : c'est un fait de déploiement, pas une erreur
    // d'utilisation — on le dit explicitement.
    if (!trimmed) return { name, present: false, length: 0 };
    return { name, present: true, length: trimmed.length, value: trimmed };
  }
  return { name: null, present: false, length: 0 };
}

const baseUrl = (process.env.VEYVRO_AI_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

// ── P8 : la clé existe-t-elle ? ────────────────────────────────────────────
const key = readKey();

say("── Accès aux modèles d'image — diagnostic VEYVRO ───────────────────────");
say(`Fournisseur : ${baseUrl}`);
if (envFileUsed) say("Variables : .env.local pris en compte (l'environnement reste prioritaire).");

say("");
say("Clé image");
say(`  variable      : ${key.name ?? "aucune"}`);
say(`  présente      : ${key.present ? "oui" : "NON"}`);
say(`  longueur      : ${key.length} caractère(s)`);

const chatKey = process.env.VEYVRO_AI_API_KEY ?? "";
say(
  `  clé du chat   : ${chatKey.trim() ? `présente (${chatKey.trim().length} car.) — NON utilisée ici` : "absente"}`,
);

if (!key.present) {
  fail("");
  fail("Arrêt : VEYVRO_IMAGE_API_KEY est requise.");
  fail("");
  fail("Ce script ne se rabat volontairement PAS sur VEYVRO_AI_API_KEY :");
  fail("cette clé appartient au chat et à la voix, et la génération d'images");
  fail("doit disposer de la sienne (projet OpenAI `veyvro-images`).");
  fail("");
  fail("Localement : ajoutez-la à .env.local, ou lancez avec");
  fail("  node --env-file=.env.local scripts/ai-image-check.mjs --smoke");
  fail("En Preview  : Vercel → Settings → Environment Variables → Preview.");
  process.exit(2);
}

const headers = { Authorization: `Bearer ${key.value}` };

// ── Liste des modèles : gratuit, et seule preuve « cette clé peut voir ça » ─
say("");
say("Lecture de GET /v1/models (gratuit)…");

let catalog = new Set();
let listStatus = 0;
try {
  const response = await fetch(`${baseUrl}/models`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  listStatus = response.status;
  if (!response.ok) {
    const body = await safeJson(response);
    fail(`  échec : HTTP ${response.status}${body?.error?.code ? ` (${body.error.code})` : ""}`);
    if (response.status === 401) {
      fail("  → la clé est refusée : clé révoquée, mal copiée, ou appartenant à un autre projet.");
    } else if (response.status === 403) {
      fail("  → clé valide mais droits insuffisants : vérifiez le projet `veyvro-images`.");
    }
    process.exit(2);
  }
  const body = await response.json();
  catalog = new Set(
    (Array.isArray(body?.data) ? body.data : [])
      .map((entry) => String(entry?.id ?? ""))
      .filter(Boolean),
  );
  say(`  ${catalog.size} modèle(s) visibles par cette clé.`);
} catch (error) {
  fail(`  fournisseur injoignable : ${error.message}`);
  fail("  → réseau, proxy ou URL de base. Aucune conclusion possible.");
  process.exit(2);
}

const imageModels = [...catalog].filter((id) => /image/i.test(id)).sort();
say("");
say("Modèles d'image visibles");
if (imageModels.length === 0) {
  say("  (aucun) — la clé n'expose aucun modèle d'image à ce jour.");
  say("  → Cela orienterait vers un projet sans accès aux modèles GPT Image :");
  say("    vérifiez « Model usage » du projet et la vérification d'organisation.");
} else {
  for (const id of imageModels) say(`  · ${id}`);
}

const availableDefault = catalog.has(TARGETS.default);
const availableDetail = catalog.has(TARGETS.detail);

say("");
say("Cibles du plan");
say(`  ${TARGETS.default.padEnd(26)} ${availableDefault ? "listé   ✓" : "absent  ✗"}`);
say(`  ${TARGETS.detail.padEnd(26)} ${availableDetail ? "listé   ✓" : "absent  ✗"}`);

if (!availableDefault) {
  say("");
  say("Attention : `gpt-image-2.6-flare` n'apparaît pas dans la liste.");
  say("Une liste incomplète n'est pas une preuve de refus (l'API peut cacher");
  say("certains modèles). Seule la sonde ci-dessous tranche vraiment.");
}

// ── Sonde réelle : la seule preuve que l'appel passe et qu'il est facturé ──
let smokeResult = null;

if (!smoke) {
  say("");
  say("Sonde non exécutée. Pour trancher P2/P3 sans ambiguïté :");
  say("  npm run ai:images -- --smoke                    (~0,008 $, qualité low)");
  say(`  npm run ai:images -- --smoke --model=${TARGETS.detail}`);
} else {
  say("");
  say(`Sonde réelle : POST /v1/images/generations → ${requestedModel}`);
  say("  1 image · 1024x1024 · quality=low · webp · prompt trivial");
  say("  Coût attendu : ~0,008 $ (facturé, non remboursé par ce script).");

  const started = Date.now();
  let status = 0;
  let body = null;
  let failure = null;
  try {
    const response = await fetch(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: requestedModel,
        prompt: "A single ripe red apple on a plain white background.",
        n: 1,
        size: "1024x1024",
        quality: "low",
        output_format: "webp",
        moderation: "auto",
      }),
      signal: AbortSignal.timeout(180_000),
    });
    status = response.status;
    body = await safeJson(response);
  } catch (error) {
    failure = error;
  }
  const elapsedMs = Date.now() - started;

  if (failure) {
    fail("");
    fail(`  ÉCHEC réseau après ${elapsedMs} ms : ${failure.message}`);
    say("");
    say("Aucune conclusion : le fournisseur n'a pas répondu. Relancer.");
    process.exit(2);
  }

  const data = Array.isArray(body?.data) ? body.data : [];
  const first = data[0] ?? {};
  const b64 = typeof first.b64_json === "string" ? first.b64_json : "";
  const usage = body?.usage ?? null;

  smokeResult = {
    model: requestedModel,
    http: status,
    elapsedMs,
    ok: status === 200 && b64.length > 0,
    imageBytes: b64 ? Math.round((b64.length * 3) / 4) : 0,
    usage,
    errorCode: body?.error?.code ?? null,
    errorType: body?.error?.type ?? null,
    errorMessage: body?.error?.message ? redact(body.error.message) : null,
  };

  say("");
  say(`  HTTP          : ${status}`);
  say(`  durée         : ${elapsedMs} ms`);
  say(`  image reçue   : ${b64 ? `oui (${Math.round((b64.length * 3) / 4 / 1024)} Ko base64 → non affichée)` : "non"}`);

  if (usage) {
    const out = Number(usage.output_tokens ?? 0);
    const inp = Number(usage.input_tokens ?? 0);
    const estimate = out > 0 ? (out / 1_000_000) * OUTPUT_USD_PER_MTOK : null;
    say(`  tokens        : entrée ${inp}, sortie ${out}`);
    if (estimate !== null) {
      say(`  coût estimé   : ${estimate.toFixed(5)} $ (sortie seule, ${OUTPUT_USD_PER_MTOK} $/M)`);
      say("                  estimation — le montant opposable est dans la console OpenAI.");
    }
  } else {
    say("  usage         : absent de la réponse (le calcul du coût devra tolérer son absence).");
  }

  if (status !== 200) {
    fail("");
    fail(`  refus : ${smokeResult.errorCode ?? "sans code"} · ${smokeResult.errorType ?? "sans type"}`);
    if (smokeResult.errorMessage) fail(`  message : ${smokeResult.errorMessage}`);
    say("");
    if (status === 403 || status === 404) {
      say("  Lecture probable : ce modèle n'est pas ouvert à cette organisation.");
      say("  → platform.openai.com → Settings → Organization : vérification requise ?");
      say("  → Projet `veyvro-images` → Limits → Model usage : le modèle est-il autorisé ?");
      process.exit(3);
    }
    if (status === 429) {
      say("  Lecture probable : plafond de dépense ou limite de débit atteinte.");
      say("  → Project → Limits → Spend : un plafond est-il déjà atteint ce mois ?");
      process.exit(1);
    }
    process.exit(1);
  }
}

// ── Verdict ────────────────────────────────────────────────────────────────
say("");
say("── Verdict ──────────────────────────────────────────────────────────────");

let exitCode = 0;
if (availableDefault) {
  say(`P2  ${TARGETS.default} : listé par la clé.`);
  if (smoke && smokeResult?.model === TARGETS.default) {
    say(`    sonde HTTP ${smokeResult.http} → ${smokeResult.ok ? "APPEL RÉEL RÉUSSI ✓" : "refus ✗"}`);
    if (!smokeResult.ok) exitCode = 1;
  } else if (smoke) {
    say("    sonde faite sur un autre modèle : P2 reste à confirmer par --smoke sans --model.");
  } else {
    say("    sonde non faite : P2 n'est PAS encore tranché.");
  }
} else {
  say(`P2  ${TARGETS.default} : absent de la liste.`);
  if (smoke && smokeResult?.model === TARGETS.default) {
    say(`    la sonde a tranché : HTTP ${smokeResult.http} → ${smokeResult.ok ? "réussi ✓" : "indisponible ✗"}`);
    if (!smokeResult.ok) exitCode = 1;
  } else {
    say("    à confirmer par une sonde : npm run ai:images -- --smoke");
  }
}

if (availableDetail) {
  say(`P3  ${TARGETS.detail} : listé par la clé.`);
  if (smoke && smokeResult?.model === TARGETS.detail) {
    say(`    sonde HTTP ${smokeResult.http} → ${smokeResult.ok ? "APPEL RÉEL RÉUSSI ✓" : "refus ✗"}`);
  } else {
    say("    sonde non faite sur ce modèle (facultatif : Flare suffit au lancement).");
  }
} else {
  say(`P3  ${TARGETS.detail} : absent de la liste.`);
  say("    Non bloquant : Sunburst reste désactivé, Flare assure le lancement.");
}

say(`P8  Clé image : ${key.present ? "présente et acceptée par /v1/models ✓" : "absente ✗"}`);

if (jsonOut) {
  say("");
  say(JSON.stringify({ key: { name: key.name, present: key.present, length: key.length },
    listStatus, availableDefault, availableDetail, imageModels, smoke: smokeResult }, null, 2));
}

say("");
say("Rappel : ce script n'a modifié aucune variable, créé aucune ressource,");
say("déployé aucun code. La seule dépense est la sonde, si elle a été lancée.");
process.exit(exitCode);

// ── utilitaires ────────────────────────────────────────────────────────────
async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
