/** Chaque cause serveur doit atteindre l'utilisateur, distinctement. */
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const React = require("react"); const TR = require("react-test-renderer");
globalThis.React = React;
globalThis.window = globalThis;
globalThis.URL.createObjectURL = () => "blob:x"; globalThis.URL.revokeObjectURL = () => {};
globalThis.Audio = class { play(){return Promise.resolve();} pause(){} };
globalThis.RTCPeerConnection = class { constructor(){this.connectionState="new";this.receivers=[];} addTransceiver(){} getReceivers(){return [];} async createOffer(){return {type:"offer",sdp:"O"};} async setLocalDescription(d){this.localDescription=d;} async setRemoteDescription(){} close(){} };
globalThis.MediaRecorder = undefined;

let scenario = null;
globalThis.fetch = async () => new Response(JSON.stringify(scenario.body), { status: scenario.status, headers: {"Content-Type":"application/json"} });

const { useVoicePreview } = await import("../../src/lib/useVoicePreview.js");
let api = null;
const H = () => { api = useVoicePreview({ accessToken: "jeton-123456789012345678" }); return null; };

const CASES = [
  { status: 503, body: { code: "missing_api_key", error: "VEYVRO's AI provider is not configured. Set VEYVRO_AI_API_KEY on the server." }, expect: /API_KEY/ },
  { status: 503, body: { code: "limiter_unavailable", error: "Impossible de vérifier votre solde d'aperçus pour le moment." }, expect: /solde d'aperçus/ },
  { status: 429, body: { code: "preview_daily_limit", error: "Vous avez utilisé vos 40 aperçus du jour." }, expect: /40 aperçus/ },
  { status: 401, body: { code: "auth_required", error: "Sign in to VEYVRO to use the chat." }, expect: /Sign in/ },
  { status: 502, body: { code: "provider_rejected", error: "The voice provider rejected the server's API key." }, expect: /rejected/ },
];

let pass = 0, fail = 0;
for (const c of CASES) {
  scenario = c;
  TR.act(() => { TR.create(React.createElement(H)); });
  await TR.act(async () => { await api.play("brise"); });
  await new Promise((r) => setTimeout(r, 120));
  const shown = api.error ?? "";
  const okCase = c.expect.test(shown) && api.errorCode === c.body.code;
  console.log(`  ${okCase ? "PASS" : "FAIL"}  ${c.body.code.padEnd(22)} → code=${api.errorCode ?? "null"} · « ${shown.slice(0, 52)}… »`);
  okCase ? pass++ : fail++;
}
console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — causes serveur visibles et distinctes`);
process.exit(fail === 0 ? 0 : 1);
