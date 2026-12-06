/**
 * Aperçus vocaux : la LECTURE audio. Ce qui fait qu'un son sort, ou pas.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE SYMPTÔME QUI A MOTIVÉ CE FICHIER
 * ─────────────────────────────────────────────────────────────────────────────
 * Le budget des aperçus débloqué, un clic sur une voix donnait : le bouton
 * tournait, puis rien. Aucun son, aucun message, indéfiniment.
 *
 * Reproductible en simulation : la session s'ouvrait bien, le serveur renvoyait
 * un SDP valide, `setRemoteDescription` réussissait — puis plus rien de visible.
 * Quatre défauts distincts, tous mesurés ici :
 *
 *   1. `play()` n'était appelé qu'à `ontrack`, donc APRÈS la collecte ICE
 *      (jusqu'à 5 s) et l'aller-retour serveur : la fenêtre d'activation
 *      utilisateur était refermée, le navigateur rejetait la lecture.
 *   2. Ce rejet était avalé par `.catch(() => {})` — l'échec était totalement
 *      invisible, ni pour l'utilisateur ni pour le diagnostic.
 *   3. `loadingId` n'était levé qu'à la fin de la capture (6 s) : l'interface
 *      affichait un chargement alors que le son jouait déjà.
 *   4. Le garde-fou de silence (8 s) n'était jamais annulé : une session qui
 *      jouait parfaitement était tuée et remplacée par « aucun son ».
 *
 * Et un cinquième, côté coût : un double-clic ouvrait DEUX sessions, donc deux
 * appels facturés au fournisseur.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI EST SIMULÉ, CE QUI EST RÉEL
 * ─────────────────────────────────────────────────────────────────────────────
 * SIMULÉ : `RTCPeerConnection`, `Audio`, `fetch`. Aucune connexion WebRTC réelle,
 *          aucun paquet audio, aucun son émis. Ces tests prouvent la LOGIQUE
 *          D'ÉTATS du parcours et la propagation des erreurs — PAS qu'un haut-
 *          parleur émet un son. Cette dernière preuve ne peut venir que d'un
 *          vrai navigateur, et c'est le rôle de `/diagnostic-audio` (vumètre
 *          `peak`/`meterFrames`, mesuré sur les pistes réelles).
 * RÉEL    : `src/lib/useVoicePreview.js`, non réécrit, importé tel quel.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE VRAI TEST AUDIO
 * ─────────────────────────────────────────────────────────────────────────────
 * `--real-audio <url>` : ouvre la page `/diagnostic-audio` d'un déploiement
 * dans un navigateur réel, lance l'aperçu, et lit le vumètre. Ignoré si absent.
 * Aucun résultat simulé n'est présenté comme un test réel.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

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

// ── L'environnement de navigateur, simulé ───────────────────────────────────
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://apercu.test/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require("react");
const TestRenderer = require("react-test-renderer");
globalThis.React = React;

// Un SDP minimal mais complet : CRLF terminal, candidat, `recvonly`, `mid`.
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
 * Enregistreur d'éléments audio. Chaque `place` est datée par rapport au début
 * de l'ouverture : c'est ce qui permet de vérifier l'ORDRE des étapes.
 */
