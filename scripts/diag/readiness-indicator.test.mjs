/** Le voyant de configuration doit refléter la route, dans un vrai DOM. */
import { JSDOM } from "jsdom";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://preview.example/" });
globalThis.window = dom.window; globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true }); globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const React = require("react"); const TR = require("react-test-renderer");
globalThis.React = React;

const scenario = { ready: true };
let signedIn = true;
const realFetch = globalThis.fetch;
globalThis.__veyvroClientStub = {
  auth: {
    getSession: async () => ({ data: { session: signedIn ? { access_token: "jeton-test-1234567890", user: { email: "c@v.dev" } } : null } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  },
};
globalThis.fetch = async (url) => {
  if (String(url).includes("supabase-config")) {
    return new Response(JSON.stringify({ url: "https://stub.supabase.test", anonKey: "stub-anon-key" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (String(url).includes("/api/voice-readiness")) {
    return new Response(JSON.stringify({
      voice: {
        apiKey: { present: scenario.ready, name: "VEYVRO_AI_API_KEY", length: scenario.ready ? 51 : 0 },
        baseUrl: { value: "https://api.openai.com/v1", endsWithV1: true },
        ready: scenario.ready, missing: scenario.ready ? [] : ["VEYVRO_AI_API_KEY"],
      },
      lastProviderRejection: scenario.rejection ?? null,
      previewLimiter: {
        projectRef: "jpxiextqorlsfmilctpc",
        table: scenario.limiter ?? "present",
        detail: scenario.limiter === "absent"
          ? "Table preview_usage absente : l'aperçu échouera en 503 limiter_unavailable. Migration à appliquer."
          : "Table preview_usage présente (HTTP 200, 0 ligne lue, aucun crédit consommé).",
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
};

const { default: Page } = await import("../../src/components/AudioDiagnostic.jsx");
const { AuthProvider } = await import("../../src/lib/auth.jsx");
const wrap = (C) => React.createElement(AuthProvider, null, React.createElement(C));
let pass = 0, fail = 0;
const run = async (label, ready, expect) => {
  scenario.ready = ready;
  let tree = null;
  await TR.act(async () => { tree = TR.create(wrap(Page)); });
  await TR.act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  const text = JSON.stringify(tree.toJSON());
  const ok = expect.test(text);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`         config présent ? ${/Fournisseur vocal configuré/.test(text)} · ${text.replace(/\s+/g," ").slice(0, 900)}`);
  ok ? pass++ : fail++;
  TR.act(() => tree.unmount());
};
await run("clé présente → voyant vert avec le nom", true, /VEYVRO_AI_API_KEY présente \(51 caractères\)/);
await run("clé absente → voyant rouge nommant la variable", false, /Manque : VEYVRO_AI_API_KEY/);

// La seconde cause doit apparaître même quand la clé est bonne : c'est le cas
// exact où l'utilisateur croyait que tout était configuré.
scenario.limiter = "absent";
await run(
  "clé bonne + table absente → le limiteur est nommé, pas masqué",
  true,
  /Compteur d'aperçus présent en base[\s\S]*preview_usage absente/,
);
scenario.limiter = "present";

// Le champ refusé doit être lisible SANS accès aux logs Vercel.
scenario.rejection = {
  at: "2026-12-05T22:00:00.000Z",
  status: 400,
  type: "invalid_request_error",
  code: "invalid_value",
  param: "session.delegation.responses.reasoning.effort",
  message: "Invalid value for 'reasoning.effort'",
};
// Le JSX découpe le texte en plusieurs nœuds (« champ : », puis la valeur) :
// la chaîne contiguë n'apparaît donc jamais dans l'arbre. On vérifie les deux
// parties séparément, ce qui est plus strict que de chercher une phrase.
await run(
  "dernier refus → le voyant et le champ fautif sont affichés",
  true,
  /Dernier refus du fournisseur[\s\S]*session\.delegation\.responses\.reasoning\.effort/,
);
scenario.rejection = null;
console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — voyant de configuration réel`);
process.exit(fail === 0 ? 0 : 1);
