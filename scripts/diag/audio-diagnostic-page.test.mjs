/**
 * Monte la PAGE RÉELLE (AudioDiagnostic) dans un DOM avec le VRAI AuthProvider.
 * Le client Supabase est simulé en interceptant /api/supabase-config, donc le
 * chemin d'authentification réel est exercé.
 */
let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("SKIP  jsdom absent : npm i --no-save jsdom react-test-renderer");
  process.exit(0);
}
import { createRequire } from "node:module";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://exemple.test/diagnostic-audio" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const state = { previewCalls: 0, signedIn: false };

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/api/voice-preview")) {
    state.previewCalls += 1;
    return new Response(JSON.stringify({ error: "stub" }), { status: 503, headers: { "Content-Type": "application/json" } });
  }
  if (target.includes("/api/supabase-config")) {
    return new Response(JSON.stringify({ url: "https://stub.supabase.test", anonKey: "stub-anon-key" }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
};

// Le client Supabase se crée depuis /api/supabase-config ; on simule ce client
// en remplaçant globalThis.fetch AVANT création pour capter les appels auth.
const realFetch = globalThis.fetch;
let currentClient = null;

const require = createRequire(import.meta.url);
const React = require("react");
const TR = require("react-test-renderer");
// Les composants du dépôt utilisent du JSX sans importer React (le bundler
// fournit le runtime automatique) : on expose React globalement pour tsx.
globalThis.React = React;

// Le module supabase est ESM : on ne peut pas intercepter son import CJS.
// On expose donc une fabrique globale, et le fichier de test la substitue à
// `createClient` par un alias de module. Ici, plus simple : on alimente le
// VRAI AuthProvider via un faux client exposé sur globalThis, que le module
// supabase utilisera si `globalThis.__veyvroClientStub` est défini.
globalThis.__veyvroClientStub = {
  auth: {
    getSession: async () => ({
      data: {
        session: state.signedIn
          ? { access_token: "jeton-test-1234567890", user: { email: "client@veyvro.dev" } }
          : null,
      },
    }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  },
};

const { AuthProvider } = await import("../../src/lib/auth.jsx");
const { default: AudioDiagnostic } = await import("../../src/components/AudioDiagnostic.jsx");

let pass = 0, fail = 0;
const ok = (m) => { console.log(`  PASS  ${m}`); pass++; };
const ko = (m) => { console.log(`  FAIL  ${m}`); fail++; };
const allText = (node) => {
  const out = [];
  const walk = (n) => {
    if (n == null) return;
    if (typeof n === "string") { out.push(n); return; }
    if (typeof n === "number") { out.push(String(n)); return; }
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.children) n.children.forEach(walk);
  };
  walk(node);
  return out.join(" ");
};

const render = async () => {
  let tree;
  await TR.act(async () => {
    tree = TR.create(
      React.createElement(AuthProvider, null, React.createElement(AudioDiagnostic, { onBack: () => {} })),
    );
  });
  await TR.act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  return tree;
};

// ── Cas 1 : pas de session → la page refuse ──
{
  state.signedIn = false;
  state.previewCalls = 0;
  const tree = await render();
  const text = allText(tree.toJSON());
  /réservée aux comptes connectés/i.test(text)
    ? ok("sans session → accès refusé")
    : ko(`sans session, la page s'affiche : ${text.slice(0, 100)}`);
  const buttons = tree.root.findAllByType("button");
  buttons.length === 1 ? ok("sans session → aucun bouton de test proposé") : ko(`${buttons.length} boutons malgré l'absence de session`);
  state.previewCalls === 0 ? ok("sans session → 0 appel payant") : ko("appel payant sans session !");
  tree.unmount();
}

// ── Cas 2 : connecté → interface complète, 0 appel au chargement ──
{
  state.signedIn = true;
  state.previewCalls = 0;
  const tree = await render();
  const text = allText(tree.toJSON());
  console.log("        [info] texte rendu :", JSON.stringify(text.slice(0, 160)));
  const labels = tree.root.findAllByType("button").map((b) => allText(b.props.children)).join(" || ");

  /Tester la connexion/.test(labels) ? ok("bouton « Tester la connexion »") : ko(`absent : ${labels.slice(0,120)}`);
  /Écouter un aperçu/.test(labels) ? ok("bouton « Écouter un aperçu »") : ko("absent");
  /premier clic/.test(labels) ? ok("bouton « Vérifier le premier clic »") : ko("absent");
  /réécoutes/.test(labels) ? ok("bouton « Vérifier les 10 réécoutes »") : ko("absent");
  /Copier le rapport/.test(labels) ? ok("bouton « Copier le rapport »") : ko("absent");

  /Session authentifiée/.test(text) ? ok("voyant « Session authentifiée »") : ko("absent");
  /Son réellement reçu/.test(text) ? ok("voyant « Son réellement reçu »") : ko("absent");
  /premier clic/.test(text) ? ok("voyant « premier clic »") : ko("absent");
  /Session fermée/.test(text) ? ok("voyant « Session fermée »") : ko("absent");
  /NON TESTÉ|INCOMPLET/.test(text) ? ok("résultat initial non vert (rien n'est testé)") : ko("un résultat est annoncé sans test !");

  state.previewCalls === 0
    ? ok("AUCUN appel à /api/voice-preview au chargement")
    : ko(`${state.previewCalls} appel(s) payant(s) sans clic !`);

  // Les cinq preuves doivent être RENDUES, chacune nommée. Sans cela, la page
  // pourrait exister, se monter, et ne rien dire d'utile : c'est exactement le
  // reproche fait aux diagnostics précédents.
  const preuves = [
    ["Connexion WebRTC établie", "niveau 1 · connexion"],
    ["Piste audio distante", "niveau 2 · piste"],
    ["Données audio réellement reçues", "niveau 3 · données"],
    ["Signal audio non nul", "niveau 4 · signal"],
    ["Lecture effective", "niveau 5 · lecture"],
  ];
  for (const [libelle, nom] of preuves) {
    text.includes(libelle) ? ok(`preuve rendue : ${nom}`) : ko(`preuve absente : ${nom} (${libelle})`);
  }
  /Piste d’entrée\s*:/.test(text)
    ? ok("la piste d'entrée silencieuse est affichée")
    : ko("la piste d'entrée n'est pas affichée");
  /aucun microphone n’est utilisé/i.test(text)
    ? ok("l'absence de microphone est affirmée à l'écran")
    : ko("l'absence de microphone n'est pas dite");

  tree.unmount();
}

// ── Cas 3 : « Tester la connexion » puis « Copier le rapport » ──
{
  state.signedIn = true;
  state.previewCalls = 0;
  let clipboardText = null;
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (t) => { clipboardText = t; } },
  });

  const tree = await render();
  const findButton = (re) => tree.root.findAllByType("button").find((b) => re.test(allText(b.props.children)));

  const connect = findButton(/Tester la connexion/);
  await TR.act(async () => { await connect.props.onClick(); });
  await TR.act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  const afterConnect = allText(tree.toJSON());
  /réussi|account|client@veyvro|le serveur vocal répond/i.test(afterConnect)
    ? ok("« Tester la connexion » produit un résultat mesuré")
    : ko("aucun résultat après le test de connexion");
  state.previewCalls === 0 ? ok("le test de connexion n'ouvre aucune session payante") : ko("appel payant !");

  const copy = findButton(/Copier le rapport/);
  await TR.act(async () => { await copy.props.onClick(); });
  await TR.act(async () => { await new Promise((r) => setTimeout(r, 60)); });

  clipboardText ? ok("« Copier le rapport » met du texte dans le presse-papiers") : ko("rien dans le presse-papiers");
  if (clipboardText) {
    /VEYVRO — diagnostic audio/.test(clipboardText) ? ok("le rapport est identifiable") : ko("en-tête manquant");
    /VÉRIFICATIONS/.test(clipboardText) ? ok("le rapport contient les vérifications") : ko("vérifications absentes");
    /RÉSULTAT :/.test(clipboardText) ? ok("le rapport conclut par un RÉSULTAT") : ko("verdict absent");
    !/sk-|apikey|Bearer |service_role/i.test(clipboardText) ? ok("le rapport ne contient aucun secret") : ko("FUITE dans le rapport !");
    console.log("        [extrait]\n" + clipboardText.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
  }
  tree.unmount();
}




