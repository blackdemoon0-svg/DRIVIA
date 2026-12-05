/**
 * Le locuteur d'une transcription GPT-Live doit venir du NOM DU FLUX.
 *
 * GPT-Live émet deux flux séparés :
 *   - `session.input_transcript.delta`  → l'appelant
 *   - `session.output_transcript.delta` → l'assistant
 *
 * Le hook ne connaissait que les noms d'événements de la Realtime API
 * (`conversation.item.input_audio_transcription.completed`,
 * `response.audio_transcript.done`). Résultat : tout `*.delta` inconnu était
 * étiqueté « assistant » par défaut, y compris la parole de l'utilisateur — le
 * fil affiché et la mémoire transmise à la session suivante étaient faux.
 *
 * Ce test monte le VRAI hook dans un DOM, envoie les deux flux sur le data
 * channel, et vérifie le rôle retenu dans chaque cas.
 */

import { JSDOM } from "jsdom";
import { createRequire } from "node:module";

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

// ── Un WebRTC minimal, pilotable ────────────────────────────────────────────
const channels = [];
class FakeDataChannel {
  constructor(label) {
    this.label = label;
    this.listeners = [];
    channels.push(this);
  }
  addEventListener(type, fn) {
    if (type === "message") this.listeners.push(fn);
  }
  /** Injecte un événement serveur, comme le ferait le data channel. */
  emit(payload) {
    for (const fn of this.listeners) fn({ data: JSON.stringify(payload) });
  }
  close() {}
}
class FakePeer {
  constructor() {
    this.connectionState = "new";
    this.localDescription = null;
  }
  createDataChannel(label) {
    return new FakeDataChannel(label);
  }
  getTracks() {
    return [];
  }
  addTrack() {}
  addTransceiver() {}
  getReceivers() {
    return [];
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\n" };
  }
  async setLocalDescription(description) {
    this.localDescription = description;
  }
  async setRemoteDescription() {
    this.connectionState = "connected";
  }
  close() {}
}
globalThis.RTCPeerConnection = FakePeer;
globalThis.window.RTCPeerConnection = FakePeer;

// `getUserMedia` rend une piste audio factice : le hook ne doit pas échouer
// avant d'ouvrir la session.
const fakeTrack = { kind: "audio", stop() {}, enabled: true };
const fakeStream = { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] };
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  value: { getUserMedia: async () => fakeStream },
  configurable: true,
});
globalThis.window.Audio = class {
  constructor() {
    this.srcObject = null;
    this.paused = true;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
};

// Le serveur répond une session Live valide.
globalThis.fetch = async (url) => {
  if (String(url).includes("/api/voice-session")) {
    return new Response(
      JSON.stringify({
        sdp: "v=0\r\n",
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

let api = null;
function Harness() {
  api = useVoiceLive({ accessToken: "jeton-test-1234567890123456789", voice: "brise" });
  return null;
}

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

await TR.act(async () => {
  TR.create(React.createElement(Harness));
});
await TR.act(async () => {
  await api.start();
});

const channel = channels.at(-1);
check("un data channel a été ouvert", Boolean(channel), channel?.label ?? "aucun");

// ── Les deux flux GPT-Live ──────────────────────────────────────────────────
await TR.act(async () => {
  channel.emit({ type: "session.input_transcript.delta", delta: "Ma voiture fait un bruit" });
  channel.emit({ type: "session.output_transcript.delta", delta: "Depuis quand ?" });
});

const lines = api.transcript ?? [];
const caller = lines.find((l) => l.text.includes("Ma voiture"));
const assistant = lines.find((l) => l.text.includes("Depuis quand"));

check(
  "la parole de l'appelant est étiquetée « user »",
  caller?.role === "user",
  caller ? `rôle = ${caller.role}` : "ligne absente",
);
check(
  "la parole de l'assistant est étiquetée « assistant »",
  assistant?.role === "assistant",
  assistant ? `rôle = ${assistant.role}` : "ligne absente",
);
check(
  "aucune ligne d'appelant n'est attribuée à l'assistant",
  !lines.some((l) => l.text.includes("Ma voiture") && l.role !== "user"),
);

// ── Le mapping pur, pour les deux familles de noms ──────────────────────────
//
// Les événements FINALISÉS alimentent la mémoire vocale (pas le fil affiché) :
// on vérifie donc le mapping à la source, ce qui couvre les deux familles.
const { transcriptRole } = await import("../../src/lib/useVoiceLive.js");

check(
  "session.input_transcript.delta → user",
  transcriptRole({ type: "session.input_transcript.delta" }) === "user",
);
check(
  "session.output_transcript.delta → assistant",
  transcriptRole({ type: "session.output_transcript.delta" }) === "assistant",
);
check(
  "un nom Realtime d'entrée finalisé → user",
  transcriptRole({ type: "conversation.item.input_audio_transcription.completed" }) === "user",
);
check(
  "un nom Realtime de sortie finalisé → assistant",
  transcriptRole({ type: "response.audio_transcript.done" }) === "assistant",
);
check(
  "un type inconnu → aucun locuteur inventé",
  transcriptRole({ type: "session.something.unknown" }) === null,
);

console.log(
  `\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — locuteur des transcriptions GPT-Live`,
);
process.exit(fail === 0 ? 0 : 1);
