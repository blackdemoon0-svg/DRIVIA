/**
 * Cache d'aperçus vocaux : le hook RÉEL est monté et exécuté.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE TEST EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Chaque aperçu ouvre une session GPT-Live facturée à la seconde. Le cache est
 * donc le cœur de l'économie du dispositif : une réécoute ne doit provoquer
 * AUCUN appel réseau. Les contrôles statiques de `voice.test.mjs` vérifient que
 * `recordingsRef` existe ; ils ne pouvaient pas voir que la branche de rejeu
 * n'était jamais atteinte. Ce test l'a révélé :
 *
 *   le bouton affichait « ■ Arrêter » alors que le son était terminé,
 *   et le premier clic sur ▶ exécutait « déjà en lecture → arrêter ».
 *   Il fallait cliquer DEUX fois pour réécouter.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI EST SIMULÉ, ET CE QUI NE L'EST PAS
 * ─────────────────────────────────────────────────────────────────────────────
 * Simulé : RTCPeerConnection, Audio, MediaRecorder, fetch, URL.createObjectURL.
 *          Un vrai navigateur n'est pas disponible dans cet environnement, et
 *          cette limite est assumée — voir docs/test-audio-navigateur.md pour
 *          le protocole manuel qui, lui, entend réellement le son.
 * Réel     : `src/lib/useVoicePreview.js`, non modifié, rendu par React.
 *          L'enchaînement `stop() → ondataavailable → onstop → Blob`, le cache
 *          et la décision de rejouer sont ceux du dépôt.
 *
 * Ce test ne prouve donc PAS l'audibilité. Il prouve qu'une réécoute ne coûte
 * rien et que le rejeu lit bien le blob — ce qui est exactement ce que les
 * contrôles statiques ne pouvaient pas garantir.
 */
import assert from "node:assert";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