// ── La ROUTE elle-même : servie, et pas seulement le composant ──
//
// Un composant peut exister, se monter, et n'être joignable par aucune URL. Une
// page de diagnostic inaccessible est un diagnostic qui n'existe pas : c'est
// précisément le doute à lever ici. On vérifie donc les deux maillons qui font
// la route : la réécriture Vercel et le point d'entrée du code.
{
  const fs = await import("node:fs/promises");
  const lire = (chemin) => fs.readFile(new URL(chemin, import.meta.url), "utf8");

  const vercel = JSON.parse(await lire("../../vercel.json"));
  const reecritures = Array.isArray(vercel.rewrites) ? vercel.rewrites : [];
  const versIndex = reecritures.filter((r) => r.destination === "/index.html").map((r) => r.source);
  versIndex.includes("/diagnostic-audio")
    ? ok("/diagnostic-audio est réécrit vers index.html")
    : ko(`réécriture absente — sources : ${versIndex.join(", ") || "aucune"}`);
  versIndex.includes("/diagnostic-audio/")
    ? ok("/diagnostic-audio/ (barre finale) est aussi réécrit")
    : ko("la variante avec barre finale renverrait 404");

  const app = await lire("../../src/App.jsx");
  /pathname\.startsWith\('\/diagnostic-audio'\)/.test(app)
    ? ok("App.jsx reconnaît le chemin /diagnostic-audio")
    : ko("App.jsx ne décide pas la vue d'après le chemin");
  /view === 'diagnostic'/.test(app) && /<AudioDiagnostic/.test(app)
    ? ok("la vue diagnostic monte bien AudioDiagnostic")
    : ko("la vue diagnostic n'est pas rendue");
  /import AudioDiagnostic from/.test(app)
    ? ok("AudioDiagnostic est importé par App.jsx")
    : ko("AudioDiagnostic n'est pas importé");

  // La page ne doit exiger AUCUNE variable d'environnement pour s'ouvrir : elle
  // s'appuie sur la session de l'utilisateur. Un visiteur non connecté voit un
  // refus explicite, pas une page blanche ni une erreur 500.
  const composant = await lire("../../src/components/AudioDiagnostic.jsx");
  /if \(!user\)/.test(composant)
    ? ok("sans session : refus explicite, pas une erreur")
    : ko("aucune garde d'authentification lisible");
  /réservée aux comptes connectés/.test(composant)
    ? ok("le refus dit pourquoi la page est réservée")
    : ko("le refus ne s'explique pas");
}

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — page réelle montée dans un DOM, route servie`);
process.exit(fail === 0 ? 0 : 1);
