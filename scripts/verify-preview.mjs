#!/usr/bin/env node
/**
 * Vérification réelle du regroupement des routes sur une Preview Vercel.
 *
 * ---------------------------------------------------------------------------
 * POURQUOI CE SCRIPT EXISTE
 * ---------------------------------------------------------------------------
 * Toute la conception repose sur une hypothèse qu'aucun test local ne peut
 * prouver : que la transformation `request.path` de `vercel.json` réécrive
 * réellement le chemin que la fonction lit, et qu'elle préserve la query string.
 * Seul un vrai déploiement peut le dire.
 *
 * ---------------------------------------------------------------------------
 * CE QUE CE SCRIPT NE FAIT JAMAIS
 * ---------------------------------------------------------------------------
 *   - aucun `POST /api/image` : aucun job créé, donc aucune image générée ;
 *   - aucun `POST /api/image-run` avec un identifiant : aucune génération ;
 *   - aucun paiement : les routes Paddle ne sont appelées que pour se faire
 *     refuser (sans jeton valide) ;
 *   - aucune écriture, aucune suppression, aucune migration ;
 *   - aucun secret affiché, journalisé ou écrit sur disque.
 *
 * ---------------------------------------------------------------------------
 * AUTHENTIFICATION VERCEL, SANS CONTOURNEMENT
 * ---------------------------------------------------------------------------
 * La Preview est protégée par Vercel Authentication. Ce script ne contourne
 * rien : il réutilise la session que ton navigateur a déjà obtenue en te
 * connectant normalement. Trois façons de la lui fournir, aucune n'affiche le
 * secret :
 *
 *   1. Presse-papiers (recommandé, macOS)
 *        --cookies-from-clipboard
 *
 *   2. Invite interactive (le secret n'apparaît pas à l'écran)
 *        --cookies-prompt
 *
 *   3. Variable d'environnement (si tu préfères)
 *        VERCEL_PROTECTION_COOKIES='<cookies>' npm run verify:preview -- <url>
 *
 * ---------------------------------------------------------------------------
 * USAGE
 * ---------------------------------------------------------------------------
 *   npm run verify:preview -- --help
 *   npm run verify:preview -- https://<preview>.vercel.app --cookies-from-clipboard
 *   npm run verify:preview -- https://<preview>.vercel.app --cookies-prompt --token-prompt
 *
 * `--token-prompt` est facultatif : il ne sert qu'à la seule vérification qui
 * exige un compte (la conservation de la query string). Les 15 autres sondes
 * n'ont besoin que de la session Vercel.
 */

import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
  console.log(`
Vérification de la Preview Vercel — routes regroupées

  npm run verify:preview -- https://<preview>.vercel.app [options]

Options
  --cookies-from-clipboard   Lit la session Vercel depuis le presse-papiers
  --cookies-prompt           Demande la session Vercel sans l'afficher
  --token-prompt             Demande un jeton Supabase, sans l'afficher
  --job <uuid>               Remplit le paramètre ?job= par un UUID réel,
                             pour une requête authentifiée si un jeton est fourni
  --json <fichier>           Écrit le rapport dans un fichier JSON
  --expect-sha <sha>         Échoue si le déploiement testé ne sert pas ce commit
                             exact. C'est ce qui prouve qu'on teste la Preview de
                             CETTE pull request, et pas un autre déploiement.
  --skip-voice               Ignore /api/voice-readiness
  --skip-chat                Ignore /api/chat
  --skip-query               Ignore les deux preuves qui exigent un jeton Supabase
  --local                    Autorise une origine locale (auto-test uniquement)

La session Vercel peut aussi être fournie par la variable
VERCEL_PROTECTION_COOKIES. Aucun secret n'est affiché ni écrit sur disque.

Ce script ne crée aucun job, ne génère aucune image et ne déclenche aucun
paiement. Il ne fait que lire des réponses.
`);
  process.exit(0);
}

// Toute option qui attend une valeur doit figurer ici, sinon son argument est
// pris pour l'origine et l'option reste sans effet. `--markdown` manquait :
// le rapport Markdown n'était donc jamais écrit, alors que le workflow le
// lisait ensuite. Un fichier absent aurait fait échouer la publication du
// commentaire, sans que la cause soit visible.
const FLAGS_WITH_VALUE = new Set(["--job", "--json", "--markdown", "--expect-sha"]);

