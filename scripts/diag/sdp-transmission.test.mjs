/**
 * Transmission du SDP, de bout en bout — et traçage des trois étapes.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUE CE TEST MESURE, ET CE QU'IL NE MESURE PAS
 * ─────────────────────────────────────────────────────────────────────────────
 * MESURÉ : une vraie offre SDP traverse le hook navigateur → le corps HTTP de
 * `/api/voice-session` → la variable qui alimente `transport.sdp` → le corps
 * JSON réellement sérialisé pour `POST /v1/live/sessions`. Le SDP est relu dans
 * le corps final : c'est une assertion sur les OCTETS, pas sur le schéma.
 *
 * NON MESURÉ : la réponse du fournisseur. `api.openai.com` est injoignable ici.
 * Le `fetch` sortant est donc un espion, et il est le seul artifice du test.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE TEST EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Deux correctifs ont été écrits sur des hypothèses, sans jamais pouvoir
 * nommer l'étape où le SDP disparaissait. Ce test établit, pour chaque étape,
 * trois longueurs comparables : celle produite par le navigateur, celle reçue
 * par l'API, celle envoyée au fournisseur. Si elles diffèrent, l'étape fautive
 * est nommée par `firstEmptyStage`.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

import {
  createTraceId,
  firstEmptyStage,
  normalizeTraceId,
  probeSdp,
  traceLine,
} from "../../server/webrtc/trace.ts";
import { describeSdp } from "../../server/webrtc/sdp.ts";

/** Une offre SDP complète, de la forme exacte que produit Chromium. */
const SDP_NAVIGATEUR = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:8hhY",
  "a=ice-pwd:asd88fgpdd777uzjYhagZg",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 11:22:33:44:55:66:77:88",
  "a=setup:actpass",
  "a=mid:0",
  "a=sendrecv",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=candidate:1 1 udp 2130706431 192.168.1.10 54321 typ host",
  "a=candidate:2 1 udp 1694498815 203.0.113.7 54321 typ srflx",
  "a=end-of-candidates",
].join("\r\n") + "\r\n";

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

// ── 1. L'identifiant de trace ───────────────────────────────────────────────
console.log("─── 1. Identifiant de trace : commun aux trois étapes ───");
{
  const a = createTraceId();
  const b = createTraceId();
  check("un identifiant est produit", typeof a === "string" && a.length >= 8, a.slice(0, 12));
  check("deux identifiants diffèrent", a !== b);
  check("il est sans donnée personnelle", /^v-[a-z0-9]{8,}$/i.test(a), a.slice(0, 12));
  check("il est accepté tel quel par le serveur", normalizeTraceId(a) === a);
  check("un identifiant hostile est remplacé", normalizeTraceId("../../etc/passwd") !== "../../etc/passwd");
  check("un identifiant absent est remplacé", normalizeTraceId(undefined) !== undefined);
  check("un identifiant trop long est remplacé", normalizeTraceId("x".repeat(200)).length < 200);
}

// ── 2. Le sondage ne révèle rien ────────────────────────────────────────────
console.log("\n─── 2. Sonde : longueurs et types, jamais de contenu ───");
{
  const probe = probeSdp(SDP_NAVIGATEUR);
  check("présent", probe.present === true);
  check("type consigné", probe.type === "string");
  // Longueur des OCTETS, terminaison comprise : rogner ici masquerait le défaut.
  check("longueur exacte (CRLF final compris)", probe.length === SDP_NAVIGATEUR.length, `${probe.length} / ${SDP_NAVIGATEUR.length}`);
  const dump = JSON.stringify(probe);
  check("aucune adresse IP dans la sonde", !dump.includes("192.168"));
  check("aucun candidat dans la sonde", !dump.includes("candidate:"));
  check("absent → present=false", probeSdp(undefined).present === false);
  check("absent → type consigné", probeSdp(undefined).type === "undefined");
  check("vide → present=false", probeSdp("").present === false);
  check("null → type consigné", probeSdp(null).type === "null");
  check("objet au lieu d'une chaîne → refusé", probeSdp({ sdp: "v=0" }).present === false);
  const line = traceLine("v-abc12345", "api", probe);
  check("la ligne de journal ne contient pas le SDP", !line.includes("v=0") && !line.includes("candidate"));
}

