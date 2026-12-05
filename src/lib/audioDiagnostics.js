/**
 * Diagnostic audio d'un aperçu vocal — les vérifications, exécutées réellement.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUE CE MODULE FAIT, ET CE QU'IL NE FAIT PAS
 * ─────────────────────────────────────────────────────────────────────────────
 * Il mesure. Il n'invente rien. Chaque ligne du rapport correspond à une valeur
 * lue dans le navigateur au moment du test :
 *
 *   • le code HTTP de `/api/voice-preview` et son corps ;
 *   • le nombre d'appels réseau réellement émis (compté, pas supposé) ;
 *   • l'état de la piste audio reçue (`muted`, `readyState`, `enabled`) ;
 *   • le niveau sonore mesuré sur la piste (Web Audio) ;
 *   • la fermeture effective de la `RTCPeerConnection` et le détachement du flux ;
 *   • la durée réelle de lecture du lecteur de rejeu.
 *
 * Une vérification « réussie » implique une mesure. Quand une mesure est
 * impossible (API absente du navigateur), le résultat est **INCONNU**, jamais
 * vert par défaut. C'est la différence entre un diagnostic et un décor.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  AUCUN APPEL PAYANT SANS CLIC EXPLICITE
 * ─────────────────────────────────────────────────────────────────────────────
 * Ce module n'émet aucune requête à l'import. Chaque session GPT-Live naît d'un
 * appel à `startPreview()`, lui-même déclenché par un bouton de l'interface.
 */

/** Durée de capture alignée sur `MAX_SAMPLE_MS` du hook de production (6 s). */
export const CAPTURE_MS = 6_000;
/** Au-delà, la négociation est considérée comme perdue. */
export const NEGOTIATION_TIMEOUT_MS = 25_000;

/** Combien de temps le diagnostic attend la collecte ICE avant de conclure. */
export const ICE_GATHERING_TIMEOUT_MS = 5_000;
/** Silence toléré après connexion avant de conclure que rien n'arrive. */
export const SILENCE_TIMEOUT_MS = 9_000;
/** Nombre de réécoutes demandées par le test de cache. */
export const REPLAY_COUNT = 10;

export const STATUS = { pass: 'pass', fail: 'fail', unknown: 'unknown', idle: 'idle' };

/**
 * Compteur d'appels réseau : on enveloppe `fetch` le temps du diagnostic, ce qui
 * permet d'affirmer « aucun appel n'a été émis » au lieu de l'espérer.
 * Purement passif — la requête originale est transmise telle quelle.
 */
export function createNetworkRecorder() {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = function recordedFetch(input, init) {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.includes('/api/voice-preview')) {
      calls.push({ url, at: Date.now(), method: init?.method ?? 'GET' });
    }
    return original.apply(this, arguments);
  };
  return {
    calls,
    /** Nombre d'appels facturables émis depuis le début du diagnostic. */
    count: () => calls.length,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/**
 * Écoute le niveau sonore d'un flux via Web Audio.
 *
 * Pourquoi : une piste `live` peut être muette (mauvais codec, silence du
 * modèle). Un `AnalyserNode` donne une **mesure** — un niveau maximal > 0
 * prouve que des échantillons audio non nuls ont circulé.
 *
 * Retourne `null` si l'API n'existe pas : le test sera alors INCONNU, pas vert.
 */
export function createLevelMeter(stream) {
  const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContext) return null;
  try {
    const context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const buffer = new Float32Array(analyser.fftSize);
    let peak = 0;
    let frames = 0;
    const tick = () => {
      analyser.getFloatTimeDomainData(buffer);
      for (let index = 0; index < buffer.length; index += 1) {
        const value = Math.abs(buffer[index]);
        if (value > peak) peak = value;
      }
      frames += 1;
    };
    const timer = setInterval(tick, 100);
    return {
      get peak() {
        return peak;
      },
      get frames() {
        return frames;
      },
      close: () => {
        clearInterval(timer);
        source.disconnect?.();
        context.close?.().catch(() => {});
      },
    };
  } catch {
    return null;
  }
}

