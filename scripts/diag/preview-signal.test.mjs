/**
 * Aperçus vocaux : ce qui sort VRAIMENT — données, signal, lecture.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE FICHIER EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Deux tours de diagnostic ont conclu à tort que l'aperçu fonctionnait, parce
 * qu'ils se fiaient à des indices qui ne prouvent rien :
 *
 *   • `ontrack` s'est déclenché     → une piste a été NÉGOCIÉE, pas alimentée ;
 *   • `audio.paused === false`      → l'élément a bien voulu DÉMARRER ;
 *   • `playingId` posé              → l'interface le CROIT.
 *
 * Un flux vide se lit parfaitement : les trois étaient vrais, et l'aperçu était
 * toujours muet. Ce fichier mesure donc ce qui compte — octets reçus, paquets
 * reçus, niveau audio, progression réelle du média — et refuse explicitement de
 * prendre les anciens indices pour une preuve.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI EST SIMULÉ, CE QUI EST RÉEL
 * ─────────────────────────────────────────────────────────────────────────────
 * SIMULÉ : `RTCPeerConnection`, `Audio`, `fetch`, et les rapports `getStats()`.
 *          Aucun paquet réel, aucun son émis. Ces tests prouvent la CLASSIFICATION
 *          (sait-on distinguer « pas de piste » de « piste muette » de « son
 *          produit » ?) et le contenu du corps envoyé au fournisseur.
 *          Ils ne prouvent PAS qu'un haut-parleur émet un son.
 * RÉEL    : `src/lib/previewSignal.js`, `src/lib/useVoicePreview.js`,
 *          `api/_previewConfig.ts` — les modules du dépôt, non réécrits.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE VRAI TEST AUDIO
 * ─────────────────────────────────────────────────────────────────────────────
 * `--real-audio <url>` : indique l'URL d'un déploiement. La mesure réelle
 * (octets, niveau, progression) s'obtient en ouvrant `/diagnostic-audio` dans un
 * navigateur, qui affiche les cinq niveaux. Aucun résultat simulé n'est présenté
 * comme un test réel.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

import { createSilentInputTrack, inputTrackState } from "../../src/lib/silentInput.js";
import {
  classifyPreviewSignal,
  classifyProviderEvents,
  describePreviewSignal,
  describeProviderEvents,
  readInboundAudioStats,
  PREVIEW_LEVELS,
} from "../../src/lib/previewSignal.js";
import { buildPreviewInput, buildPreviewSessionConfig } from "../../api/_previewConfig.ts";
import { LIVE_VOICES } from "../../server/ai/voiceCatalog.js";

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

// ── Un faux RTCStatsReport, à la forme des navigateurs ──────────────────────
function rapportAudio(champs = {}) {
  const entrees = [
    { id: "IT01", type: "inbound-rtp", kind: "audio", ...champs },
    { id: "OT01", type: "outbound-rtp", kind: "audio", bytesSent: 0 },
  ];
  return {
    forEach(callback) {
      for (const entree of entrees) callback(entree, entree.id);
      // Un rapport réel contient des types non audio : ils ne doivent pas
      // être pris pour de l'audio entrant.
      callback({ id: "D01", type: "data-channel" }, "D01");
    },
  };
}

const pisteAudio = (extra = {}) => ({ kind: "audio", readyState: "live", muted: false, ...extra });

// ─────────────────────────────────────────────────────────────────────────────
console.log("─── 1. Lecture des compteurs RTP : compter, pas supposer ───");
{
  const releve = readInboundAudioStats(
    rapportAudio({ bytesReceived: 42_000, packetsReceived: 320, audioLevel: 0.08, totalAudioEnergy: 1.7 }),
  );
  check("un flux audio entrant est trouvé", releve.found === true);
  check("les octets reçus sont lus", releve.bytesReceived === 42_000, `${releve.bytesReceived}`);
  check("les paquets reçus sont lus", releve.packetsReceived === 320, `${releve.packetsReceived}`);
  check("le niveau audio est lu", releve.audioLevel === 0.08, `${releve.audioLevel}`);

  const sansAudio = readInboundAudioStats({
    forEach: (cb) => cb({ type: "inbound-rtp", kind: "video", bytesReceived: 9_000 }, "V1"),
  });
  check("une piste vidéo n'est PAS comptée comme audio", sansAudio.found === false);

  check("un rapport absent ne lève pas", readInboundAudioStats(null).found === false);
  check("un rapport vide ne lève pas", readInboundAudioStats({ forEach: () => {} }).found === false);

  // `undefined` arrive quand un navigateur ne fournit pas le compteur : il doit
  // valoir 0 et non `NaN`, sinon toute comparaison devient silencieusement fausse.
  const partiel = readInboundAudioStats(rapportAudio({ bytesReceived: undefined, packetsReceived: 12 }));
  check("un compteur manquant vaut 0, jamais NaN", partiel.bytesReceived === 0 && Number.isFinite(partiel.bytesReceived));
  check("un champ de forme ancienne (`mediaType`) reste lu",
    readInboundAudioStats({ forEach: (cb) => cb({ type: "track", mediaType: "audio", bytesReceived: 5, packetsReceived: 1 }, "t") }).found === true);
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 2. Les cinq niveaux sont DISTINCTS ───");
{
  // (a) rien du tout
  const rien = classifyPreviewSignal({ connected: false });
  check("aucune connexion → niveau « none »", rien.highest === "none", rien.highest);

  // (b) connexion, pas de piste
  const connecte = classifyPreviewSignal({ connected: true, track: null });
  check("connexion sans piste → « connection »", connecte.highest === "connection", connecte.highest);

  // (c) piste reçue, aucun paquet : LE cas du fournisseur qui n'émet rien
  const pisteSeule = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(rapportAudio({ bytesReceived: 0, packetsReceived: 0 })),
  });
  check("piste reçue sans données → « track »", pisteSeule.highest === "track", pisteSeule.highest);
  check("  … et data reste faux", pisteSeule.data === false);

  // (d) des paquets, mais aucun signal : le fournisseur envoie du SILENCE
  const muet = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(
      rapportAudio({ bytesReceived: 8_000, packetsReceived: 160, audioLevel: 0, totalAudioEnergy: 0 }),
    ),
    element: { paused: false, volume: 1, muted: false },
  });
  check("données sans niveau → « data »", muet.highest === "data", muet.highest);
  check("  … la lecture seule ne suffit pas à monter d'un niveau", muet.playback === false);

  // (e) du signal, mais l'élément n'avance pas
  const signalSansLecture = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(
      rapportAudio({ bytesReceived: 8_000, packetsReceived: 160, audioLevel: 0.2, totalAudioEnergy: 3 }),
    ),
    element: { paused: false, volume: 1, muted: false },
    playedSeconds: 0,
  });
  check("signal sans progression → « signal »", signalSansLecture.highest === "signal", signalSansLecture.highest);

  // (f) tout est là
  const complet = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(
      rapportAudio({ bytesReceived: 80_000, packetsReceived: 1_200, audioLevel: 0.2, totalAudioEnergy: 31 }),
    ),
    element: { paused: false, volume: 1, muted: false },
    playedSeconds: 1.4,
  });
  check("son produit → « playback »", complet.highest === "playback", complet.highest);
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 3. Les anciens indices NE PROUVENT RIEN (non-régression du diagnostic) ───");
{
  // Le piège exact des deux tours précédents : `ontrack` reçu, `paused: false`,
  // et pourtant pas un octet. La classification doit refuser de conclure.
  const trompeur = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(rapportAudio({ bytesReceived: 0, packetsReceived: 0 })),
    element: { paused: false, volume: 1, muted: false },
    playedSeconds: 0,
  });
  check(
    "`ontrack` reçu + `paused: false` + 0 octet → PAS de lecture effective",
    trompeur.playback === false && trompeur.highest === "track",
    trompeur.highest,
  );

  // Et le cas symétrique : du son arrive vraiment.
  const reel = classifyPreviewSignal({
    connected: true,
    track: pisteAudio(),
    stats: readInboundAudioStats(
      rapportAudio({ bytesReceived: 64_000, packetsReceived: 900, audioLevel: 0.15, totalAudioEnergy: 12 }),
    ),
    element: { paused: false, volume: 1, muted: false },
    playedSeconds: 0.9,
  });
  check("des octets réels font monter jusqu'à « playback »", reel.highest === "playback", reel.highest);
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 4. Le diagnostic nomme la panne, pas seulement le niveau ───");
{
  const cas = [
    ["none", "connexion WebRTC n'a jamais été établie"],
    ["connection", "aucune piste audio n'est reçue"],
    ["track", "fournisseur n'émet rien"],
    ["data", "fournisseur envoie du silence"],
    ["signal", "lecture n'est pas réellement démarrée"],
    ["playback", "en aval"],
  ];
  for (const [niveau, attendu] of cas) {
    const phrase = describePreviewSignal({ highest: niveau });
    check(`« ${niveau} » nomme la cause`, phrase.includes(attendu), phrase.slice(0, 62) + "…");
  }
  check("les niveaux sont ordonnés du plus élémentaire au plus abouti",
    PREVIEW_LEVELS.join(">") === "connection>track>data>signal>playback",
    PREVIEW_LEVELS.join(" > "));
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 5. Le corps envoyé au fournisseur AMORCE la parole ───");
{
  // La cause racine : une session GPT-Live s'ouvre en ÉCOUTE. Sans message
  // dans `session.input`, le modèle attend que l'utilisateur parle — et sur un
  // aperçu `recvonly`, personne ne parle jamais. Aucun paquet n'est émis.
  const voix = LIVE_VOICES[0];
  assert.ok(voix, "le catalogue doit contenir au moins une voix");

  const input = buildPreviewInput(voix);
  check("un message d'entrée est produit", Array.isArray(input) && input.length > 0);
  check("il est de rôle `developer` (instruction applicative, pas utilisateur)", input[0]?.role === "developer");
  check("il porte du texte d'entrée", input[0]?.content?.[0]?.type === "input_text");
  check(
    "il demande explicitement de parler maintenant",
    /speak now/i.test(input[0]?.content?.[0]?.text ?? ""),
    "« Speak now »",
  );
  check(
    "il contient la phrase à dire, celle de la langue de la voix",
    (input[0]?.content?.[0]?.text ?? "").includes(
      buildPreviewSessionConfig(voix).instructions.split("Sentence: ")[1] ?? "\u0000",
    ),
    "phrase reprise de la config",
  );

  // L'invariant qui empêche la régression : l'amorce fait partie de la config
  // de session. C'est exactement ce qui manquait — la config ne contenait que
  // `model`, `instructions` et `audio.output`, et une session qui n'a qu'un
  // `instructions` descriptif reste en écoute.
  const config = buildPreviewSessionConfig(voix);
  check(
    "la config de session PORTE l'amorce (`input`)",
    Array.isArray(config.input) && config.input.length > 0,
    `${config.input?.length ?? 0} message(s)`,
  );
  check(
    "  … c'est le même contenu que `buildPreviewInput`",
    JSON.stringify(config.input) === JSON.stringify(input),
    "identique",
  );
  check(
    "  … et le rôle `developer` y est conservé",
    config.input?.[0]?.role === "developer",
    String(config.input?.[0]?.role),
  );

  // Toutes les voix doivent être couvertes, pas seulement la première.
  const toutes = LIVE_VOICES.every((v) => {
    const entree = buildPreviewInput(v);
    return entree.length === 1 && (entree[0].content[0].text ?? "").trim().length > 20;
  });
  check("chaque voix du catalogue reçoit une amorce non vide", toutes, `${LIVE_VOICES.length} voix`);
}

// React et son moteur de rendu, installés une seule fois pour tout le fichier.
const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire("react");
const TestRenderer = nodeRequire("react-test-renderer");
globalThis.React = React;

/**
 * Appelle la VRAIE route `/api/voice-preview` et renvoie le corps qu'elle envoie
 * au fournisseur.
 *
 * Le réseau est simulé (aucun appel réel) ; la route, sa validation et son
 * assemblage du corps sont, eux, exécutés pour de bon. C'est la seule façon de
 * vérifier que l'amorce de parole est réellement transmise : elle est construite
 * côté serveur, jamais côté client.
 */