// Les options qui prennent une valeur consomment l'argument suivant ; les
// autres non. Sans cette distinction, `--job abc` ferait de « abc » une origine.
const positional = [];
const options = new Map();
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg.startsWith("--")) {
    if (FLAGS_WITH_VALUE.has(arg) && i + 1 < argv.length) {
      options.set(arg, argv[i + 1]);
      i += 1;
    } else {
      options.set(arg, true);
    }
  } else {
    positional.push(arg);
  }
}

const origin = (positional[0] ?? "").replace(/\/+$/, "");

const has = (flag) => options.has(flag);
const valueOf = (flag) => (typeof options.get(flag) === "string" ? options.get(flag) : null);

if (has("--allow-chat-auth")) {
  console.error("Cette option n'existe pas : aucun test n'envoie de chat authentifié.");
  process.exit(2);
}

// UUID envoyé dans `?job=`. Par défaut un UUID valide mais inexistant : il
// faut une valeur bien formée pour que la route réponde « job inconnu » (404)
// plutôt que « identifiant invalide » (400), sans quoi les deux réponses
// seraient confondues et la preuve de query string n'aurait aucun sens.
// --job permet d'en fournir un réel, si un job existe ; ce n'est pas
// nécessaire pour la démonstration.
const jobId = (valueOf("--job") ?? "00000000-0000-4000-8000-000000000000").trim();
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
  console.error("--job n'est pas un UUID valide. Omettre l'option pour utiliser la valeur par défaut.");
  process.exit(2);
}

const isLocalHost = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
if (!origin || (!/^https:\/\//.test(origin) && !isLocalHost)) {
  console.error("Origine manquante ou invalide. Voir : npm run verify:preview -- --help");
  process.exit(2);
}
if (isLocalHost && !has("--local")) {
  console.error("Origine locale : ajoutez --local pour un auto-test.");
  process.exit(2);
}

// Refus de la Production, ici aussi. Le workflow le vérifie déjà, mais une
// seconde barrière dans le script garantit qu'un lancement manuel — ou un
// appel depuis un autre outil — ne puisse pas envoyer le jeton de
// contournement au site public. Ces tests visent une Preview, jamais
// `www.veyvro.dev`.
if (/veyvro\.dev/i.test(origin)) {
  console.error("Origine de PRODUCTION refusée : ces vérifications.visent une Preview.");
  process.exit(2);
}
if (!isLocalHost && !/^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
  console.error("Hôte inattendu : attendu un déploiement *.vercel.app de ce projet.");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Commit attendu — la seule preuve que l'on teste le bon déploiement
// ---------------------------------------------------------------------------
// Sans cette valeur, le script se contente de LIRE le commit que le
// déploiement annonce. Il ne le compare à rien : n'importe quelle Preview
// passerait pour « la bonne ». `--expect-sha` transforme cette lecture en
// vérification : le commit servi doit être exactement celui qu'on attend, et
// une réponse qui ne l'annonce pas est un ÉCHEC, pas une information.
const expectSha = (valueOf("--expect-sha") ?? "").trim().toLowerCase();
if (expectSha && !/^[0-9a-f]{7,40}$/.test(expectSha)) {
  console.error("--expect-sha doit être un SHA de commit (7 à 40 caractères hexadécimaux).");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Secrets : jamais affichés, jamais écrits. Toute occurrence dans une sortie est
// masquée, par précaution, même si aucune réponse ne devrait en contenir.
// ---------------------------------------------------------------------------

const secrets = [];
function registerSecret(value) {
  if (typeof value === "string" && value.trim().length > 0) secrets.push(value.trim());
}
function scrub(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 6) out = out.split(secret).join("***");
  }
  return out;
}

// Lecture du presse-papiers, sans jamais l'afficher.
function readClipboard() {
  const commands = [
    ["pbpaste", []],
    ["wl-paste", ["--no-newline"]],
    ["xclip", ["-selection", "clipboard", "-o"]],
    ["xsel", ["--clipboard", "--output"]],
  ];
  for (const [cmd, args] of commands) {
    try {
      const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (out.trim()) return out.trim();
    } catch {
      /* commande absente : on essaie la suivante */
    }
  }
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "Get-Clipboard -Raw"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    if (out.trim()) return out.trim();
  } catch {
    /* pas de Windows non plus */
  }
  return null;
}