/** Résultat uniforme : jamais « vert » sans mesure. */
export function verdict(id, label, status, detail) {
  return { id, label, status, detail };
}

/**
 * Ouvre UNE session d'aperçu réelle et l'instrumente de bout en bout.
 *
 * Ne JAMAIS appeler sans action utilisateur : cette fonction facture.
 */
export async function startPreview({ accessToken, voiceId = 'brise', onStage = () => {} }) {
  const observations = {
    httpStatus: null,
    httpCode: null,
    sdpReceived: false,
    track: null,
    peak: null,
    meterFrames: 0,
    sessionClosed: false,
    streamDetached: false,
    previewsLeft: null,
    sampleVoice: null,
    errors: [],
  };

  const pc = new RTCPeerConnection();
  const element = new Audio();
  element.autoplay = true;
  let meter = null;
  let streamRef = null;
  let closedCount = 0;

  // On observe la fermeture réelle, sans la provoquer.
  const closeOriginal = pc.close.bind(pc);
  pc.close = () => {
    closedCount += 1;
    return closeOriginal();
  };

  const teardown = () => {
    try {
      element.pause?.();
    } catch {
      /* rien à arrêter */
    }
    element.srcObject = null;
    if (!pc.__closed) {
      pc.__closed = true;
      try {
        pc.close();
      } catch {
        /* déjà fermé */
      }
    }
    meter?.close();
  };

  try {
    onStage('négociation');

    pc.ontrack = (event) => {
      const [stream] = event.streams ?? [];
      if (!stream) return;
      streamRef = stream;
      element.srcObject = stream;
      element.play?.().catch(() => {});
      const [track] = stream.getAudioTracks();
      if (track) {
        observations.track = {
          kind: track.kind,
          muted: track.muted,
          enabled: track.enabled,
          readyState: track.readyState,
          label: track.label || '(sans libellé)',
        };
      }
      if (!meter) meter = createLevelMeter(stream);
    };

    pc.addTransceiver('audio', { direction: 'recvonly' });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // ── Attente de la collecte ICE ───────────────────────────────────────────
    // Elle manquait ici aussi : le diagnostic envoyait une offre sans candidat
    // et imputait au fournisseur un échec qui venait de la collecte inaboutie.
    // Ce chemin sert précisément à PROUVER où ça casse : il doit donc mesurer
    // la même chose que le vrai, pas une variante.
    const ice = { state: pc.iceGatheringState, complete: false };
    // Rien à attendre si l'environnement n'expose aucun état ICE.
    await (typeof pc.iceGatheringState !== 'string' ? Promise.resolve() : new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        ice.state = pc.iceGatheringState;
        ice.complete = pc.iceGatheringState === 'complete';
        resolve();
      };
      if (pc.iceGatheringState === 'complete') return finish();
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') finish();
      });
      setTimeout(finish, ICE_GATHERING_TIMEOUT_MS);
    }));
    const sentSdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    observations.trace = observations.trace ?? null;
    observations.ice = ice;
    // Longueur des octets transmis, terminaison CRLF comprise : la rogner
    // masquerait précisément la perte du CRLF final.
    observations.sdpLength = typeof sentSdp === 'string' ? sentSdp.length : 0;

    const controller = new AbortController();
    const guard = setTimeout(() => controller.abort(), NEGOTIATION_TIMEOUT_MS);

    let response;
    try {
      response = await fetch('/api/voice-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ voice: voiceId, sdp: sentSdp, trace: observations.trace }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(guard);
    }

    observations.httpStatus = response.status;
    const payload = await response.json().catch(() => null);
    observations.httpCode = payload?.code ?? null;
    observations.previewsLeft = payload?.previewsLeft ?? null;
    observations.sampleVoice = payload?.sampleVoice ?? null;

    if (!response.ok) {
      observations.errors.push(
        payload?.error ?? `L'aperçu a répondu ${response.status} (${payload?.code ?? 'sans code'}).`,
      );
      teardown();
      return { ok: false, observations, payload };
    }

    if (!payload?.sdp) {
      observations.errors.push("La réponse ne contenait aucune description de session.");
      teardown();
      return { ok: false, observations, payload };
    }
    observations.sdpReceived = true;

    await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
    onStage('écoute');

    // On laisse la session ouverte le temps de la capture, puis on la ferme
    // IMMÉDIATEMENT : une session GPT-Live est facturée à la seconde.
    await new Promise((resolve) => setTimeout(resolve, CAPTURE_MS));

    observations.peak = meter ? meter.peak : null;
    observations.meterFrames = meter ? meter.frames : 0;

    onStage('fermeture');
    teardown();

    // Laisse un tour de boucle pour que les événements de fermeture arrivent.
    await new Promise((resolve) => setTimeout(resolve, 250));

    observations.sessionClosed = closedCount > 0;
    observations.streamDetached = element.srcObject === null;
    observations.trackAfterClose = observations.track
      ? { readyState: streamRef?.getAudioTracks?.()[0]?.readyState ?? 'inconnu' }
      : null;

    return { ok: true, observations, payload };
  } catch (error) {
    observations.errors.push(
      error?.name === 'AbortError'
        ? "La négociation a dépassé le délai autorisé."
        : `Erreur pendant l'aperçu : ${error?.message ?? error}`,
    );
    teardown();
    return { ok: false, observations, payload: null };
  }
}