let React;
let TR;
try {
  React = (await import("react")).default;
  TR = await import("react-test-renderer");
} catch {
  console.log(
    "SKIP  react-test-renderer absent : le cache n'a pas pu être exécuté.\n" +
      "      Installez-le (npm i --no-save react-test-renderer) pour prouver le rejeu.",
  );
  process.exit(0);
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// ─────────────────────────────────────────────────────────────────────────────
// Environnement navigateur simulé
// ─────────────────────────────────────────────────────────────────────────────
const calls = { fetch: 0, created: 0, audio: 0, elements: [] };

globalThis.window = globalThis;
globalThis.URL.createObjectURL = () => {
  calls.created += 1;
  return `blob:test/${calls.created}`;
};
globalThis.URL.revokeObjectURL = () => {};

class FakeAudio {
  constructor() {
    calls.audio += 1;
    this._src = "";
    this.currentTime = 0;
    calls.elements.push(this);
  }
  // `src` est un accesseur de prototype, comme sur un vrai HTMLAudioElement :
  // `element.src = url` doit passer par le setter, sinon l'affectation créerait
  // une propriété propre et le test ne verrait jamais le blob.
  get src() {
    return this._src;
  }
  set src(value) {
    this._src = value;
  }
  play() {
    return Promise.resolve();
  }
  pause() {}
}
globalThis.Audio = FakeAudio;

/**
 * Offre SDP réaliste, de la forme que produit un navigateur.
 *
 * L'ancienne valeur, `"OFFER"`, n'est pas un SDP : ni version, ni section
 * audio, ni candidat. Elle traversait la route parce que celle-ci ne vérifiait
 * que « chaîne non vide ». Depuis que l'offre est validée sur sa forme, il faut
 * une vraie offre — sinon ce test décrit un chemin qui n'existe pas.
 */
const OFFER_LIKE = [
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

globalThis.RTCPeerConnection = class {
  constructor() {
    this.connectionState = "new";
    this.receivers = [];
    this.localDescription = null;
    // Un vrai peer connection expose toujours cet état. Sans lui, l'attente
    // de collecte est ignorée — et ce test ne doit pas attendre 5 s pour rien.
    this.iceGatheringState = "complete";
  }
  addTransceiver() {}
  getReceivers() {
    return this.receivers;
  }
  async createOffer() {
    return { type: "offer", sdp: OFFER_LIKE };
  }
  async setLocalDescription(description) {
    this.localDescription = description;
  }
  async setRemoteDescription() {
    this.connectionState = "connected";
    const track = { kind: "audio", enabled: true, muted: false, readyState: "live" };
    this.receivers = [{ track }];
    setTimeout(() => this.ontrack?.({ streams: [{ getAudioTracks: () => [track] }] }), 0);
  }
  close() {
    this.connectionState = "closed";
  }
};

globalThis.MediaRecorder = class {
  static isTypeSupported() {
    return true;
  }
  constructor() {
    this.state = "inactive";
  }
  start() {
    this.state = "recording";
    setTimeout(() => this.ondataavailable?.({ data: { size: 1024 } }), 5);
  }
  stop() {
    this.state = "inactive";
    // Le dernier fragment arrive APRÈS `stop()` : c'est le piège que le hook
    // gère en attendant `onstop`.
    setTimeout(() => {
      this.ondataavailable?.({ data: { size: 2048 } });
      this.onstop?.();
    }, 5);
  }
  addEventListener() {}
};

globalThis.fetch = async () => {
  calls.fetch += 1;
  return new Response(JSON.stringify({ sdp: "ANSWER", sampleVoice: "brise", maxSampleSeconds: 6 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// Le hook du dépôt
// ─────────────────────────────────────────────────────────────────────────────
const { useVoicePreview } = await import("../src/lib/useVoicePreview.js");

let api = null;
function Harness() {
  api = useVoicePreview({ accessToken: "jeton-de-test-1234567890" });
  return null;
}

const act = async (fn) => {
  await TR.act(async () => {
    await fn();
  });
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** MAX_SAMPLE_MS = 6 s : on laisse la capture aller à son terme. */
const CAPTURE_MS = 6_400;

await TR.act(async () => {
  TR.create(React.createElement(Harness));
});

// ── 1. Première écoute : une session, un échantillon mis en cache ──────────
await act(async () => {
  await api.play("brise");
});
await wait(CAPTURE_MS);

assert.equal(calls.fetch, 1, "la première écoute ouvre exactement une session");
pass("première écoute : 1 appel réseau, une session");

assert.ok(calls.created >= 1, "l'échantillon est mis en cache");
assert.equal(api.hasRecording("brise"), true, "hasRecording('brise') est vrai");
pass("première écoute : l'échantillon est en cache");

// ── 2. Le bug trouvé : après l'écoute, rien ne doit être « en lecture » ────
assert.equal(
  api.playingId,
  null,
  "après la fin de l'écoute, playingId doit être null (sinon le bouton affiche « Arrêter »)",
);
pass("après l'écoute : plus rien n'est annoncé en lecture");

// ── 3. UN SEUL clic suffit pour réécouter, et sans appel réseau ────────────
{
  const before = calls.fetch;
  const elementsBefore = calls.elements.length;

  await act(async () => {
    await api.play("brise");
  });
  await wait(60);

  assert.equal(calls.fetch, before, "une réécoute ne provoque AUCUN appel réseau");
  assert.equal(
    calls.elements.length,
    elementsBefore + 1,
    "la réécoute crée un lecteur dès le premier clic (elle ne s'arrête pas)",
  );
  const reader = calls.elements[calls.elements.length - 1];
  assert.ok(reader.src.startsWith("blob:"), `la réécoute lit le blob (src=${reader.src})`);
  assert.equal(api.playingId, "brise", "la réécoute est annoncée comme en cours");
  pass("réécoute : un seul clic, zéro appel réseau, lecture du blob");
}

// ── 4. Un second clic arrête, sans appel réseau ────────────────────────────
{
  const before = calls.fetch;
  await act(async () => {
    await api.play("brise");
  });
  await wait(60);
  assert.equal(calls.fetch, before, "arrêter ne provoque aucun appel réseau");
  assert.equal(api.playingId, null, "après arrêt, rien n'est en lecture");
  pass("arrêt d'une réécoute : zéro appel réseau");
}

// ── 5. Dix réécoutes : toujours une seule session au total ─────────────────
{
  const before = calls.fetch;
  for (let index = 0; index < 10; index += 1) {
    await act(async () => {
      await api.play("brise");
    });
    await wait(20);
  }
  assert.equal(calls.fetch, before, "10 réécoutes ne coûtent aucun appel");
  assert.equal(calls.fetch, 1, "au total, une seule session a été ouverte");
  pass("10 réécoutes : une seule session facturée au total");
}

// ── 6. Une AUTRE voix rouvre bien une session (comportement voulu) ─────────
{
  const before = calls.fetch;
  await act(async () => {
    api.stop();
    await api.play("vesper");
  });
  await wait(CAPTURE_MS);
  assert.equal(calls.fetch, before + 1, "une nouvelle voix ouvre une nouvelle session");
  pass("autre voix : nouvelle session, comme prévu");
}

// ── 7. Revenir à la première voix reste gratuit ───────────────────────────
{
  const before = calls.fetch;
  await act(async () => {
    api.stop();
    await api.play("brise");
  });
  await wait(60);
  assert.equal(calls.fetch, before, "revenir à une voix déjà écoutée ne coûte rien");
  pass("retour à une voix en cache : zéro appel réseau");
}

console.log(`\n${checks} contrôles de cache passés (hook React réel, navigateur simulé).`);