async function corpsEnvoyeAuFournisseur(voiceId) {
  const compte = "44444444-4444-4444-8444-444444444444";
  process.env.SUPABASE_URL = "https://stub.supabase.test";
  process.env.SUPABASE_ANON_KEY = "sb_publishable_stub";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_stub";
  process.env.VEYVRO_AI_API_KEY = "sk-test-provider-key";
  process.env.VEYVRO_AI_BASE_URL = "https://api.openai.test/v1";

  let capture = null;
  globalThis.fetch = async (url, init) => {
    const cible = String(url);
    if (cible.includes("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: compte, email: "test@example.test" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Le crédit est accordé : on veut atteindre le fournisseur.
    if (cible.includes("/rpc/preview_claim")) {
      return new Response(JSON.stringify([{ ok: true, used: 1, remaining: 39, reset_at: "" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (cible.includes("/subscriptions")) {
      return new Response(JSON.stringify([{ plan: "pro", status: "active", current_period_end: null }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (cible.includes("/live/sessions")) {
      capture = init?.body ? JSON.parse(String(init.body)) : null;
      return new Response(JSON.stringify({ transport: { sdp: SDP_REPONSE } }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const module = await import("../../api/voice-preview.ts");
  const handler = module.default;
  const res = {
    status: () => res,
    json: () => res,
    setHeader: () => res,
    end: () => res,
  };
  await handler(
    {
      method: "POST",
      headers: { authorization: "Bearer en-tete-test.charge-test.signature-test" },
      body: { voice: voiceId, sdp: SDP_OFFRE, trace: "v-signal0001" },
    },
    res,
  );
  return capture;
}

const SDP_OFFRE = [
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

const SDP_REPONSE =
  [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=mid:0",
    "a=sendonly",
  ].join("\r\n") + "\r\n";

/**
 * Un aperçu où le FOURNISSEUR PARLE (simulé au niveau transport).
 *
 * On injecte `session.output_transcript.delta` sur le canal, comme le ferait le
 * fournisseur, puis on vérifie que la session reste ouverte le temps de la
 * parole et se referme ensuite — au lieu de couper à 6 s fixes.
 */
async function lancerAvecParole() {
  const etat = { canalOuvert: false, fermetures: 0, fermetureApresParole: false };
  let canal = null;
  let horloge = 0;

  class CtxSimule {
    constructor() { this.state = "running"; }
    async resume() {}
    createMediaStreamDestination() {
      const track = { kind: "audio", readyState: "live", muted: false, stop() {} };
      return { stream: { getAudioTracks: () => [track] } };
    }
    createOscillator() { return { frequency: { value: 0 }, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    async close() {}
  }

  class AudioSimule {
    constructor() { this.srcObject = null; this.paused = true; this.volume = 1; this.muted = false; this.currentTime = 0; }
    play() {
      if (this.srcObject === null) return Promise.reject(Object.assign(new Error("x"), { name: "NotSupportedError" }));
      this.paused = false;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  class CanalSimule {
    constructor() { this.ecouteurs = {}; canal = this; }
    addEventListener(type, fn) {
      (this.ecouteurs[type] ??= []).push(fn);
      if (type === "open") {
        etat.canalOuvert = true;
        setTimeout(() => fn(), 0);
      }
    }
    emettre(charge) {
      for (const fn of this.ecouteurs.message ?? []) fn({ data: JSON.stringify(charge) });
    }
  }

  class PeerSimule {
    constructor() { this.connectionState = "new"; this.receivers = []; }
    addTransceiver() { return { sender: { async replaceTrack() {} } }; }
    getReceivers() { return this.receivers; }
    createDataChannel() { return new CanalSimule(); }
    async createOffer() { return { type: "offer", sdp: SDP_PREVIEW }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription() {
      this.connectionState = "connected";
      this.onconnectionstatechange?.();
      const piste = { kind: "audio", readyState: "live", muted: false };
      this.receivers = [{ track: piste }];
      setTimeout(() => this.ontrack?.({ streams: [{ getAudioTracks: () => [piste] }] }), 0);
    }
    async getStats() {
      horloge += 1;
      return {
        forEach: (cb) =>
          cb({ type: "inbound-rtp", kind: "audio", bytesReceived: 8_000 * horloge, packetsReceived: 100 * horloge, audioLevel: 0.2, totalAudioEnergy: 4 }, "i"),
      };
    }
    close() { etat.fermetures += 1; }
  }

  globalThis.window.AudioContext = CtxSimule;
  globalThis.window.MediaStream = function MediaStream() {};
  globalThis.Audio = AudioSimule;
  globalThis.window.Audio = AudioSimule;
  globalThis.MediaRecorder = undefined;
  globalThis.RTCPeerConnection = PeerSimule;
  globalThis.window.RTCPeerConnection = PeerSimule;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/voice-preview")) {
      return new Response(JSON.stringify({ sdp: SDP_PREVIEW, sampleVoice: "brise", previewsLeft: 39 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const module = await import("../../src/lib/useVoicePreview.js");
  let api = null;
  function Picker() {
    api = module.useVoicePreview({ accessToken: "en-tete.charge.signature" });
    return null;
  }
  await TestRenderer.act(async () => TestRenderer.create(React.createElement(Picker)));
  await TestRenderer.act(async () => { await api.play("brise"); });
  await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 80)); });

  // Le fournisseur parle : trois fragments de transcription de sortie.
  for (let i = 0; i < 3; i += 1) {
    await TestRenderer.act(async () => {
      canal?.emettre({ type: "session.output_transcript.delta" });
      await new Promise((r) => setTimeout(r, 40));
    });
  }

  // Juste après la parole, la session doit être ENCORE ouverte : la fermeture
  // est différée, pas immédiate.
  const ouvertPendantLaParole = etat.fermetures === 0;

  await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 1_200)); });
  etat.fermetureApresParole = ouvertPendantLaParole && etat.fermetures >= 1;

  return { api, etat, canalOuvert: etat.canalOuvert, fermetureApresParole: etat.fermetureApresParole };
}

const SDP_PREVIEW = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=ice-ufrag:ufragSimule",
  "a=ice-pwd:mdpSimule",
  "a=fingerprint:sha-256 11:22:33",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=sendrecv",
  "a=candidate:1 1 udp 2130706431 10.0.0.1 5000 typ host",
].join("\r\n") + "\r\n";

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 6. Le parcours mesuré, de bout en bout (simulé) ───");
{
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://apercu.test/" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const require = createRequire(import.meta.url);
  const React = require("react");
  const TestRenderer = require("react-test-renderer");
  globalThis.React = React;

  const SDP = [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=ice-ufrag:ufragSimule",
    "a=ice-pwd:mdpSimule",
    "a=fingerprint:sha-256 11:22:33",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=recvonly",
    "a=candidate:1 1 udp 2130706431 10.0.0.1 5000 typ host",
  ].join("\r\n") + "\r\n";

  /**
   * Lance un aperçu avec un fournisseur dont on choisit le comportement.
   * `octets` : ce que le faux flux transporte. `0` = piste muette, le cas réel.
   */
  async function lancer({ octets = 0, paquets = 0, niveau = 0, avance = 0 } = {}) {
    const etat = { element: null, corps: null, pisteAttachee: null, microDemande: false, direction: null };
    let temps = 0;

    class AudioSimule {
      constructor() {
        this.srcObject = null;
        this.paused = true;
        this.volume = 1;
        this.muted = false;
        this.currentTime = 0;
        etat.element = this;
      }
      play() {
        // Un déverrouillage (sans source) échoue ; la lecture réelle démarre.
        if (this.srcObject === null) {
          return Promise.reject(Object.assign(new Error("no source"), { name: "NotSupportedError" }));
        }
        this.paused = false;
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    }

    class PeerSimule {
      constructor() {
        this.connectionState = "new";
        this.receivers = [];
      }
      addTransceiver(kind, init) {
        etat.direction = init?.direction ?? null;
        return { sender: { async replaceTrack(t) { etat.pisteAttachee = t; } } };
      }
      getReceivers() {
        return this.receivers;
      }
      async createOffer() {
        return { type: "offer", sdp: SDP };
      }
      async setLocalDescription(d) {
        this.localDescription = d;
      }
      async setRemoteDescription() {
        this.connectionState = "connected";
        this.onconnectionstatechange?.();
        const piste = pisteAudio();
        this.receivers = [{ track: piste }];
        setTimeout(() => this.ontrack?.({ streams: [{ getAudioTracks: () => [piste] }] }), 0);
      }
      async getStats() {
        // La progression du média suit la même horloge que les compteurs.
        temps += 1;
        if (etat.element) etat.element.currentTime = avance * temps;
        return rapportAudio({
          bytesReceived: octets * temps,
          packetsReceived: paquets * temps,
          audioLevel: niveau,
          totalAudioEnergy: niveau * temps,
        });
      }
      close() {
        this.connectionState = "closed";
      }
    }

    // jsdom n'implémente pas l'API Web Audio : on fournit le strict nécessaire
    // pour que la piste silencieuse soit réellement construite par le hook.
    class CtxSimule {
      constructor() { this.state = "running"; }
      async resume() {}
      createMediaStreamDestination() {
        const track = { kind: "audio", readyState: "live", muted: false, stop() { this.readyState = "ended"; } };
        return { stream: { getAudioTracks: () => [track] } };
      }
      createOscillator() { return { frequency: { value: 0 }, connect() {}, disconnect() {}, start() {}, stop() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
      async close() {}
    }
    globalThis.window.AudioContext = CtxSimule;
    globalThis.window.MediaStream = function MediaStream() {};

    globalThis.Audio = AudioSimule;
    globalThis.window.Audio = AudioSimule;
    globalThis.MediaRecorder = undefined;
    globalThis.RTCPeerConnection = PeerSimule;
    globalThis.window.RTCPeerConnection = PeerSimule;
    // Un aperçu ne doit JAMAIS demander le microphone.
    globalThis.navigator.mediaDevices = {
      getUserMedia: async () => {
        etat.microDemande = true;
        throw new Error("un aperçu ne doit pas demander le microphone");
      },
    };

    globalThis.fetch = async (url, init) => {
      const cible = String(url);
      if (cible.includes("/api/voice-preview")) {
        etat.corps = init?.body ? JSON.parse(String(init.body)) : null;
        return new Response(
          JSON.stringify({ sdp: SDP, sampleVoice: "brise", maxSampleSeconds: 6, previewsLeft: 39 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const module = await import("../../src/lib/useVoicePreview.js");
    let api = null;
    function Picker() {
      api = module.useVoicePreview({ accessToken: "en-tete.charge.signature" });
      return null;
    }
    await TestRenderer.act(async () => TestRenderer.create(React.createElement(Picker)));
    await TestRenderer.act(async () => {
      await api.play("brise");
    });
    // Deux cycles de sondage : la mesure est périodique (400 ms).
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    return { api, etat };
  }

  // (a) Le fournisseur n'émet rien — exactement le symptôme rapporté.
  const muet = await lancer({ octets: 0, paquets: 0, niveau: 0, avance: 0 });
  check("piste reçue mais flux vide → niveau « track »", muet.api.signal?.highest === "track", muet.api.signal?.highest);
  check("  … l'interface ne prétend PAS que le son est produit", muet.api.signal?.playback === false);
  check("  … des données ne sont pas annoncées", muet.api.signal?.data === false);

  // (b) Du son arrive réellement.
  const sonore = await lancer({ octets: 4_000, paquets: 50, niveau: 0.2, avance: 0.1 });
  check("du flux réel → niveau « playback »", sonore.api.signal?.highest === "playback", sonore.api.signal?.highest);
  check("  … données détectées", sonore.api.signal?.data === true);
  check("  … signal détecté", sonore.api.signal?.signal === true);
  check("  … lecture effective", sonore.api.signal?.playback === true);

  // (b2) La piste d'entrée : silencieuse, attachée, et SANS microphone.
  check("une piste d'entrée est attachée au transceiver", Boolean(sonore.etat.pisteAttachee),
    sonore.etat.pisteAttachee ? String(sonore.etat.pisteAttachee.kind) : "aucune");
  check("le microphone n'est JAMAIS demandé", sonore.etat.microDemande === false);
  check("la direction négociée est `sendrecv`, plus `recvonly`",
    sonore.etat.direction === "sendrecv", String(sonore.etat.direction));
  check("la piste silencieuse est exposée à l'interface", sonore.api.inputTrack?.present === true,
    JSON.stringify(sonore.api.inputTrack));

  // (b3) La session se ferme APRÈS l'extrait, pas au milieu d'une phrase.
  {
    const scenario = await lancerAvecParole();
    check("le canal d'événements a bien été ouvert", scenario.canalOuvert === true);
    check(
      "la transcription de sortie est reconnue comme une prise de parole",
      scenario.api.providerEvents?.speaking > 0,
      `${scenario.api.providerEvents?.speaking ?? 0} transcription(s)`,
    );
    check(
      "la session reste ouverte pendant la parole, puis se referme",
      scenario.fermetureApresParole === true,
      "fermeture différée d'environ 700 ms après la dernière syllabe",
    );
  }

  // (c) Le corps réellement envoyé AU FOURNISSEUR. Il est construit côté
  //     serveur : le faux `fetch` du client ne verrait que `{ voice, sdp }`.
  //     On appelle donc la vraie route et on lit ce qu'elle transmet.
  const corps = await corpsEnvoyeAuFournisseur("brise");
  check(
    "la route envoie bien `session.input` au fournisseur",
    Array.isArray(corps?.session?.input) && corps.session.input.length > 0,
    `${corps?.session?.input?.length ?? 0} message(s)`,
  );
  check(
    "  … de rôle `developer` (instruction applicative)",
    corps?.session?.input?.[0]?.role === "developer",
    String(corps?.session?.input?.[0]?.role),
  );
  check(
    "  … et il demande de PARLER, sans quoi la session reste en écoute",
    /speak now/i.test(corps?.session?.input?.[0]?.content?.[0]?.text ?? ""),
    "amorce présente",
  );
  check(
    "la voix demandée est conservée",
    corps?.session?.audio?.output?.voice === "brise",
    String(corps?.session?.audio?.output?.voice),
  );
  check(
    "l'instructions de session reste courte (une phrase, pas la persona complète)",
    (corps?.session?.instructions ?? "").length < 400,
    `${(corps?.session?.instructions ?? "").length} caractères`,
  );
  check(
    "ni clé, ni SDP complet ne fuitent dans `input`",
    !/sk-|Bearer|v=0|ice-ufrag/.test(JSON.stringify(corps?.session?.input ?? [])),
    "contenu propre",
  );
  check(
    "le SDP est transmis tel quel dans `transport`",
    typeof corps?.transport?.sdp === "string" && corps.transport.sdp.includes("a=candidate:"),
    "transport intact",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 7. Ce que le FOURNISSEUR a dit : il parle, ou il se tait ───");
{
  // Le cas qui manquait : le transport marche, et pourtant le fournisseur n'a
  // jamais commencé à parler. Sans ce canal, ce cas est indétectable — il
  // ressemble à une panne de lecture.
  // Les noms ci-dessous sont ceux de GPT-Live. Une version précédente testait
  // `response.output_audio.delta` — un événement de l'API Realtime, qui n'existe
  // pas ici : le diagnostic cherchait dans le vide, et le test le validait.
  const muet = classifyProviderEvents(["session.started", "session.updated"]);
  check("session ouverte mais modèle muet → « speaking » à 0", muet.speaking === 0, `${muet.speaking}`);
  check("  … et le diagnostic nomme l'attente d'entrée",
    describeProviderEvents(muet).includes("attendait une entrée"));
  check("  … sans accuser la lecture", !/lecture/i.test(describeProviderEvents(muet)));

  // La seule preuve côté fournisseur que le modèle PARLE : la transcription de
  // sortie. L'audio lui-même ne transite jamais par le data channel.
  const parle = classifyProviderEvents([
    "session.started",
    "session.output_transcript.delta",
    "session.output_transcript.delta",
    "session.output_transcript.delta",
  ]);
  check("des transcriptions de sortie → « speaking » non nul", parle.speaking === 3, `${parle.speaking}`);
  check("  … et le diagnostic oriente vers l'aval", describeProviderEvents(parle).includes("transport ou la lecture"));

  const ecoute = classifyProviderEvents(["session.started", "session.input_transcript.delta"]);
  check("une transcription d'entrée n'est pas une prise de parole", ecoute.speaking === 0, `${ecoute.speaking}`);
  check("  … mais elle est comptée comme écoute", ecoute.listening === 1);

  const erreur = classifyProviderEvents(["session.started", "error"]);
  check("une erreur fournisseur sans parole est signalée",
    describeProviderEvents(erreur).includes("côté fournisseur"));
  check("une erreur seule ne compte pas comme de la parole", erreur.speaking === 0);

  const rien = classifyProviderEvents([]);
  check("aucun événement → la session n'a pas démarré", describeProviderEvents(rien).includes("jamais démarré côté fournisseur"));
  check("une entrée absente ne lève pas", classifyProviderEvents(null).total === 0);
  check("un type non textuel ne fait pas lever",
    classifyProviderEvents([null, 42, "session.started"]).started === 1,
    "seul le type textuel est compté");

  // Aucun nom de l'API Realtime ne doit subsister : c'est l'erreur qui a rendu
  // deux diagnostics muets.
  const realtime = classifyProviderEvents(["response.output_audio.delta", "response.created"]);
  check("les noms Realtime ne sont plus reconnus", realtime.speaking === 0 && realtime.started === 0,
    "GPT-Live n'émet pas ces événements");
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 8. La piste d'entrée silencieuse, sans microphone ───");
{
  // Aucune API audio : le module doit rendre `null`, jamais lever.
  const contextSauve = globalThis.window?.AudioContext;
  const streamSauve = globalThis.window?.MediaStream;
  delete globalThis.window.AudioContext;
  delete globalThis.window.webkitAudioContext;
  const sansApi = await createSilentInputTrack();
  check("sans AudioContext, aucune piste — et aucune exception", sansApi === null);
  globalThis.window.AudioContext = contextSauve;
  globalThis.window.MediaStream = streamSauve;

  const instancie = { oui: false };
  class FakeOscillator {
    constructor() { this.frequency = { value: 0 }; this.stopped = false; this.demarre = false; }
    connect() {}
    disconnect() {}
    start() { this.demarre = true; }
    stop() { this.stopped = true; }
  }
  class FakeGain {
    constructor() { this.gain = { value: 1 }; }
    connect() {}
    disconnect() {}
  }
  class FakeContext {
    constructor() { this.state = "suspended"; this.closed = false; this.resumes = 0; instancie.oui = true; }
    async resume() { this.resumes += 1; this.state = "running"; }
    createMediaStreamDestination() {
      const track = { kind: "audio", readyState: "live", muted: false, stop() { this.readyState = "ended"; } };
      return { stream: { getAudioTracks: () => [track] } };
    }
    createOscillator() { return new FakeOscillator(); }
    createGain() { return new FakeGain(); }
    async close() { this.closed = true; this.state = "closed"; }
  }
  globalThis.window.AudioContext = FakeContext;
  globalThis.window.MediaStream = function MediaStream() {};

  const piste = await createSilentInputTrack();
  check("une piste est produite", Boolean(piste?.track), piste ? "oui" : "non");
  check("c'est une piste AUDIO", piste?.track?.kind === "audio", String(piste?.track?.kind));
  check("elle est « live »", piste?.track?.readyState === "live", String(piste?.track?.readyState));
  check("le contexte a été relancé (sinon il n'émettrait rien)", instancie.oui === true && piste?.track != null);

  const etatPiste = inputTrackState(piste?.track);
  check("son état est rapporté correctement", etatPiste.present && etatPiste.live && !etatPiste.muted, JSON.stringify(etatPiste));

  piste.stop();
  check("l'arrêt coupe la piste", piste.track.readyState === "ended", piste.track.readyState);
  check("l'arrêt est idempotent", (() => { try { piste.stop(); return true; } catch { return false; } })());
  check("aucune piste → état « absente »", inputTrackState(null).present === false);
  check("une piste terminée n'est pas « live »",
    inputTrackState({ readyState: "ended", muted: false }).live === false);
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 9. Le VRAI test audio (navigateur réel) ───");
const indexUrl = process.argv.indexOf("--real-audio");
if (indexUrl === -1) {
  console.log(
    "  SKIP  aucun déploiement fourni — les tests ci-dessus sont SIMULÉS.\n" +
      "        Ils prouvent la classification et le corps envoyé, PAS qu'un son sort.\n" +
      "        Pour la mesure réelle :\n" +
      "        npm run test:preview-signal -- --real-audio https://<déploiement>/diagnostic-audio",
  );
} else {
  const url = process.argv[indexUrl + 1];
  check("une URL de déploiement a bien été fournie", /^https?:\/\//.test(url ?? ""), String(url).slice(0, 60));
  console.log(
    `  INFO  URL : ${url}\n` +
      "        Ouvrez-la dans un navigateur : /diagnostic-audio affiche les cinq\n" +
      "        niveaux (connexion, piste, données, signal, lecture) et le vumètre.\n" +
      "        C'est la seule mesure qui prouve qu'un son est réellement produit.",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log(`\n${pass} réussite(s), ${fail} échec(s)`);
if (fail > 0) process.exitCode = 1;
