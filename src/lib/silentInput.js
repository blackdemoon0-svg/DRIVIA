/**
 * Une piste audio d'entrée SILENCIEUSE, fabriquée localement.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE FICHIER EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * La documentation GPT-Live insiste, à propos de la prise de parole au
 * démarrage : « keep input audio running, including silence before the caller
 * speaks. On WebRTC, keep the input audio track active. »
 *
 * Notre aperçu négociait `recvonly` : aucune piste d'entrée. Le modèle se
 * trouvait donc dans une session sans interlocuteur — et l'aperçu restait muet.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QU'ON ENVOIE : DU SILENCE, PAS LE MICROPHONE
 * ─────────────────────────────────────────────────────────────────────────────
 * On ne demande JAMAIS l'autorisation du microphone pour un aperçu. Écouter une
 * voix ne justifie pas d'ouvrir un micro, ni de capter quoi que ce soit.
 *
 * `AudioContext` + `MediaStreamAudioDestinationNode` produit un `MediaStream`
 * réel et vivant, alimenté par un oscillateur réglé à gain zéro : la piste est
 * active (elle produit des échantillons en continu) mais transporte un signal
 * nul. C'est exactement « du silence, piste active », sans appareil d'entrée.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  EST-CE ACCEPTÉ PAR LE FOURNISSEUR ?
 * ─────────────────────────────────────────────────────────────────────────────
 * La documentation ne demande nulle part un microphone physique : elle exige
 * une piste d'entrée ACTIVE. Côté serveur, une piste WebRTC ne se distingue pas
 * par son origine — un flux de `MediaStreamAudioDestinationNode` est un flux
 * comme un autre, encodé et transmis de la même façon qu'une capture de micro.
 * Aucun drapeau « vraie entrée » n'existe dans le SDP.
 *
 * Cela n'est PAS une preuve observée : je ne peux pas ouvrir de session réelle
 * depuis cet environnement. C'est une lecture de la documentation (« track
 * active ») confrontée au fonctionnement de WebRTC. La vérification réelle est
 * le rôle du diagnostic sur Preview.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI UN OSCILLATEUR À GAIN ZÉRO, ET NON UN TAMPON VIDE
 * ─────────────────────────────────────────────────────────────────────────────
 * Un simple `AudioBuffer` silencieux joué une fois se termine : la piste devient
 * `ended` et le flux cesse d'émettre. Un oscillateur tourne indéfiniment, donc
 * la piste reste `live` pendant toute la session — ce que la documentation
 * demande précisément.
 */

/**
 * Crée une piste d'entrée silencieuse.
 *
 * @returns {Promise<{ stream: MediaStream, track: MediaStreamTrack, stop: () => void } | null>}
 *          `null` si l'environnement ne peut pas en produire — l'appelant doit
 *          alors continuer sans piste, jamais lever.
 */
export async function createSilentInputTrack() {
  if (typeof window === 'undefined') return null

  const Ctx = window.AudioContext ?? window.webkitAudioContext
  if (typeof Ctx !== 'function') return null
  if (typeof window.MediaStream !== 'function') return null

  let context = null
  try {
    context = new Ctx()
    // Un contexte démarré sans geste utilisateur naît suspendu : le flux
    // n'émettrait alors AUCUN échantillon, et la piste serait `live` sans être
    // active. On le relance, et l'aperçu est de toute façon déclenché par un
    // clic, donc le geste existe.
    if (context.state === 'suspended') await context.resume().catch(() => {})

    const destination = context.createMediaStreamDestination()

    const oscillator = context.createOscillator()
    // 20 Hz : sous le seuil d'audibilité. Peu importe, puisque le gain est nul —
    // c'est une garantie de plus qu'aucun son ne peut être émis.
    oscillator.frequency.value = 20

    const gain = context.createGain()
    gain.gain.value = 0

    oscillator.connect(gain)
    gain.connect(destination)
    oscillator.start()

    const [track] = destination.stream.getAudioTracks()
    if (!track) {
      oscillator.stop()
      void context.close().catch(() => {})
      return null
    }

    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      // Ordre impératif : arrêter la source, détacher la piste, puis fermer le
      // contexte. Une piste encore attachée empêche la fermeture, et un
      // contexte oublié garde le graphe audio vivant.
      try {
        oscillator.stop()
        oscillator.disconnect()
        gain.disconnect()
      } catch {
        /* déjà arrêté */
      }
      try {
        track.stop()
      } catch {
        /* déjà arrêté */
      }
      void context.close().catch(() => {})
    }

    return { stream: destination.stream, track, stop }
  } catch {
    // Aucun chemin ne doit faire échouer un aperçu à cause de la piste
    // silencieuse : au pire, on retombe sur le comportement précédent.
    if (context) void context.close().catch(() => {})
    return null
  }
}

/**
 * Vrai si la piste émet réellement des échantillons.
 *
 * Une piste `live` peut émettre du silence — c'est même le but ici. Ce qu'il
 * faut vérifier, c'est qu'elle n'est ni `ended` ni muette par arrêt de la
 * source (`muted`).
 */
export function inputTrackState(track) {
  if (!track) return { present: false, live: false, muted: false }
  return {
    present: true,
    live: String(track.readyState) === 'live',
    muted: Boolean(track.muted),
  }
}
