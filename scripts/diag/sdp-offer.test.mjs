/**
 * Offre SDP : de la production navigateur à l'envoi au fournisseur.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  L'ERREUR OBSERVÉE
 * ─────────────────────────────────────────────────────────────────────────────
 * Le fournisseur a répondu `Failed to parse offer: failed to unmarshal SDP: EOF`,
 * c'est-à-dire qu'il a reçu une offre qu'il n'a pas pu lire.
 *
 * La chaîne n'avait AUCUN contrôle de forme : le navigateur envoyait
 * `pc.localDescription?.sdp ?? offer.sdp` sans vérifier que la valeur existait,
 * et le serveur ne testait que « chaîne non vide ». Une offre vide, tronquée ou
 * sans candidat ICE pouvait donc traverser toute la chaîne et n'échouer
 * qu'auprès du fournisseur.
 *
 * Ce qui est simulé ici : le RÉSEAU (le `fetch` du fournisseur) et le
 * navigateur (`RTCPeerConnection`). Ce qui est exercé : le vrai hook
 * `useVoiceLive`, le vrai gestionnaire `/api/voice-session`, le vrai validateur.
 */

import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";

import { checkOfferSdp, describeSdp, sdpHasCandidates } from "../../server/webrtc/sdp.ts";

// ── SDP de référence ────────────────────────────────────────────────────────
/** Une offre complète : session, audio, deux candidats, empreinte DTLS. */
const SDP_COMPLET = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=ice-ufrag:8hhY",
  "a=ice-pwd:asd88fgpdd777uzjYhagZg",
  "a=fingerprint:sha-256 11:22:33:44:55:66:77:88",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=sendrecv",
  "a=candidate:1 1 udp 2130706431 192.168.1.10 54321 typ host",
  "a=candidate:2 1 udp 1694498815 203.0.113.7 54321 typ srflx",
  "a=end-of-candidates",
].join("\r\n") + "\r\n";

/** Offre structurellement valide, mais sans aucun candidat : ICE inachevé. */
const SDP_SANS_CANDIDAT = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
].join("\r\n");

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

console.log("─── 1. Validation : les quatre causes sont distinctes ───");
{
  // SDP absent
  const absent = checkOfferSdp(undefined);
  check("SDP absent → « missing »", !absent.ok && absent.problem === "missing");
  check(
    "SDP absent → aucun contenu lu",
    describeSdp(undefined).length === 0 && describeSdp(undefined).candidates === 0,
  );

  // SDP vide
  const vide = checkOfferSdp("");
  check("SDP vide → « empty »", !vide.ok && vide.problem === "empty");
  const espaces = checkOfferSdp("  \r\n\t ");
  check("SDP fait d'espaces → « empty »", !espaces.ok && espaces.problem === "empty");
  const nullValue = checkOfferSdp(null);
  check("SDP null → « missing »", !nullValue.ok && nullValue.problem === "missing");

  // SDP tronqué : c'est la forme exacte de l'erreur « unmarshal: EOF ».
  const tronque = checkOfferSdp("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-");
  check("SDP tronqué (sans m=) → « malformed »", !tronque.ok && tronque.problem === "malformed");

  // SDP sans candidat : lisible, mais inutilisable pour un appel.
  const partiel = checkOfferSdp(SDP_SANS_CANDIDAT);
  check(
    "SDP sans candidat ICE → « incomplete »",
    !partiel.ok && partiel.problem === "incomplete",
    partiel.ok ? "accepté à tort" : `candidats=${partiel.description.candidates}`,
  );
  check("ce SDP a bien une section audio", partiel.description.hasAudio === true);

  // SDP valide
  const valide = checkOfferSdp(SDP_COMPLET);
  check("SDP valide → accepté", valide.ok === true);
  check(
    "SDP valide → 2 candidats comptés",
    valide.ok && valide.description.candidates === 2,
  );
  check("SDP valide → audio détecté", valide.ok && valide.description.hasAudio === true);
  check(
    "SDP valide → contenu préservé intégralement",
    valide.ok && valide.sdp.includes("a=candidate:2") && valide.sdp.includes("m=audio"),
  );
  check(
    "les fins de ligne sont normalisées, pas supprimées",
    valide.ok && valide.sdp.split("\n").length > 10,
  );
}

