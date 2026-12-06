/**
 * Mesure de ce qui sort VRAIMENT d'un aperçu vocal.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE FICHIER EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Deux tours de diagnostic se sont arrêtés à des indicateurs qui ne prouvent
 * rien : `ontrack` s'est déclenché, `audio.paused === false`, `playingId` posé.
 * On en a conclu que l'aperçu fonctionnait. Il était toujours muet.
 *
 * `ontrack` prouve qu'une piste a été négociée — pas qu'elle transporte des
 * octets. `paused: false` prouve qu'un élément HTMLMediaElement a bien voulu
 * démarrer — pas qu'il a du média à rendre. Un flux vide se lit parfaitement.
 *
 * Les cinq niveaux ci-dessous se prouvent séparément, dans cet ordre :
 *
 *   1. `connection`  la connexion WebRTC est établie ;
 *   2. `track`       une piste distante `audio` existe et est `live` ;
 *   3. `data`        des octets et des paquets RTP sont réellement arrivés ;
 *   4. `signal`      ces paquets portent un signal audible (niveau > 0) ;
 *   5. `playback`    l'élément avance réellement dans le média.
 *
 * Le premier niveau faux désigne la panne. S'arrêter à 3 signifie que le
 * fournisseur n'envoie rien. S'arrêter à 4 signifie qu'il envoie du silence.
 * Atteindre 5 signifie que le son part — le problème est alors en aval du
 * navigateur (sortie audio, volume du système).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  AUCUNE DONNÉE SENSIBLE
 * ─────────────────────────────────────────────────────────────────────────────
 * Ce module ne lit que des COMPTEURS et des NIVEAUX : octets, paquets, énergie.
 * Jamais de SDP, jamais d'identifiant de piste, jamais de clé. Tout ce qu'il
 * produit est un booléen ou un nombre, affichable sans risque.
 */

/** Niveaux, du plus élémentaire au plus abouti. */
export const PREVIEW_LEVELS = ['connection', 'track', 'data', 'signal', 'playback']

/**
 * Extrait les compteurs audio d'un rapport `RTCPeerConnection.getStats()`.
 *
 * `getStats()` renvoie une `RTCStatsReport` itérable, pas un objet simple : on
 * la parcourt donc par entrées. Les navigateurs exposent tantôt `kind`, tantôt
 * `mediaType`, et l'ancienne forme `track`/`mediaType` coexiste avec la forme
 * normalisée — on accepte les deux plutôt que de dépendre d'une seule.
 *
 * @returns {{ framesDecoded: number, bytesReceived: number, packetsReceived: number,
 *            audioLevel: number, totalAudioEnergy: number, found: boolean }}
 */
export function readInboundAudioStats(report) {
  const vide = {
    found: false,
    bytesReceived: 0,
    packetsReceived: 0,
    audioLevel: 0,
    totalAudioEnergy: 0,
    framesDecoded: 0,
  }
  if (!report) return vide

  // `RTCStatsReport` est itérable via `forEach` dans tous les navigateurs qui
  // implémentent WebRTC ; `for...of` ne l'est pas partout.
  const entrees = []
  if (typeof report.forEach === 'function') {
    report.forEach((entree) => {
      if (entree && typeof entree === 'object') entrees.push(entree)
    })
  }

  const nombre = (valeur) => (typeof valeur === 'number' && Number.isFinite(valeur) ? valeur : 0)

  for (const entree of entrees) {
    const type = String(entree.type ?? '')
    const media = String(entree.kind ?? entree.mediaType ?? '')
    // `inbound-rtp` est la forme normalisée ; `track` couvre les anciennes
    // implémentations qui exposaient l'audio entrant autrement.
    const entrant = type === 'inbound-rtp' || type === 'track'
    if (!entrant || media !== 'audio') continue

    return {
      found: true,
      bytesReceived: nombre(entree.bytesReceived),
      packetsReceived: nombre(entree.packetsReceived),
      audioLevel: nombre(entree.audioLevel),
      totalAudioEnergy: nombre(entree.totalAudioEnergy),
      framesDecoded: nombre(entree.framesDecoded),
    }
  }

  return vide
}

/**
 * Classe ce qui a été observé, niveau par niveau.
 *
 * Chaque indicateur est évalué INDÉPENDAMMENT : le rapport peut montrer « des
 * données sont arrivées » alors que « aucun signal » — c'est-à-dire un
 * fournisseur qui envoie du silence. Un simple « a marche / a marche pas »
 * effacerait cette distinction, qui est justement celle qu'on cherche.
 *
 * @param {object} observation
 * @param {boolean} observation.connected      état WebRTC `connected`/`completed`
 * @param {object|null} observation.track      piste distante (kind, readyState, muted)
 * @param {object|null} observation.stats      sortie de `readInboundAudioStats`
 * @param {object|null} observation.element    { paused, currentTime, volume, muted }
 * @param {number} observation.playedSeconds   progression observée de `currentTime`
 */