/**
 * Rejoue un échantillon déjà entendu, depuis le cache du hook de production.
 *
 * On ne fabrique pas un faux blob : on demande au hook de rejouer, puis on
 * mesure la durée réelle de lecture. Un rejeu qui ne dure pas est un échec.
 */
export async function replayCached(play, voiceId, { timeoutMs = 5_000 } = {}) {
  const started = Date.now();
  const result = await play(voiceId);
  const elapsed = Date.now() - started;
  return { result, elapsed, withinTimeout: elapsed < timeoutMs };
}

/** Construit le rapport texte copiable — destiné à être collé tel quel. */
export function buildReport({ checks, network, environment, startedAt }) {
  const line = (c) => {
    const mark = c.status === STATUS.pass ? 'OK  ' : c.status === STATUS.fail ? 'ÉCHEC' : c.status === STATUS.unknown ? 'INCONNU' : '—   ';
    return `  [${mark}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`;
  };
  const failed = checks.filter((c) => c.status === STATUS.fail);
  const unknown = checks.filter((c) => c.status === STATUS.unknown);
  const overall =
    checks.some((c) => c.status === STATUS.idle) || checks.length === 0
      ? 'INCOMPLET'
      : failed.length > 0
        ? 'NON VALIDÉ'
        : unknown.length > 0
          ? 'NON VALIDÉ (mesure incomplète)'
          : 'VALIDÉ';

  return [
    'VEYVRO — diagnostic audio des aperçus',
    `Date : ${new Date(startedAt ?? Date.now()).toISOString()}`,
    `Navigateur : ${environment.userAgent}`,
    `Écran : ${environment.screen}`,
    '',
    'VÉRIFICATIONS',
    ...checks.map(line),
    '',
    'MESURES',
    `  Appels à /api/voice-preview émis : ${network.total}`,
    ...network.calls.map((c, index) => `    ${index + 1}. ${c.method} ${c.url} @ +${c.at - (startedAt ?? c.at)} ms`),
    '',
    `RÉSULTAT : ${overall}`,
    failed.length ? `  ${failed.length} échec(s), ${unknown.length} mesure(s) impossible(s).` : unknown.length ? `  ${unknown.length} mesure(s) impossible(s).` : '  Toutes les vérifications ont une mesure.',
  ].join('\n');
}