// Invite interactive : la saisie n'est pas réaffichée.
function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    const onData = (char) => {
      // Neutralise l'écho du terminal pendant la frappe.
      if (["\n", "\r", "\u0004"].includes(char.toString())) return;
      process.stdout.write("\r\x1b[K" + question);
    };
    process.stdin.on("data", onData);
    rl.question("", (answer) => {
      process.stdin.off("data", onData);
      rl.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

let cookies = process.env.VERCEL_PROTECTION_COOKIES?.trim() ?? null;
registerSecret(process.env.VERCEL_PROTECTION_COOKIES);

// `--cookies-prompt` : saisie masquée. `--cookies-from-clipboard` : lecture du
// presse-papiers. Dans les deux cas, la valeur n'est jamais affichée.
if (!cookies && has("--cookies-from-clipboard")) {
  const fromClipboard = readClipboard();
  if (!fromClipboard) {
    console.error("Presse-papiers vide ou illisible. Utilisez --cookies-prompt.");
    process.exit(2);
  }
  cookies = fromClipboard;
  registerSecret(cookies);
  console.log("Session Vercel lue depuis le presse-papiers (non affichée).");
}

if (!cookies && has("--cookies-prompt") && process.stdin.isTTY) {
  const typed = await promptHidden("Session Vercel (saisie masquée, Entrée pour valider) : ");
  if (typed) {
    cookies = typed;
    registerSecret(cookies);
    console.log("Session Vercel saisie (non affichée).");
  }
}

// Jeton Supabase : facultatif, uniquement pour la preuve de query string.
let supabaseToken = process.env.VERIFY_SUPABASE_TOKEN?.trim() ?? null;
registerSecret(process.env.VERIFY_SUPABASE_TOKEN);

// Contournement officiel Vercel (« Protection Bypass for Automation »),
// disponible sur tous les plans. Utilisé par le workflow GitHub Actions pour
// que la vérification se fasse sans intervention humaine. Le secret n'est ni
// affiché ni journalisé ; s'il est absent, on retombe sur la session
// navigateur, qui reste la voie par défaut.
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim() ?? null;
registerSecret(bypass);

if (!supabaseToken && has("--token-prompt") && process.stdin.isTTY) {
  const typed = await promptHidden("Jeton Supabase (facultatif, saisie masquée) : ");
  if (typed) {
    supabaseToken = typed;
    registerSecret(supabaseToken);
    console.log("Jeton Supabase saisi (non affiché).");
  }
}

// ---------------------------------------------------------------------------
// Requêtes
// ---------------------------------------------------------------------------

let checks = 0;
let failures = 0;
let untested = 0;
const rows = [];
const sections = [];
let currentSection = null;

function section(title) {
  currentSection = { title, rows: [] };
  sections.push(currentSection);
  console.log(`\n${title}`);
}

function record(status, name, verdict, detail) {
  checks += 1;
  if (verdict === "FAIL") failures += 1;
  if (verdict === "NON TESTÉ") untested += 1;

  const row = { status, name, verdict, detail: scrub(detail ?? "") };
  rows.push(row);
  if (currentSection) currentSection.rows.push(row);

  const mark =
    verdict === "PASS" ? "  OK  " : verdict === "FAIL" ? " ÉCHEC" : verdict === "NON TESTÉ" ? "NON TESTÉ" : "  INFO  ";
  console.log(`${mark} [${String(status).padEnd(3)}] ${name}`);
  if (detail) console.log(`              ${scrub(detail)}`);
}

async function call(path, { method = "GET", headers = {}, body, auth = false } = {}) {
  const init = { method, headers: { ...headers }, redirect: "manual" };

  // Jamais les deux à la fois : quand le contournement d'automatisation est
  // utilisé, la session navigateur n'a aucune raison de partir avec, et la
  // faire voyager vers une origine distante est exactement ce qu'on veut
  // éviter. Le contournement est exclusif.
  if (bypass) init.headers["x-vercel-protection-bypass"] = bypass;
  else if (cookies) init.headers["cookie"] = cookies;
  if (auth && supabaseToken) init.headers["authorization"] = `Bearer ${supabaseToken}`;
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(`${origin}${path}`, init);
  } catch (error) {
    return { status: 0, text: "", json: null, unreachable: true, error: error.message };
  }

  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* réponse non JSON : le texte brut suffit */
  }

  const vercelLogin = response.status === 401 && /log in to vercel|<html/i.test(text);

  return { status: response.status, text, json, vercelLogin };
}