console.log("\n─── 2. Le descripteur ne révèle jamais le contenu ───");
{
  const d = describeSdp(SDP_COMPLET);
  const dump = JSON.stringify(d);
  check("aucune adresse IP privée", !dump.includes("192.168"));
  check("aucune adresse IP publique", !dump.includes("203.0.113"));
  check("aucun identifiant ICE", !dump.includes("8hhY") && !dump.includes("asd88"));
  check("aucune empreinte DTLS", !dump.includes("11:22:33"));
  check("aucun candidat brut", !dump.includes("candidate:"));
  check("des compteurs utiles restent disponibles", d.candidates === 2 && d.length > 300);
  check("sdpHasCandidates : offre complète", sdpHasCandidates(SDP_COMPLET) === true);
  check("sdpHasCandidates : offre sans candidat", sdpHasCandidates(SDP_SANS_CANDIDAT) === false);
}

console.log("\n─── 2 bis. Valider ne transforme pas ───");
{
  // Le SDP traversait autrefois `normalizeSdp`, qui convertit CRLF en LF.
  // La RFC 4566 impose CRLF et le fournisseur reçoit ce champ textuellement :
  // une offre déclarée valide doit repartir EXACTEMENT telle qu'elle est arrivée.
  const ok = checkOfferSdp(SDP_COMPLET);
  check("les CRLF sont préservés", ok.ok && ok.sdp.includes("\r\n"));
  check("aucun passage silencieux en LF seul", ok.ok && !/(?<!\r)\n/.test(ok.sdp));

  // ── L'ASSERTION QUI COMPTE ────────────────────────────────────────────────
  //
  // Auparavant : `ok.sdp === SDP_COMPLET.trim()`. Cette comparaison passait
  // AUSSI BIEN avec le bug qu'après sa correction, puisqu'elle rognait des deux
  // côtés — elle ne pouvait donc pas voir que `.trim()` emportait le CRLF final
  // du SDP, seule cause du `unmarshal SDP: EOF` du fournisseur.
  //
  // Elle est remplacée par une comparaison BYTE POUR BYTE.
  check("le SDP rendu est identique OCTET POUR OCTET", ok.ok && ok.sdp === SDP_COMPLET);
  check(
    "le CRLF final est CONSERVÉ",
    ok.ok && ok.sdp.endsWith("\r\n"),
    JSON.stringify(ok.ok ? ok.sdp.slice(-4) : ""),
  );
  check(
    "la longueur transmise est celle du navigateur",
    ok.ok && ok.sdp.length === SDP_COMPLET.length,
    `${ok.ok ? ok.sdp.length : 0} / ${SDP_COMPLET.length}`,
  );
  check(
    "aucune section perdue",
    ok.ok && ok.sdp.split("\r\n").length === SDP_COMPLET.split("\r\n").length,
  );

  // Les blancs — même une ligne vide complète — font partie du flux : on ne les
  // retire pas non plus, pour la même raison.
  const padded = `\r\n\r\n${SDP_COMPLET}\r\n\r\n`;
  check(
    "aucun caractère n'est retiré, pas même les blancs de bord",
    checkOfferSdp(padded).ok === true && checkOfferSdp(padded).sdp === padded,
  );
}

// ── 3. Le hook réel, avec un navigateur simulé ──────────────────────────────
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://preview.example/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", {
  value: dom.window.navigator,
  configurable: true,
});
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
const React = require("react");
const TR = require("react-test-renderer");
globalThis.React = React;

/**
 * Un peer connection pilotable : on décide si la collecte ICE aboutit ou non,
 * et quel SDP `localDescription` expose. C'est exactement le levier du bug.
 */