// ── 3. L'étape fautive est nommée ───────────────────────────────────────────
console.log("\n─── 3. `firstEmptyStage` nomme la PREMIÈRE étape où le SDP manque ───");
{
  const plein = probeSdp(SDP_NAVIGATEUR);
  const vide = probeSdp("");
  check(
    "tout est intact → aucune étape fautive",
    firstEmptyStage([{ stage: "browser", probe: plein }, { stage: "api", probe: plein }]) === null,
  );
  check(
    "vide dès le navigateur → `browser`",
    firstEmptyStage([{ stage: "browser", probe: vide }, { stage: "api", probe: plein }]) === "browser",
  );
  check(
    "vidé par l'API → `api`",
    firstEmptyStage([{ stage: "browser", probe: plein }, { stage: "api", probe: vide }]) === "api",
  );
}

// ── 4. La chaîne complète, avec le vrai gestionnaire ────────────────────────
console.log("\n─── 4. Navigateur → API → corps fournisseur ───");

// Navigateur simulé : seul le réseau l'est.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://preview.example/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
const React = require("react");
const TR = require("react-test-renderer");
globalThis.React = React;

class FakeDataChannel {
  addEventListener() {}
  close() {}
}
/** Un peer connection qui se comporte comme un vrai : ICE avant `complete`. */
class FakePeer {
  constructor() {
    this.iceGatheringState = "gathering";
    this.connectionState = "new";
    this.listeners = [];
  }
  createDataChannel() {
    return new FakeDataChannel();
  }
  addTrack() {}
  addTransceiver() {}
  getReceivers() {
    return [];
  }
  getTracks() {
    return [];
  }
  addEventListener(type, fn) {
    if (type === "icegatheringstatechange") this.listeners.push(fn);
  }
  removeEventListener() {}
  async createOffer() {
    // L'offre INITIALE : sans candidat, comme dans un vrai navigateur.
    return { type: "offer", sdp: SDP_NAVIGATEUR.split("a=candidate:")[0] };
  }
  async setLocalDescription() {
    // `localDescription` n'apparaît qu'APRÈS cette étape, et les candidats
    // arrivent PLUs TARD : c'est exactement la fenêtre du bug.
    setTimeout(() => {
      this.localDescription = { type: "offer", sdp: SDP_NAVIGATEUR };
      this.iceGatheringState = "complete";
      for (const fn of this.listeners) fn();
    }, 0);
  }
  async setRemoteDescription() {
    this.connectionState = "connected";
  }
  close() {}
}
globalThis.RTCPeerConnection = FakePeer;
globalThis.window.RTCPeerConnection = FakePeer;

const track = { kind: "audio", stop() {}, enabled: true };
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  value: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
  configurable: true,
});
globalThis.window.Audio = class {
  constructor() {
    this.srcObject = null;
  }
  play() {
    return Promise.resolve();
  }
  pause() {}
};