export function classifyPreviewSignal(observation = {}) {
  const {
    connected = false,
    track = null,
    stats = null,
    element = null,
    playedSeconds = 0,
  } = observation

  const niveau = {
    connection: Boolean(connected),
    track: Boolean(track) && String(track.kind ?? '') === 'audio' && String(track.readyState ?? '') === 'live',
    // Des octets ET des paquets : un des deux seuls peut être un compteur
    // résiduel. Les deux ensemble signent un flux RTP réellement reçu.
    data: Boolean(stats?.found) && stats.bytesReceived > 0 && stats.packetsReceived > 0,
    // Le niveau est parfois absent selon les navigateurs ; l'énergie cumulée
    // (`totalAudioEnergy`) est alors le seul témoin exploitable. Un flux muet
    // garde les deux à zéro.
    signal: Boolean(stats?.found) && (stats.audioLevel > 0 || stats.totalAudioEnergy > 0),
    // Lecture effective : l'élément n'est pas en pause ET il a réellement
    // progressé dans le média. `paused: false` seul est insuffisant — un
    // élément peut « jouer » un flux vide sans jamais avancer.
    playback:
      Boolean(element) && element.paused === false && playedSeconds > 0,
  }

  // Le niveau le plus haut ATTEINT, en supposant l'enchaînement (on ne peut pas
  // avoir de signal sans données). On s'arrête au premier maillon manquant :
  // c'est lui qui désigne la panne.
  let highest = 'none'
  for (const etape of PREVIEW_LEVELS) {
    if (!niveau[etape]) break
    highest = etape
  }

  return { ...niveau, highest }
}

/**
 * Phrase de diagnostic correspondant au niveau atteint.
 *
 * Écrite pour être lue par quelqu'un qui ne connaît pas WebRTC : elle dit où
 * cela s'arrête ET ce que cela implique concrètement.
 */
export function describePreviewSignal(classement) {
  switch (classement?.highest) {
    case 'playback':
      return "Le son est produit par le navigateur. S'il reste inaudible, la cause est en aval : volume système, sortie audio, ou casque débranché."
    case 'signal':
      return "Des données audio arrivent et portent un signal, mais l'élément n'avance pas : la lecture n'est pas réellement démarrée."
    case 'data':
      return "Des paquets audio arrivent, mais ils ne portent aucun signal : le fournisseur envoie du silence. Le problème est côté session, pas côté navigateur."
    case 'track':
      return "Une piste audio est reçue, mais aucun paquet n'arrive : le fournisseur n'émet rien sur cette session."
    case 'connection':
      return "La connexion est établie, mais aucune piste audio n'est reçue : la négociation n'a pas abouti à un flux entrant."
    default:
      return "La connexion WebRTC n'a jamais été établie : rien ne peut arriver."
  }
}

/**
 * Compte les événements du fournisseur reçus sur le canal `oai-events`.
 *
 * ── LES NOMS D'ÉVÉNEMENTS SONT CEUX DE GPT-LIVE, PAS DE L'API REALTIME ────────
 * Une version précédente cherchait `output_audio.delta` et `response.audio.*` :
 * ce sont des événements de la Realtime API, qui n'existent pas ici. Le modèle
 * est `gpt-live-1.1`, servi par `POST /v1/live/sessions` — un autre produit,
 * avec d'autres événements. Le diagnostic regardait donc dans le vide.
 *
 * Deux faits de la documentation qui décident de tout :
 *   • « don't expect `session.output_audio.delta` on the data channel » — sur
 *     WebRTC, l'audio sort par la PISTE MÉDIA, jamais par le JSON ;
 *   • la preuve qu'une parole a été générée est donc `session.output_transcript.delta`
 *     (transcription de ce que le modèle dit).
 *
 * On ne conserve aucun contenu : uniquement des catégories et des compteurs.
 */
export function classifyProviderEvents(types) {
  const liste = (Array.isArray(types) ? types : []).filter((t) => typeof t === 'string')
  const compte = (motif) => liste.filter((type) => type.includes(motif)).length

  return {
    total: liste.length,
    started: compte('session.started'),
    // Le modèle a PARLÉ : seule preuve côté fournisseur, l'audio ne passant
    // pas par ce canal.
    speaking: compte('session.output_transcript.delta'),
    // Le modèle nous a entendus (notre silence compte) — ce n'est PAS parler.
    listening: compte('session.input_transcript.delta'),
    errors: compte('error'),
    closed: compte('session.closed'),
    paused: compte('session.paused'),
  }
}

/** Phrase de diagnostic pour les événements du fournisseur. */
export function describeProviderEvents(compte) {
  if (!compte || compte.total === 0) {
    return "Aucun événement du fournisseur n'est arrivé : la session n'a probablement jamais démarré côté fournisseur, et aucun son ne pouvait en sortir."
  }
  if (compte.errors > 0 && compte.speaking === 0) {
    return "Le fournisseur a signalé une erreur et n'a jamais produit de transcription de sortie : le problème est dans la session, côté fournisseur."
  }
  if (compte.started === 0) {
    return "Des événements arrivent mais aucun `session.started` : la session n'a pas été confirmée par le fournisseur."
  }
  if (compte.speaking === 0) {
    return "La session a démarré mais le modèle n'a jamais parlé (aucune `session.output_transcript.delta`) : il attendait une entrée au lieu de répondre à l'amorce."
  }
  return "Le modèle a parlé (transcriptions de sortie reçues). L'audio a donc été généré ; s'il reste inaudible, la cause est dans le transport ou la lecture, pas dans la session."
}