/**
 * Une réponse non-JSON en 401 signifie que la couche Vercel a intercepté :
 * aucune route applicative n'a été atteinte. Ce n'est jamais un résultat de
 * test, et le dire évite de le confondre avec un problème de routage.
 */
function blocked(response) {
  if (response.unreachable) {
    record(0, "origine injoignable", "NON TESTÉ", response.error);
    return true;
  }
  if (response.vercelLogin) {
    record(401, "session Vercel absente ou expirée", "NON TESTÉ", "fournir la session (voir --help)");
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

console.log(`\nOrigine : ${origin}`);
console.log(
  `Protection Vercel : ${bypass ? "contournement d'automatisation (secret non affiché)" : cookies ? "session fournie" : "aucune"}`,
);
console.log(`Jeton Supabase : ${supabaseToken ? "fourni" : "absent"}`);

// ---------------------------------------------------------------------------
// Section 0 — Joignabilité, avant toute interprétation
// ---------------------------------------------------------------------------

section("0. Joignabilité et identité du déploiement");

{
  const probe = await call("/api/image-readiness");
  if (probe.unreachable) {
    console.error("\nAUCUNE REQUÊTE N'A ATTEINT L'ORIGINE — rien n'a été testé.");
    console.error(`Erreur : ${probe.error}`);
    console.error("Vérifiez le nom d'hôte, ou relancez depuis une machine connectée.");
    process.exit(3);
  }

  if (probe.vercelLogin) {
    console.error("\nLa Preview est protégée par Vercel Authentication.");
    console.error("Aucune route n'est atteignable. Voir --help.");
    console.error("");
    console.error("Deux voies autorisées, aucune n'est un contournement :");
    console.error("  · en CI — fournir VERCEL_AUTOMATION_BYPASS_SECRET (méthode officielle Vercel) ;");
    console.error("  · à la main — fournir la session du navigateur via --cookies-prompt.");
    process.exit(4);
  }

  record(
    probe.status,
    "origine joignable",
    probe.status >= 500 ? "FAIL" : "PASS",
    probe.status >= 500
      ? `le déploiement répond ${probe.status} : il est en erreur, rien ne peut être conclu`
      : `première réponse : ${probe.status}`,
  );
}

// ---------------------------------------------------------------------------
// Section 1 — Les six routes d'image
// ---------------------------------------------------------------------------

section("1. Les six routes d'image");

// 1.a — image-readiness : la sonde la plus décisive du routage.
{
  const r = await call("/api/image-readiness");
  if (!blocked(r)) {
    if (r.status === 200 && r.json) {
      record(200, "GET /image-readiness", "PASS", "chemin public routé vers la bonne route");

      // Le déploiement testé doit être une Preview, pas la Production.
      const env = r.json.deployment?.environment ?? r.json.environment ?? null;
      if (env) {
        record(
          200,
          "environnement",
          env === "production" ? "FAIL" : "PASS",
          env === "production" ? "PRODUCTION — arrêtez : ces tests visent une Preview" : `VERCEL_ENV = ${env}`,
        );
      }
      if (r.json.deployment?.commit) {
        // Comparaison EXACTE quand la CI fournit le SHA attendu. Le
        // diagnostic ne renvoie que 7 caractères : on compare donc sur cette
        // longueur, et le préfixe doit correspondre. Une Preview d'un autre
        // commit est un échec, jamais une simple remarque.
        if (expectSha) {
          const servi = String(r.json.deployment.commit).toLowerCase();
          const attendu = expectSha.slice(0, servi.length);
          record(
            200,
            "commit déployé = commit de la PR",
            servi === attendu ? "PASS" : "FAIL",
            servi === attendu
              ? `${servi} — le déploiement testé sert bien ce commit`
              : `le déploiement sert ${servi}, la PR est à ${attendu}. Ce n'est pas la bonne Preview.`,
          );
        } else {
          record(200, "commit déployé", "PASS", `${r.json.deployment.commit} (non comparé : --expect-sha absent)`);
        }
      } else if (expectSha) {
        record(200, "commit déployé = commit de la PR", "FAIL",
          "le déploiement n'annonce aucun commit : impossible de prouver que c'est la bonne Preview.");
      }
      // Aucune valeur de secret ne doit figurer dans ce diagnostic.
      const serialized = JSON.stringify(r.json);
      const leaksKey = /sk-[A-Za-z0-9_-]{16,}/.test(serialized);
      record(200, "aucun secret dans le diagnostic", leaksKey ? "FAIL" : "PASS",
        leaksKey ? "le diagnostic expose une valeur de clé" : "présence décrite, valeur absente");
    } else if (r.status === 404 && r.json?.error === "unknown_route") {
      record(404, "GET /image-readiness", "FAIL",
        `request.path NON appliqué : la fonction a reçu « ${r.json.received ?? "?"} ». Le routage est cassé.`);
    } else {
      record(r.status, "GET /image-readiness", "FAIL", r.text.slice(0, 200));
    }
  }
}

// 1.b — image en GET : doit refuser, jamais créer de job.
{
  const r = await call("/api/image");
  if (!blocked(r)) {
    const ok = r.status === 405;
    record(r.status, "GET /image", ok ? "PASS" : "FAIL",
      ok ? "POST uniquement — aucun job créé" : `attendu 405, reçu ${r.status} : ${r.text.slice(0, 120)}`);
  }
}

// 1.c — image-run en GET : refus, et surtout aucune génération.
{
  const r = await call("/api/image-run");
  if (!blocked(r)) {
    const ok = r.status === 405;
    record(r.status, "GET /image-run", ok ? "PASS" : "FAIL",
      ok ? "POST uniquement — aucune génération" : `attendu 405, reçu ${r.status}`);
  }
}

// 1.d — image-run en POST sans jeton : refuse avant toute génération.
{
  const r = await call("/api/image-run", { method: "POST", body: {} });
  if (!blocked(r)) {
    const ok = r.status === 401 || r.status === 400;
    record(r.status, "POST /image-run (sans jeton)", ok ? "PASS" : "FAIL",
      ok ? "refus avant toute génération — aucun coût" : r.text.slice(0, 150));
  }
}

// 1.e — image-status : la route répond, et la query est ce qui la distingue.
// En CI, cette preuve exige un SECOND secret (VERIFY_SUPABASE_TOKEN). Le
// workflow la désactive par `--skip-query` : un secret qui n'existe pas ne
// peut pas fuir, et un « non testé » honnête vaut mieux qu'une dépendance
// supplémentaire exposée à un job qui exécute du réseau.
if (has("--skip-query")) {
  record(0, "GET /image-status", "NON TESTÉ", "ignoré sur demande (--skip-query)");
  record(0, "conservation de la query string", "NON TESTÉ",
    "NON TESTÉ PAR CHOIX : la route valide l'authentification AVANT de lire " +
      "?job=, donc sans jeton elle répond 401 et il n'y a rien à conclure. " +
      "Aucun second secret n'a été ajouté pour ce point. " +
      "À vérifier à la main, une fois, avec une session connectée.");
} else {
  // `auth: true` : c'est la seule sonde qui envoie le jeton Supabase, et elle
  // seule. Les autres routes n'en ont pas besoin et n'en reçoivent pas.
  const r = await call("/api/image-status", { auth: true });
  const r2 = await call(`/api/image-status?job=${jobId}`, { auth: true });
  if (!blocked(r)) {
    const routed = !(r.status === 404 && r.json?.error === "unknown_route");
    record(r.status, "GET /image-status", routed ? "PASS" : "FAIL",
      routed ? "route servie" : `request.path non appliqué (reçu ${r.json?.received})`);

    // Trois situations à ne surtout pas confondre :
    //   - pas de jeton              → 401 des deux côtés : non testé ;
    //   - jeton fourni mais refusé  → 401 des deux côtés : non testé AUSSI,
    //     et non « la query est perdue ». Confondre les deux ferait conclure à
    //     tort que l'architecture est cassée alors que seul le jeton a expiré.
    //   - jeton accepté             → 404 avec ?job=, 400 sans : probant.
    const rejected = r2.status === 401 || r.status === 401 || r.status === 403 || r2.status === 403;

    if (!supabaseToken) {
      record(r.status, "conservation de la query string", "NON TESTÉ",
        "exige un jeton Supabase : la route valide l'autorisation avant le paramètre.");
    } else if (rejected) {
      record(`${r2.status}/${r.status}`, "conservation de la query string", "NON TESTÉ",
        "jeton refusé (401/403) : la query n'a pas pu être testée. " +
          "Prenez un jeton frais depuis une session connectée — ce n'est PAS un échec de routage.");
    } else {
      const survives = r2.status === 404 && r.status === 400;
      record(`${r2.status}/${r.status}`, "conservation de la query string",
        survives ? "PASS" : "FAIL",
        survives
          ? "avec ?job= → 404 job inconnu ; sans → 400 missing_job : la query a survécu à request.path"
          : `avec ?job= → ${r2.status}, sans → ${r.status}. Attendu 404 puis 400 : la query est perdue.`);
    }
  }
}

// 1.f — image-file : route servie, paramètre non ignoré.
{
  const r = await call(`/api/image-file?job=${jobId}`);
  if (!blocked(r)) {
    const routed = !(r.status === 404 && r.json?.error === "unknown_route");
    record(r.status, "GET /image-file?job=", routed ? "PASS" : "FAIL",
      routed ? "route servie, query acceptée" : `request.path non appliqué (reçu ${r.json?.received})`);
  }
}

// 1.g — purge : fail-closed, et le cron peut travailler.
{
  const r = await call("/api/image-purge");
  if (!blocked(r)) {
    const ok = r.status === 503;
    record(r.status, "GET /image-purge (sans CRON_SECRET)", ok ? "PASS" : "FAIL",
      ok ? `fail-closed : ${r.json?.error ?? ""} — rien n'est supprimé` : `attendu 503, reçu ${r.status}`);
  }

  const post = await call("/api/image-purge", { method: "POST" });
  if (!blocked(post)) {
    const ok = post.status === 405;
    record(post.status, "POST /image-purge", ok ? "PASS" : "FAIL", ok ? "GET uniquement" : "méthode acceptée à tort");
  }
}

// ---------------------------------------------------------------------------
// Section 2 — Les deux routes Paddle
// ---------------------------------------------------------------------------

section("2. Les deux routes Paddle");

{
  // `paddle-attribution` et `paddle-plan-change` se distinguent par un détail
  // volontaire : plan-change renvoie un champ `code`, attribution non. Si les
  // deux répondent la même chose, c'est que la même route a servi les deux.
  const attribution = await call("/api/paddle-attribution", { method: "POST", body: {} });
  const planChange = await call("/api/paddle-plan-change", { method: "POST", body: {} });

  if (!blocked(attribution) && !blocked(planChange)) {
    const attrRouted = !(attribution.status === 404 && attribution.json?.error === "unknown_route");
    const planRouted = !(planChange.status === 404 && planChange.json?.error === "unknown_route");

    record(attribution.status, "POST /paddle-attribution",
      attrRouted && (attribution.status === 401 || attribution.status === 400) ? "PASS" : "FAIL",
      attrRouted ? "refus sans jeton" : `request.path non appliqué (reçu ${attribution.json?.received})`);

    record(planChange.status, "POST /paddle-plan-change",
      planRouted && (planChange.status === 400 || planChange.status === 401) ? "PASS" : "FAIL",
      planRouted ? "refus sans jeton" : `request.path non appliqué (reçu ${planChange.json?.received})`);

    // Les deux routes se distinguent-elles vraiment ?
    const distinguishable =
      "code" in (planChange.json ?? {}) !== "code" in (attribution.json ?? {});
    record(`${attribution.status}/${planChange.status}`, "les deux routes sont distinctes",
      distinguishable ? "PASS" : "NON TESTÉ",
      distinguishable
        ? "plan-change porte un champ `code`, attribution non : le routage les a bien séparées"
        : "réponses trop proches pour conclure, sans jeton valide");

    const get = await call("/api/paddle-attribution");
    if (!blocked(get)) {
      const ok = get.status === 405;
      record(get.status, "GET /paddle-attribution", ok ? "PASS" : "FAIL", ok ? "POST uniquement" : "GET accepté à tort");
    }
  }
}

// ---------------------------------------------------------------------------
// Section 2 bis — Les 12 fonctions sont-elles déployées et vivantes ?
// ---------------------------------------------------------------------------
//
// Une URL peut très bien répondre alors qu'une fonction a disparu du
// déploiement : Vercel renvoie alors sa propre page 404, pas la nôtre. On
// distingue donc trois issues, qui n'ont rien à voir entre elles :
//
//   - la fonction existe et refuse la méthode → 405 ou 401 : elle est LÀ ;
//   - elle existe et n'accepte que la méthode prévue → 405 : elle est LÀ ;
//   - elle n'existe pas → 404 SANS corps JSON de notre dispatcher.
//
// C'est la différence entre « le routage est cassé » et « la fonction manque »,
// et la confondre ferait chercher au mauvais endroit.
section("2 bis — Présence des 12 fonctions dans le déploiement");

{
  // Les routes déjà interrogées plus haut (image, paddle) sont rappelées ici
  // pour la synthèse, mais on ne les rejoue pas : ce serait du bruit.
  const dejaVues = new Set([
    "/api/image-readiness", "/api/image-status", "/api/image-file",
    "/api/image-run", "/api/image-purge", "/api/image",
    "/api/paddle-attribution", "/api/paddle-plan-change",
  ]);

  // Les routes non encore interrogées. Chacune a une garde de méthode qui la
  // rend inoffensive : `chat`, `voice-end`, `voice-heartbeat`, `voice-preview`
  // et `voice-session` ne répondent qu'en POST, `paddle-webhook` aussi ;
  // `paddle-config`, `supabase-config`, `voice-profiles` et `voice-readiness`
  // ne répondent qu'en GET et ne modifient rien.
  const autres = [
    ["/api/chat", "GET", 405],
    ["/api/voice-end", "GET", 405],
    ["/api/voice-heartbeat", "GET", 405],
    ["/api/voice-preview", "GET", 405],
    ["/api/voice-session", "GET", 405],
    ["/api/paddle-webhook", "GET", 405],
    ["/api/paddle-config", "GET", 200],
    ["/api/supabase-config", "GET", 200],
    ["/api/voice-profiles", "GET", 401],
    ["/api/voice-readiness", "GET", 200],
  ];

  for (const [chemin, methode, attendu] of autres) {
    const r = await call(chemin, { method: methode });
    if (blocked(r)) continue;
    if (dejaVues.has(chemin)) continue;

    // 404 avec notre enveloppe = la fonction répond, mais pas sur ce chemin.
    const estNotre404 = r.status === 404 && r.json?.error === "unknown_route";
    const presente = r.status === attendu || (attendu === 401 && (r.status === 401 || r.status === 403));

    record(
      r.status,
      `${methode} ${chemin}`,
      presente ? "PASS" : estNotre404 ? "FAIL" : "FAIL",
      presente
        ? `fonction présente, garde de méthode respectée (${attendu} attendu)`
        : estNotre404
          ? `notre dispatcher a répondu 404 : cette fonction ne reçoit pas ce chemin`
          : `attendu ${attendu}, reçu ${r.status} — réponse : ${r.text.slice(0, 80)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Section 3 — Chat et voix : absence de régression
// ---------------------------------------------------------------------------

section("3. Chat et voix — absence de régression");

if (has("--skip-voice")) {
  record(0, "GET /voice-readiness", "NON TESTÉ", "ignoré sur demande (--skip-voice)");
} else {
  const r = await call("/api/voice-readiness");
  if (!blocked(r)) {
    // Cette fonction n'est passée par aucun dispatcher. Si elle répond 404,
    // c'est qu'une transformation a débordé sur des routes non concernées.
    const ok = r.status === 200 && r.json?.deployment !== undefined;
    record(r.status, "GET /voice-readiness", ok ? "PASS" : "FAIL",
      ok ? "fonction séparée intacte, non captée par un dispatcher" : r.text.slice(0, 180));
  }
}

if (has("--skip-chat")) {
  record(0, "POST /chat", "NON TESTÉ", "ignoré sur demande (--skip-chat)");
} else {
  // Sans en-tête d'autorisation : la route répond 401 avant quota et avant
  // tout appel au fournisseur. Aucun coût.
  const r = await call("/api/chat", { method: "POST", body: { messages: [] } });
  if (!blocked(r)) {
    const ok = r.status === 401 || r.status === 403;
    record(r.status, "POST /chat (sans jeton)", ok ? "PASS" : "FAIL",
      ok ? "refus avant quota et avant appel au modèle — aucun coût" : r.text.slice(0, 180));
  }

  const get = await call("/api/chat");
  if (!blocked(get)) {
    const ok = get.status === 405;
    record(get.status, "GET /chat", ok ? "PASS" : "FAIL", ok ? "POST uniquement" : "GET accepté à tort");
  }
}

// ---------------------------------------------------------------------------
// Bilan
// ---------------------------------------------------------------------------

const abouties = checks - failures - untested;
console.log("\n" + "─".repeat(64));
console.log(`  ${checks} vérifications.· ${abouties} réussies · ${failures} en échec · ${untested} non testées`);
console.log("─".repeat(64));

if (failures > 0) {
  console.log("\nÉCHECS :\n");
  for (const row of rows.filter((r) => r.verdict === "FAIL")) {
    console.log(`  · ${row.name} — ${row.detail}`);
  }
  console.log("\nLe routage ne fonctionne pas comme prévu : ne pas fusionner.");
}

if (untested > 0) {
  console.log("\nNON TESTÉ :\n");
  for (const row of rows.filter((r) => r.verdict === "NON TESTÉ")) {
    console.log(`  · ${row.name} — ${row.detail}`);
  }
}

if (failures === 0 && untested === 0) {
  console.log("\nTout est vérifié, aucune régression. La Preview confirme le routage.");
} else if (failures === 0) {
  console.log("\nAucun échec. Les points « non testés » demandent un jeton Supabase.");
}

const markdownPath = valueOf("--markdown");
if (markdownPath) {
  const abouties2 = checks - failures - untested;
  const verdict =
    failures === 0 && untested === 0
      ? "TOUT EST VÉRIFIÉ — aucune régression"
      : failures === 0
        ? "Aucun échec — quelques points non testés"
        : "ÉCHECS — le routage ne fonctionne pas";

  const lignesMd = [];
  lignesMd.push(`## Vérification de la Preview — ${verdict}`);
  lignesMd.push("");
  lignesMd.push(`| Origine | ${origin} |`);
  lignesMd.push(`|---|---|`);
  lignesMd.push(`| Vérifications | ${checks} |`);
  lignesMd.push(`| Réussies | ${abouties2} |`);
  lignesMd.push(`| En échec | ${failures} |`);
  lignesMd.push(`| Non testées | ${untested} |`);
  lignesMd.push("");

  for (const sec of sections) {
    lignesMd.push(`### ${sec.title}`);
    lignesMd.push("");
    lignesMd.push("| Résultat | Code | Vérification | Détail |");
    lignesMd.push("|---|---|---|---|");
    for (const row of sec.rows) {
      const ico = row.verdict === "PASS" ? "✅" : row.verdict === "FAIL" ? "❌" : "⚠️";
      // Un tableau Markdown se termine à la première ligne : un saut de ligne
      // dans un détail casse tout le commentaire, que GitHub refuse alors
      // d'afficher. On neutralise donc sauts de ligne et caractères de
      // contrôle. Les barres verticales sont échappées, sinon elles cassent
      // les colonnes.
      const detail = String(row.detail)
        .replace(/[\r\n\t]+/g, " ")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/\|/g, "\\|")
        .slice(0, 180);
      lignesMd.push(`| ${ico} ${row.verdict} | ${row.status} | ${row.name} | ${detail} |`);
    }
    lignesMd.push("");
  }

  writeFileSync(markdownPath, lignesMd.join("\n"));
  console.log(`\nRésumé Markdown écrit dans ${markdownPath} (sans aucun secret).`);
}

const jsonPath = valueOf("--json");
if (jsonPath) {
  const report = {
    origine: origin,
    date: new Date().toISOString(),
    resume: { total: checks, abouties, echecs: failures, nonTestees: untested },
    sections: sections.map((s) => ({
      titre: s.title.replace(/^\d+\.\s*/, ""),
      verifications: s.rows,
    })),
  };
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  console.log(`\nRapport écrit dans ${jsonPath} (sans aucun secret).`);
}

process.exit(failures > 0 ? 1 : 0);