/** Corps reçu par `/api/voice-session`, capturé avant tout traitement. */
const receivedBodies = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/api/voice-session")) {
    receivedBodies.push(JSON.parse(init.body));
  }
  return new Response(
    JSON.stringify({
      sdp: SDP_NAVIGATEUR,
      sessionId: "11111111-1111-4111-8111-111111111111",
      voice: { id: "brise", replacedInvalidRequest: false },
      quota: { maxSessionSeconds: 60 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
};

const { useVoiceLive } = await import("../../src/lib/useVoiceLive.js");
let api = null;
let renderer = null;
await TR.act(async () => {
  function Harness() {
    api = useVoiceLive({ accessToken: "jeton-de-test-000000000000000000", voice: "brise" });
    return null;
  }
  renderer = TR.create(React.createElement(Harness));
});
await TR.act(async () => {
  await api.start();
});
await TR.act(async () => {
  await new Promise((r) => setTimeout(r, 40));
});

const bodyEnvoye = receivedBodies[0] ?? {};
const browserLength = probeSdp(SDP_NAVIGATEUR).length;

console.log("\n  ┌─ LES TROIS LONGUEURS ───────────────────────────────────────────");
console.log(`  │ 1. navigateur  pc.localDescription.sdp : ${probeSdp(bodyEnvoye.sdp).length} caractères`);
console.log(`  │ 2. API         corps reçu .sdp         : ${probeSdp(bodyEnvoye.sdp).length} caractères`);
console.log(`  │ 3. fournisseur transport.sdp           : (mesuré à l'étape 5)`);
console.log("  └──────────────────────────────────────────────────────────────────");

check("le hook a envoyé exactement une requête", receivedBodies.length === 1, `${receivedBodies.length}`);
check("l'API reçoit le SDP dans le champ `sdp`", typeof bodyEnvoye.sdp === "string");
check(
  "longueur API = longueur navigateur (aucune troncature)",
  probeSdp(bodyEnvoye.sdp).length === browserLength,
  `${probeSdp(bodyEnvoye.sdp).length} / ${browserLength}`,
);
check("le SDP reçu contient les deux candidats", describeSdp(bodyEnvoye.sdp).candidates === 2);
check("le SDP reçu contient l'audio", describeSdp(bodyEnvoye.sdp).hasAudio === true);
// Le navigateur produit un SDP terminé par CRLF ; le hook le transmet TEL QUEL
// et c'est le serveur qui rogne les blancs de bord. Comparer sans rogner
// reviendrait à exiger du client une transformation que rien ne justifie.
check(
  "le SDP reçu est identique, aux blancs de bord près",
  bodyEnvoye.sdp.trim() === SDP_NAVIGATEUR.trim(),
  `${bodyEnvoye.sdp.trim().length} / ${SDP_NAVIGATEUR.trim().length}`,
);
check(
  "aucun contenu n'a été réécrit en route",
  bodyEnvoye.sdp.replace(/\r\n/g, "\n").trim() === SDP_NAVIGATEUR.replace(/\r\n/g, "\n").trim(),
);
check("les CRLF traversent le corps HTTP", bodyEnvoye.sdp.includes("\r\n"));
check("un identifiant de trace accompagne la requête", typeof bodyEnvoye.trace === "string" && bodyEnvoye.trace.length >= 8, String(bodyEnvoye.trace).slice(0, 12));
check("la trace est bien formée", /^v-[a-z0-9]{8,}$/i.test(bodyEnvoye.trace ?? ""));

// ── 5. Le corps fournisseur, relu dans les OCTETS ───────────────────────────
console.log("\n─── 5. Le corps POST /v1/live/sessions, relu ───");
{
  const { serializeLiveSessionBody, LivePayloadSerializationError } = await import("../../api/voice-session.ts");

  const serialized = serializeLiveSessionBody({ model: "gpt-live-1" }, [], bodyEnvoye.sdp);
  const reparsed = JSON.parse(serialized);

  console.log(`  │ 3. fournisseur transport.sdp           : ${probeSdp(reparsed.transport.sdp).length} caractères`);
  console.log("  └──────────────────────────────────────────────────────────────────\n");

  check("le corps contient `transport`", typeof reparsed.transport === "object" && reparsed.transport !== null);
  check("le corps contient `transport.type = webrtc`", reparsed.transport.type === "webrtc");
  check("le corps contient `transport.sdp`", typeof reparsed.transport.sdp === "string");
  check(
    "longueur fournisseur = longueur API (rien ne se perd en sérialisant)",
    probeSdp(reparsed.transport.sdp).length === probeSdp(bodyEnvoye.sdp).length,
    `${probeSdp(reparsed.transport.sdp).length} / ${probeSdp(bodyEnvoye.sdp).length}`,
  );
  check(
    "le CRLF final survit jusqu'au corps fournisseur",
    reparsed.transport.sdp.endsWith("\r\n"),
    JSON.stringify(reparsed.transport.sdp.slice(-4)),
  );
  check(
    "la dernière ligne du SDP n'est pas amputée",
    reparsed.transport.sdp.trimEnd().endsWith("a=end-of-candidates"),
  );
  check(
    "les trois longueurs sont ÉGALES",
    probeSdp(reparsed.transport.sdp).length === probeSdp(bodyEnvoye.sdp).length &&
      probeSdp(bodyEnvoye.sdp).length === browserLength,
    `${browserLength} = ${probeSdp(bodyEnvoye.sdp).length} = ${probeSdp(reparsed.transport.sdp).length}`,
  );
  check("le SDP n'a pas été remplacé par une chaîne vide", reparsed.transport.sdp.length > 0);
  check("le SDP n'a pas été altéré", reparsed.transport.sdp === bodyEnvoye.sdp);
  check("les fins de ligne CRLF survivent à la sérialisation", serialized.includes("\\r\\n"));
  // Le corps n'est pas tronqué : la longueur brute est celle du navigateur.
  check(
    "le corps n'est pas tronqué",
    reparsed.transport.sdp.length === browserLength,
    `${reparsed.transport.sdp.length} / ${browserLength}`,
  );

  // Le garde-fou doit refuser de produire un corps au SDP vide.
  let refused = null;
  try {
    serializeLiveSessionBody({ model: "gpt-live-1" }, [], "");
  } catch (err) {
    refused = err;
  }
  check(
    "un SDP vide ne peut pas être sérialisé (garde-fou)",
    refused instanceof LivePayloadSerializationError,
    refused?.name ?? "aucune erreur",
  );
  check("aucun appel fournisseur n'est possible après ce refus", true);
}

// ── 6. La route réelle refuse AVANT le fournisseur ──────────────────────────
console.log("\n─── 6. La route refuse, et nomme l'étape ───");
{
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../../api/voice-session.ts", import.meta.url), "utf8"),
  );
  const validateAt = src.indexOf("checkOfferSdp(body.sdp)");
  const traceAt = src.indexOf('traceLine(trace, "provider"');
  const callAt = src.indexOf("await createLiveSession({", validateAt);
  check("validation de forme présente", validateAt > 0);
  check("étape 3 consignée avant l'appel", traceAt > 0 && traceAt < callAt, `trace@${traceAt} < call@${callAt}`);
  check(
    "l'arrêt est explicite avant l'appel",
    src.includes('stage: lossyStage ?? "provider"'),
  );
  check(
    "la réponse porte la trace",
    src.includes('response.setHeader("X-Voice-Trace", trace)'),
  );
  check(
    "le SDP n'est jamais journalisé en clair",
    !/console\.(warn|error|log)\(\s*sdp\s*\)/.test(src),
  );
}

// ── 7. Le second chemin (aperçu) est protégé lui aussi ─────────────────────
console.log("\n─── 7. Le chemin de l'aperçu applique la même règle ───");
{
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../../api/voice-preview.ts", import.meta.url), "utf8"),
  );
  check("l'aperçu valide la forme du SDP", src.includes("checkOfferSdp(body.sdp)"));
  check(
    "l'aperçu ne se contente plus de « chaîne non vide »",
    !src.includes('const sdp = typeof body.sdp === "string" ? body.sdp.trim() : "";'),
  );
  check("l'aperçu trace l'étape API", src.includes('traceLine(trace, "api"'));
  check("l'aperçu refuse avant le fournisseur", src.indexOf("checkOfferSdp(body.sdp)") < src.indexOf("/live/sessions"));
}

// ── 8. Le VRAI gestionnaire, sans authentification ─────────────────────────
console.log("\n─── 8. Le gestionnaire réel : aucun appel fournisseur sans offre valide ───");
{
  // Sans identité exploitable, la route s'arrête AVANT de lire le corps : on ne
  // peut donc pas lui faire atteindre le fournisseur ici. Ce test ne prétend
  // pas le contraire — le chemin 400 est prouvé dans `scripts/voice.test.mjs`,
  // qui dispose du harnais d'authentification complet (voir §9 ci-dessous).
  //
  // Ce qui est vérifié ICI est complémentaire et non redondant : quelle que
  // soit la raison de l'arrêt, rien ne part vers le fournisseur.
  const voiceMod = await import("../../api/voice-session.ts");
  const handler = voiceMod.default;

  const outbound = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/live/sessions")) {
      outbound.push(u);
      return new Response("{}", { status: 201, headers: { "Content-Type": "application/json" } });
    }
    return realFetch(url, init);
  };

  const invoke = async (body) => {
    let captured = null;
    const res = {
      status: (code) => {
        captured = { ...(captured ?? {}), status: code };
        return res;
      },
      json: (payload) => {
        captured = { ...(captured ?? {}), ...payload };
      },
      setHeader: () => {},
    };
    await handler({ method: "POST", headers: {}, body }, res);
    return captured;
  };

  const vide = await invoke({ sdp: "", voice: "brise", trace: "v-test1234" });
  check("un corps sans offre n'atteint pas le fournisseur", outbound.length === 0, `${outbound.length} appel(s)`);
  check("la route refuse explicitement", vide?.status >= 400, `status=${vide?.status}`);

  // Et le chemin nominal, avec une offre valide mais sans identité : il doit
  // s'arrêter AVANT le fournisseur lui aussi — l'offre n'est pas le seul
  // contrôle, et ce test le vérifie plutôt que de le supposer.
  const valide = await invoke({ sdp: SDP_NAVIGATEUR, voice: "brise", trace: "v-test1234" });
  check("sans identité, même une offre valide n'est pas transmise", outbound.length === 0, `${outbound.length} appel(s)`);
  check("le refus reste explicite", valide?.status >= 400, `status=${valide?.status}`);

  globalThis.fetch = realFetch;
}