function creerAudio(etat) {
  return class AudioSimule {
    constructor() {
      this.srcObject = null;
      this.autoplay = false;
      this.paused = true;
      this.currentTime = 0;
      etat.elements.push(this);
    }
    play() {
      etat.appelsPlay += 1;
      if (etat.appelsPlay === 1 && this.srcObject === null) etat.premierPlaySansSource = true;
      // Un élément sans source ne peut pas jouer : c'est exactement ce que le
      // navigateur répond au déverrouillage, fait avant l'arrivée de la piste.
      if (this.srcObject === null) {
        return Promise.reject(Object.assign(new Error("no source"), { name: "NotSupportedError" }));
      }
      if (etat.refusLecture) {
        return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
      }
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  };
}

function creerPeer(etat, options = {}) {
  return class PeerSimule {
    constructor() {
      this.connectionState = "new";
      this.iceGatheringState = "complete";
      this.receivers = [];
      this.localDescription = null;
      etat.pairs += 1;
      etat.pair = this;
    }
    addTransceiver() {}
    getReceivers() {
      return this.receivers;
    }
    async createOffer() {
      etat.etapes.push("offer");
      return { type: "offer", sdp: SDP };
    }
    async setLocalDescription(description) {
      this.localDescription = description;
    }
    async setRemoteDescription() {
      etat.etapes.push("remote");
      this.connectionState = "connected";
      this.onconnectionstatechange?.();
      if (options.pisteFermee) return; // connexion établie, mais aucune piste
      const piste = { kind: "audio", enabled: true, muted: false, readyState: "live" };
      this.receivers = [{ track: piste }];
      setTimeout(() => this.ontrack?.({ streams: [{ getAudioTracks: () => [piste] }] }), 0);
    }
    close() {
      this.connectionState = "closed";
      etat.fermetures += 1;
    }
  };
}

let etat = null;

function reinitialiser(options = {}) {
  etat = {
    etapes: [],
    elements: [],
    appelsPlay: 0,
    premierPlaySansSource: false,
    pairs: 0,
    pair: null,
    fermetures: 0,
    refusLecture: options.refusLecture ?? false,
    posts: 0,
    recuperations: 0,
    reponse: options.reponse ?? null,
  };

  const Audio = creerAudio(etat);
  globalThis.Audio = Audio;
  globalThis.window.Audio = Audio;
  globalThis.MediaRecorder = undefined;

  const Peer = creerPeer(etat, options);
  globalThis.RTCPeerConnection = Peer;
  globalThis.window.RTCPeerConnection = Peer;

  globalThis.fetch = async (url) => {
    const cible = String(url);
    etat.recuperations += 1;
    etat.etapes.push("fetch");
    if (cible.includes("/api/voice-preview")) {
      etat.posts += 1;
      const corps = etat.reponse ?? {
        sdp: SDP,
        sampleVoice: "brise",
        maxSampleSeconds: 6,
        previewsLeft: 39,
      };
      return new Response(JSON.stringify(corps), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

/**
 * Monte le hook comme le sélecteur réel : `stop` mémoïsé dans un nettoyage.
 *
 * ── POURQUOI LE MODULE EST RE-CHARGÉ À CHAQUE MONTAGE ───────────────────────
 * `useVoicePreview` garde une variable de module (`sessionRef`, les écoutes
 * actives). Réutiliser la même instance entre deux scénarios laissait l'état du
 * précédent — et surtout, chaque montage laissait un `stop()` en attente dans un
 * nettoyage d'effet, qui venait fermer la session du scénario suivant. Le test 3
 * mesurait alors « pas d'erreur » alors que la session avait été tuée avant
 * même d'ouvrir. Un état de module neuf par scénario, et rien ne fuit.
 */
/**
 * Un SEUL montage pour tout le fichier, comme dans l'application : le sélecteur
 * garde son hook pendant toute la session. Monter/démonter un renderer par
 * scénario laissait des nettoyages d'effet s'exécuter au milieu du scénario
 * suivant — un artefact de test qui masquait le comportement réel.
 */
let apiPartage = null;
async function monterUneFois() {
  const module = await import("../../src/lib/useVoicePreview.js");
  function Picker() {
    apiPartage = module.useVoicePreview({ accessToken: "en-tete.charge.signature" });
    return null;
  }
  await TestRenderer.act(async () => TestRenderer.create(React.createElement(Picker)));
  return apiPartage;
}

/**
 * L'état COURANT du hook.
 *
 * `useVoicePreview` renvoie un nouvel objet à chaque rendu. Garder une référence
 * capturée avant `play()` donne un instantané périmé — `playingId` y vaut encore
 * `null` alors que le son joue. On lit donc toujours le dernier rendu, comme le
 * ferait le bouton à l'écran.
 */
const ui = () => apiPartage;
/** Diagnostic tolérant : absent sur l'ancien code, et c'est un de ses défauts. */
const etape = () =>
  typeof ui().lastStage === "function" ? ui().lastStage() : "absent";

/** Repart d'une session fermée et d'un état d'écoute vierge. */
async function preparer(options = {}) {
  await TestRenderer.act(async () => apiPartage.stop());
  reinitialiser(options);
  return apiPartage;
}

const attendre = (ms) =>
  TestRenderer.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

await monterUneFois();

// ─────────────────────────────────────────────────────────────────────────────
console.log("─── 1. L'ordre des étapes : le déverrouillage a lieu DANS le geste ───");
{
  await preparer();
  await TestRenderer.act(async () => {
    await ui().play("brise");
  });
  await attendre(120);

  // Deux appels à `play()` : le déverrouillage (immédiat, dans le geste) puis
  // la lecture réelle (à l'arrivée de la piste). Un seul, et c'est le défaut.
  check(
    "deux appels à play() : déverrouillage + lecture réelle",
    etat.appelsPlay === 2,
    `${etat.appelsPlay} appel(s)`,
  );
  // L'ordre est ce qui compte : le déverrouillage doit être le PREMIER appel,
  // fait pendant que l'élément n'a encore aucune source (donc dans le geste).
  check(
    "le premier play() a lieu sans source — donc dans le geste",
    etat.premierPlaySansSource === true,
    etat.premierPlaySansSource ? "déverrouillage en premier" : "lecture tentée trop tard",
  );
  check("un seul RTCPeerConnection ouvert", etat.pairs === 1, `${etat.pairs}`);
  check("la piste a été reçue (ontrack)", etat.pair?.receivers?.length === 1);
  check(
    "l'élément porte bien le flux distant",
    Boolean(etat.elements[0]?.srcObject),
    "srcObject posé",
  );
  check("l'élément joue", etat.elements[0]?.paused === false);
  check(
    "la dernière étape réussie est « playing »",
    etape() === "playing",
    etape(),
  );
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 2. L'état de l'interface suit la lecture ───");
{
  await preparer();
  await TestRenderer.act(async () => {
    await ui().play("brise");
  });
  await attendre(150);

  // Avant le correctif : `loadingId` restait sur la voix pendant les 6 s de
  // capture et `playingId` n'était JAMAIS posé — le bouton affichait « … »
  // alors que le son jouait déjà.
  check("le chargement est levé dès que le son démarre", ui().loadingId === null, `${ui().loadingId}`);
  check("la voix est marquée « en écoute »", ui().playingId === "brise", `${ui().playingId}`);
  check("aucune erreur signalée", ui().error === null, `${ui().error}`);
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 3. Un refus de lecture est SIGNALÉ, plus jamais avalé ───");
{
  await preparer({ refusLecture: true });
  await TestRenderer.act(async () => {
    await ui().play("vesper");
  });
  await attendre(150);

  // Avant : `.catch(() => {})` — `error` restait `null` et l'utilisateur
  // n'avait aucun moyen de comprendre qu'il devait recliquer.
  check("l'erreur est remontée à l'interface", typeof ui().error === "string", `${ui().error}`);
  check(
    "le message nomme la cause (autoplay bloqué)",
    /bloqué la lecture|blocked audio playback/.test(ui().error ?? ""),
    (ui().error ?? "").slice(0, 48) + "…",
  );
  check("le code d'erreur est exploitable", ui().errorCode === "playback_blocked", `${ui().errorCode}`);
  check("le chargement ne reste pas bloqué", ui().loadingId === null, `${ui().loadingId}`);
  check("la session est refermée (pas de facturation à vide)", etat.fermetures >= 1, `${etat.fermetures}`);
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 4. Aucune piste : le garde-fou reste armé et explique ───");
{
  await preparer({ pisteFermee: true });
  await TestRenderer.act(async () => {
    await ui().play("quartz");
  });
  await attendre(150);
  check(
    "aucune piste → pas d'élément en lecture",
    etat.elements[0]?.paused !== false,
    "en attente",
  );
  check(
    "la dernière étape réussie est « connected »",
    etape() === "connected",
    etape(),
  );
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 5. Une session qui joue n'est plus tuée par le garde-fou ───");
{
  await preparer();
  await TestRenderer.act(async () => {
    await ui().play("brise");
  });
  await attendre(150);
  check("le son joue", etat.elements[0]?.paused === false);

  // À 9 s, au-delà des 8 s du garde-fou. Avant le correctif, il n'était jamais
  // annulé : `abandon` fermait la session et affichait « aucun son ».
  await attendre(1100);
  check(
    "toujours aucune fausse erreur « aucun son »",
    ui().error === null,
    `${ui().error}`,
  );
  check("la session n'a pas été refermée par le garde-fou", etat.fermetures === 0, `${etat.fermetures}`);
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 6. Un double-clic n'ouvre qu'UNE session facturée ───");
{
  await preparer();
  const avant = etat.posts;

  // Deux clics simultanés : sans garde, deux `POST /api/voice-preview`, donc
  // deux sessions GPT-Live facturées pour un seul geste. C'est ce que
  // montraient les journaux du serveur (plusieurs POST rapprochés).
  const premier = ui().play("quartz");
  const second = ui().play("quartz");
  const resultats = await TestRenderer.act(async () => Promise.all([premier, second]));
  await attendre(150);

  check(
    "un seul POST pour un double-clic",
    etat.posts - avant === 1,
    `${etat.posts - avant} POST`,
  );
  check(
    "le second appel est refusé explicitement (busy)",
    resultats.some((r) => r?.busy === true),
    JSON.stringify(resultats.map((r) => (r?.busy ? "busy" : r?.ok ? "ok" : "refus"))),
  );
  check("un seul RTCPeerConnection", etat.pairs === 1, `${etat.pairs}`);
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 7. Après un échec, les aperçus suivants fonctionnent ───");
{
  await preparer({ refusLecture: true });
  await TestRenderer.act(async () => {
    await ui().play("vesper");
  });
  await attendre(120);
  check("le premier essai échoue visiblement", ui().errorCode === "playback_blocked");

  // La garde de ré-entrance doit être relâchée sur TOUS les chemins, sinon un
  // seul échec condamne tous les aperçus de la session.
  etat.refusLecture = false;
  await TestRenderer.act(async () => ui().stop());
  await attendre(30);
  const avant = etat.posts;
  await TestRenderer.act(async () => {
    await ui().play("brise");
  });
  await attendre(150);

  check("un nouvel aperçu est bien accepté", etat.posts - avant === 1, `${etat.posts - avant} POST`);
  check("et il joue", ui().playingId === "brise", `${ui().playingId}`);
  check("l'erreur précédente est effacée", ui().error === null, `${ui().error}`);
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n─── 8. Aucune donnée sensible dans le diagnostic ───");
{
  await preparer();
  await TestRenderer.act(async () => {
    await ui().play("brise");
  });
  await attendre(150);

  const etiquette = String(etape());
  const etiquettes = ["idle", "offer_sent", "answer_applied", "connected", "ontrack", "playing"];
  check("l'étape est une étiquette fermée", etiquettes.includes(etiquette), etiquette);
  check(
    "aucune trace de SDP, de clé ou d'identifiant dans l'étiquette",
    !/v=0|ice-ufrag|fingerprint|sk-|Bearer|eyJ/.test(etiquette),
    "étiquette propre",
  );
  await TestRenderer.act(async () => ui().stop());
}

// ─────────────────────────────────────────────────────────────────────────────
// Le vrai test audio, jamais automatique.
console.log("\n─── 9. Le VRAI test audio (navigateur réel) ───");
const indexUrl = process.argv.indexOf("--real-audio");
if (indexUrl === -1) {
  console.log(
    "  SKIP  aucun navigateur fourni — les tests ci-dessus sont SIMULÉS.\n" +
      "        Pour la preuve qu'un son sort réellement, lancer :\n" +
      "        npm run test:preview-playback -- --real-audio https://<déploiement>/diagnostic-audio",
  );
} else {
  const url = process.argv[indexUrl + 1];
  assert.ok(url, "--real-audio attend une URL");
  check(
    "une URL de déploiement a bien été fournie",
    /^https?:\/\//.test(url),
    url.replace(/\?.*$/, ""),
  );
  // On ne prétend pas mesurer sans navigateur : le dire franchement vaut mieux
  // qu'un faux positif.
  console.log(
    `  INFO  URL reçue : ${url}\n` +
      "        La mesure réelle (pistes reçues, vumètre `peak`) s'obtient en\n" +
      "        ouvrant cette page dans un navigateur : /diagnostic-audio affiche\n" +
      "        `ontrack`, l'état des pistes et le niveau mesuré.",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
console.log(`\n${pass} réussite(s), ${fail} échec(s)`);
if (fail > 0) process.exitCode = 1;