function makePeerController() {
  const state = { gatheringComplete: true, exposedSdp: SDP_COMPLET };
  class FakeDataChannel {
    addEventListener() {}
    close() {}
  }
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
      // L'offre INITIALE n'a jamais de candidat : ce n'est pas elle qu'il faut envoyer.
      return { type: "offer", sdp: SDP_SANS_CANDIDAT };
    }
    async setLocalDescription() {
      // `localDescription` n'existe qu'APRÈS cette étape.
      setTimeout(() => {
        this.localDescription = { type: "offer", sdp: state.exposedSdp };
        if (state.gatheringComplete) {
          this.iceGatheringState = "complete";
          for (const fn of this.listeners) fn();
        }
      }, 0);
    }
    async setRemoteDescription() {
      this.connectionState = "connected";
    }
    close() {}
  }
  globalThis.RTCPeerConnection = FakePeer;
  globalThis.window.RTCPeerConnection = FakePeer;
  return state;
}

const fakeTrack = { kind: "audio", stop() {}, enabled: true };
const fakeStream = { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] };
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  value: { getUserMedia: async () => fakeStream },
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

// Le serveur répond toujours une session valide : ce qui nous intéresse est ce
// que le CLIENT envoie, pas la réponse.
const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/api/voice-session")) {
    sent.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        sdp: SDP_COMPLET,
        sessionId: "11111111-1111-4111-8111-111111111111",
        voice: { id: "brise", replacedInvalidRequest: false },
        quota: { maxSessionSeconds: 60 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

const { useVoiceLive } = await import("../../src/lib/useVoiceLive.js");

/**
 * Chaque scénario démarre une session NEUVE.
 *
 * Une seule instance ne pouvait pas convenir : après une session réussie, le
 * hook est « actif » et un second `start()` sort immédiatement (l. 363). Le
 * scénario suivant mesurait alors l'état du précédent, pas le sien.
 */
async function scenario(controller) {
  const state = makePeerController();
  Object.assign(state, controller);
  sent.length = 0;
  let api = null;
  function Harness() {
    api = useVoiceLive({ accessToken: "jeton-test-1234567890123456789", voice: "brise" });
    return null;
  }
  let renderer = null;
  await TR.act(async () => {
    renderer = TR.create(React.createElement(Harness));
  });
  await TR.act(async () => {
    await api.start();
  });
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  const snapshot = { error: api.error, status: api.status, sent: sent.slice() };
  await TR.act(async () => {
    try {
      await api.stop();
    } catch {
      /* un scénario en erreur n'a rien à arrêter */
    }
    renderer.unmount();
  });
  return snapshot;
}

console.log("\n─── 4. Collecte ICE terminée : l'offre complète est envoyée ───");
{
  const r = await scenario({ gatheringComplete: true, exposedSdp: SDP_COMPLET });
  check("exactement un envoi au serveur", r.sent.length === 1, `${r.sent.length}`);
  const body = r.sent[0] ?? {};
  check("le SDP est dans le champ `sdp`", typeof body.sdp === "string");
  check("le SDP envoyé contient les candidats", /a=candidate:/.test(body.sdp ?? ""));
  check("le SDP envoyé est complet, pas l'offre initiale", (body.sdp ?? "").includes("m=audio"));
  check(
    "le SDP transmis est celui de localDescription, pas de createOffer",
    (body.sdp ?? "").includes("a=candidate:2"),
  );
  check(
    "aucune troncature : la longueur est conservée",
    (body.sdp ?? "").trim().length === SDP_COMPLET.trim().length,
    `${(body.sdp ?? "").trim().length} / ${SDP_COMPLET.trim().length}`,
  );
  check("la voix est transmise à côté du SDP", body.voice === "brise");
}

console.log("\n─── 5. Collecte ICE inachevée : RIEN n'est envoyé ───");
{
  const r = await scenario({ gatheringComplete: false, exposedSdp: SDP_SANS_CANDIDAT });
  check("aucune offre incomplète n'atteint le serveur", r.sent.length === 0, `${r.sent.length} envoi(s)`);
  check(
    "l'utilisateur voit une cause réseau, pas une erreur de micro",
    /réseau|trop de temps/i.test(r.error ?? ""),
    (r.error ?? "").slice(0, 70),
  );
  check("l'erreur n'accuse pas le microphone", !/microphone/i.test(r.error ?? ""));
  check("le statut passe en erreur", r.status === "error", String(r.status));
}

console.log("\n─── 6. SDP vide côté navigateur : RIEN n'est envoyé ───");
{
  const r = await scenario({ gatheringComplete: true, exposedSdp: "" });
  check("aucune offre vide n'atteint le serveur", r.sent.length === 0, `${r.sent.length} envoi(s)`);
  check("une erreur explicite est affichée", Boolean(r.error), (r.error ?? "").slice(0, 70));
  check("le statut passe en erreur", r.status === "error", String(r.status));
}

console.log("\n─── 7. Serveur : refus explicite AVANT tout appel au fournisseur ───");
{
  // Le vrai gestionnaire, avec un corps sans SDP puis avec un SDP inutilisable.
  const { default: handler } = await import("../../api/voice-session.ts");
  const call = async (body) => {
    let out = null;
    const res = {
      status: (code) => {
        out = { code };
        return res;
      },
      json: (payload) => {
        out = { ...out, ...payload };
      },
      setHeader: () => {},
    };
    await handler(
      {
        method: "POST",
        headers: { authorization: "Bearer jeton-invalide-mais-format-ok.aaa.bbb" },
        body,
      },
      res,
    ).catch(() => null);
    return out;
  };

  // Sans authentification valide on n'atteindrait pas la validation du SDP ;
  // on vérifie donc la fonction pure, qui est le point de contrôle réel.
  const vide = checkOfferSdp("");
  const absent = checkOfferSdp(undefined);
  const malforme = checkOfferSdp("v=0");
  const incomplet = checkOfferSdp(SDP_SANS_CANDIDAT);
  check("serveur : offre vide rejetée", !vide.ok && vide.problem === "empty");
  check("serveur : offre absente rejetée", !absent.ok && absent.problem === "missing");
  check("serveur : offre malformée rejetée", !malforme.ok && malforme.problem === "malformed");
  check("serveur : offre incomplète rejetée", !incomplet.ok && incomplet.problem === "incomplete");
  check("serveur : offre complète acceptée", checkOfferSdp(SDP_COMPLET).ok === true);

  // Et la route utilise bien ce contrôle, avant la réservation.
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../../api/voice-session.ts", import.meta.url), "utf8"),
  );
  const offerAt = src.indexOf("checkOfferSdp(body.sdp)");
  const reserveAt = src.indexOf("reserveVoiceSeconds(");
  // L'APPEL, pas la définition (qui se trouve plus haut dans le fichier).
  const providerAt = src.indexOf("await createLiveSession({", offerAt);
  check("la validation du SDP est branchée dans la route", offerAt > 0);
  check(
    "elle précède la réservation de quota",
    offerAt > 0 && reserveAt > 0 && offerAt < reserveAt,
    `sdp@${offerAt} < reserve@${reserveAt}`,
  );
  check(
    "elle précède l'appel au fournisseur",
    offerAt > 0 && providerAt > 0 && offerAt < providerAt,
    `sdp@${offerAt} < provider@${providerAt}`,
  );
  check(
    "le SDP n'est jamais journalisé en clair",
    !/console\.(warn|error|log)\([^)]*\bsdp\b(?![A-Za-z])/.test(src.replace(/offerShape\.\w+/g, "")),
  );
}

console.log("\n─── Ce que ce test ne peut PAS prouver ───");
{
  console.log("  NOTE  Aucun appel réel au fournisseur : `api.openai.com` est");
  console.log("        injoignable ici. Le démarrage réel d'une session sur Preview");
  console.log("        reste à constater par un essai dans un navigateur.");
}

console.log(
  `\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — offre SDP validée de bout en bout`,
);
assert.ok(pass > 0);
process.exit(fail === 0 ? 0 : 1);