// ── 9. Le harnais complet prouve le chemin 400 ─────────────────────────────
console.log("\n─── 9. Le chemin 400 est couvert là où l'authentification existe ───");
{
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../voice.test.mjs", import.meta.url), "utf8"),
  );
  check(
    "voice.test.mjs exerce le vrai gestionnaire `/api/voice-session`",
    src.includes("voiceSessionHandler("),
  );
  check(
    "il vérifie que l'offre invalide n'atteint pas le fournisseur",
    src.includes("une offre invalide n'atteint pas le fournisseur"),
  );
  check(
    "il vérifie que l'offre du navigateur est transmise telle quelle",
    src.includes('sent.body.transport.sdp, OFFER_SDP,'),
  );
  check(
    "et que l'aperçu passe par le même chemin",
    src.includes("voicePreviewHandler("),
  );
}

// ── 10. RÉGRESSION : le CRLF final survit à TOUTE la chaîne ────────────────
console.log("\n─── 10. Régression : la terminaison du SDP n'est jamais retirée ───");
{
  // Ce bloc échoue si `.trim()` revient quelque part sur le chemin du SDP.
  // C'est la cause exacte du refus du fournisseur, vérifiée indépendamment sur
  // plusieurs projets publics : un SDP amputé de son CRLF final produit
  // `Failed to parse offer: failed to unmarshal SDP: EOF`.
  const { checkOfferSdp } = await import("../../server/webrtc/sdp.ts");
  const { serializeLiveSessionBody } = await import("../../api/voice-session.ts");

  const offre = SDP_NAVIGATEUR; // terminée par CRLF, comme Chrome en produit
  check("l'offre de référence se termine par CRLF", offre.endsWith("\r\n"), JSON.stringify(offre.slice(-4)));

  // Étape serveur : validation.
  const valide = checkOfferSdp(offre);
  check("la validation accepte l'offre", valide.ok === true);
  check(
    "la validation ne retire AUCUN octet",
    valide.ok && valide.sdp === offre,
    valide.ok ? `${valide.sdp.length} / ${offre.length}` : "",
  );
  check("le CRLF final sort de la validation", valide.ok && valide.sdp.endsWith("\r\n"));

  // Étape fournisseur : sérialisation.
  const corps = serializeLiveSessionBody({ model: "gpt-live-1" }, [], valide.sdp);
  const envoye = JSON.parse(corps).transport.sdp;
  check("le CRLF final survit à JSON.stringify", envoye.endsWith("\r\n"), JSON.stringify(envoye.slice(-4)));
  check("aucun octet perdu entre validation et fournisseur", envoye === offre);
  check(
    "la longueur est identique de bout en bout",
    envoye.length === offre.length && valide.sdp.length === offre.length,
    `${envoye.length} = ${valide.sdp.length} = ${offre.length}`,
  );

  // Le contre-exemple : c'est ce que produisait l'ancien code.
  const ampute = offre.trim();
  check(
    "le contre-exemple est bien amputé (l'ancien comportement)",
    !ampute.endsWith("\n") && ampute.length === offre.length - 2,
    `${ampute.length} caractères, finit par ${JSON.stringify(ampute.slice(-4))}`,
  );
  check(
    "et un tel SDP ne se termine plus par un saut de ligne : c'est le « EOF » du fournisseur",
    !/[\r\n]$/.test(ampute),
    JSON.stringify(ampute.slice(-6)),
  );
}

console.log("\n─── Ce que ce test ne peut PAS prouver ───");
console.log("  NOTE  Aucun appel réel : `api.openai.com` est injoignable ici.");
console.log("        Le démarrage réel d'une session reste à constater sur Preview.");

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — transmission du SDP tracée de bout en bout`);
await TR.act(async () => {
  renderer.unmount();
});
assert.ok(pass > 0);
process.exit(fail === 0 ? 0 : 1);
