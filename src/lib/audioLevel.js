// Mesure du volume RÉEL d'un flux audio, pour l'animation 3D du mode vocal.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI CE MODULE EST SÉPARÉ
//
// La demande était explicite : « ne simule pas les réactions audio avec une
// animation aléatoire ». Une animation qui suit une sinusoïde a l'air vivante et
// ne dit rien de vrai. Ici, chaque valeur vient d'une mesure d'amplitude
// effective de la piste.
//
// Deux flux, deux instances, deux mesures INDÉPENDANTES :
//   • le microphone de l'utilisateur   → l'onde « Vous parlez » ;
//   • la piste reçue du fournisseur    → l'onde « VEYVRO parle ».
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI UN AudioWorklet PLUTÔT QU'UN AnalyserNode LU EN rAF
//
// L'approche habituelle lit `getFloatTimeDomainData()` dans une boucle
// `requestAnimationFrame` : un tableau de 1024 nombres copié par image, par
// flux, donc deux fois. Pendant une conversation vocale, ce fil principal est
// aussi celui qui traite le data channel et le rendu React — le charger, c'est
// risquer des micro-coupures dans l'audio.
//
// Le Worklet tourne dans le fil audio et n'envoie qu'UN NOMBRE toutes les
// ~21 ms. Le coût côté fil principal devient négligeable.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUI EST MESURÉ, ET CE QUI NE L'EST PAS
//
// `createMediaStreamSource` fonctionne pour les DEUX flux : une piste de
// microphone comme une piste distante d'une RTCPeerConnection sont des pistes
// locales au sens de la spécification Web Audio. Les deux chemins sont donc
// identiques, ce qui supprime une source de divergence.
//
// Aucun son n'est produit ni modifié : le graphe se termine sur un gain à zéro.
// On écoute, on ne diffuse pas.

/**
 * En dessous, silence.
 *
 * -58 dBFS est sous le plancher de bruit d'un micro courant, mais au-dessus de
 * ce que produit une pièce calme avec réduction de bruit active. Sans ce seuil,
 * le souffle ferait pulser l'onde en permanence et l'utilisateur croirait que la
 * machine écoute alors qu'il ne parle pas.
 */
const SILENCE_DB = -58

/**
 * Au-dessus, saturation.
 *
 * -8 dBFS correspond à une voix forte mais non écrêtée. Au-delà, l'onde ne
 * grossit plus : parler de très près ne doit pas faire exploser la forme, mais
 * la rendre « pleine ».
 */
const LOUD_DB = -8

/** Ramène une valeur RMS en décibels. */
export function rmsToDecibels(rms) {
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity
}

/**
 * Convertit un RMS en intensité normalisée 0…1, sur une échelle en décibels.
 *
 * Une échelle LINÉAIRE serait inutilisable : la voix humaine occupe une plage
 * dynamique énorme, et une animation linéaire passerait de « immobile » à
 * « saturée » en un mot. L'échelle dB rend les nuances audibles visibles.
 */
export function rmsToLevel(rms) {
  if (!Number.isFinite(rms) || rms <= 0) return 0
  const db = rmsToDecibels(rms)
  if (db <= SILENCE_DB) return 0
  if (db >= LOUD_DB) return 1
  return (db - SILENCE_DB) / (LOUD_DB - SILENCE_DB)
}

/**
 * Lissage asymétrique : montée rapide, descente lente.
 *
 * C'est ce qui distingue une animation qui « respire » d'une animation qui
 * tremble. Une attaque instantanée rend l'attaque des consonnes ; une retombée
 * douce évite le clignotement entre deux mots. Même choix que les vumètres
 * professionnels, pour la même raison.
 *
 * `dt` est l'intervalle en secondes depuis la mesure précédente : le lissage suit
 * donc la cadence de l'affichage, et reste identique à 60 comme à 120 Hz.
 */
export function smoothLevel(previous, target, dt = 1 / 60) {
  const to = Math.max(0, Math.min(1, Number.isFinite(target) ? target : 0))
  const from = Number.isFinite(previous) ? previous : 0
  const rate = to > from ? 14 : 4.5 // montée ~4x plus rapide que la descente
  const k = 1 - Math.exp(-rate * Math.max(0.001, Math.min(0.25, dt)))
  return from + (to - from) * k
}

/**
 * Ouvre une mesure sur un flux audio.
 *
 * Rend un contrôle :
 *   • `level()`   — intensité lissée 0…1, lecture PURE (autant d'appels qu'on veut) ;
 *   • `peek()`    — identique à `level()`, nom explicite pour un second lecteur ;
 *   • `raw()`     — intensité non lissée de la dernière mesure ;
 *   • `energy`    — RMS brut (getter), pour le diagnostic ;
 *   • `mode`      — 'worklet' | 'analyser' | 'none', exposé pour être vérifiable ;
 *   • `ready`     — getter booléen : la mesure produit-elle des valeurs ?
 *   • `dispose()` — ferme contexte et nœuds. Idempotent.
 *
 * Ne lève jamais : en cas d'échec (contexte refusé, worklet indisponible via
 * CSP), rend un contrôle inerte à 0 et le signale par `ready === false`. Une
 * visualisation cassée ne doit pas empêcher une conversation de fonctionner.
 *
 * @param {MediaStream|null} stream
 * @param {{ audioContext?: AudioContext }} [options]
 */
export function createLevelMeter(stream, options = {}) {
  let context = null
  let ownsContext = false
  let source = null
  let worklet = null
  let analyser = null
  let buffer = null
  let rafId = 0
  let disposed = false
  let smoothed = 0
  let rawLevel = 0
  let energy = 0
  let mode = 'none'
  // Instant du dernier pas de lissage. Il appartient à la boucle de MESURE :
  // aucun lecteur ne le modifie, sinon deux consommateurs se voleraient le temps.
  let lastAdvanceAt = 0
  let tickCount = 0

  /**
   * Fait avancer le lissage d'un pas de temps réel.
   *
   * Appelée par la boucle de MESURE, une fois par échantillon : c'est la seule
   * cadence qui compte. Les lecteurs (`level`, `peek`) n'y touchent pas.
   */
  const advance = (now) => {
    const dt = lastAdvanceAt ? (now - lastAdvanceAt) / 1000 : 1 / 60
    lastAdvanceAt = now
    tickCount += 1
    smoothed = smoothLevel(smoothed, rawLevel, dt)
  }

  const meter = {
    get energy() {
      return energy
    },
    get mode() {
      return mode
    },
    get ready() {
      return mode !== 'none' && tickCount > 0
    },
    get ticks() {
      return tickCount
    },
    raw: () => rawLevel,
    /**
     * Lecture PURE du niveau lissé.
     *
     * Aucun effet de bord : lire deux fois de suite donne la même valeur.
     * C'est ce qui permet à plusieurs consommateurs — le rendu, la détection de
     * locuteur, les témoins — de lire le MÊME niveau au même instant.
     */
    peek: () => smoothed,
    /**
     * Alias historique de `peek()`.
     *
     * Il faisait autrefois avancer le lissage, ce qui donnait un résultat
     * différent au second appel de la même image : deux consommateurs se
     * volaient l'intégration du temps, et la forme montait moins vite que le son
     * qu'elle représentait. Le temps avance maintenant dans la boucle de mesure
     * (`advance`, appelée une fois par échantillon lu), jamais dans un lecteur.
     */
    level: () => smoothed,
    dispose: () => {
      if (disposed) return
      disposed = true
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      try {
        worklet?.port?.postMessage({ type: 'stop' })
        worklet?.port?.close()
      } catch {
        /* déjà fermé */
      }
      for (const node of [worklet, source, analyser]) {
        try {
          node?.disconnect()
        } catch {
          /* déjà déconnecté */
        }
      }
      // Ne fermer QUE le contexte créé ici : fermer celui d'un autre couperait un
      // flux qui ne nous appartient pas.
      if (ownsContext && context && context.state !== 'closed') {
        context.close().catch(() => {})
      }
      context = null
      source = null
      worklet = null
      analyser = null
      mode = 'none'
    },
  }

  if (!stream || typeof window === 'undefined') return meter

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext
  if (!AudioContextCtor) return meter

  try {
    context = options.audioContext ?? new AudioContextCtor()
    ownsContext = !options.audioContext
  } catch {
    return meter
  }

  /**
   * Repli commun aux deux chemins d'échec : un AnalyserNode lu en rAF.
   *
   * Il coûte plus cher que le Worklet, mais il fonctionne partout — y compris
   * là où une politique de sécurité interdit les URL `blob:` qu'exige
   * `addModule`.
   */
  const startAnalyserFallback = () => {
    try {
      analyser = context.createAnalyser()
      analyser.fftSize = 1024
      analyser.smoothingTimeConstant = 0.6
      buffer = new Float32Array(analyser.fftSize)
      source.connect(analyser)
      const tick = () => {
        if (disposed) return
        analyser.getFloatTimeDomainData(buffer)
        let sum = 0
        for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i]
        energy = Math.sqrt(sum / buffer.length)
        rawLevel = rmsToLevel(energy)
        advance(performance.now())
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
      mode = 'analyser'
    } catch {
      mode = 'none'
    }
  }

  const start = async () => {
    if (disposed) return

    // Un contexte créé hors d'un geste utilisateur démarre suspendu : sans ce
    // réveil il ne mesure rien, et l'onde resterait éteinte malgré une session
    // active. C'est le piège classique de Web Audio.
    if (context.state === 'suspended') {
      try {
        await context.resume()
      } catch {
        /* on tentera la mesure quand même */
      }
    }

    try {
      source = context.createMediaStreamSource(stream)
    } catch {
      // Piste déjà consommée ailleurs, ou flux sans piste audio exploitable.
      return
    }

    const workletSupported =
      typeof context.audioWorklet !== 'undefined' && typeof AudioWorkletNode !== 'undefined'

    if (workletSupported) {
      let moduleUrl = null
      try {
        moduleUrl = URL.createObjectURL(
          new Blob([LEVEL_WORKLET_SOURCE], { type: 'application/javascript' }),
        )
        await context.audioWorklet.addModule(moduleUrl)

        // Gain muet : le Worklet doit être « tiré » pour être évalué, donc relié
        // à la destination — mais à volume 0, afin qu'aucun son ne soit émis.
        const sink = context.createGain()
        sink.gain.value = 0

        worklet = new AudioWorkletNode(context, 'veyvro-level')
        worklet.port.onmessage = (event) => {
          if (disposed) return
          const rms = Number(event.data?.rms ?? 0)
          energy = Number.isFinite(rms) ? rms : 0
          rawLevel = rmsToLevel(energy)
          advance(performance.now())
        }
        source.connect(worklet)
        worklet.connect(sink)
        sink.connect(context.destination)
        mode = 'worklet'
        return
      } catch {
        // Repli. On ne remonte pas : l'absence de visualisation n'est pas une
        // raison d'interrompre la conversation.
        try {
          worklet?.disconnect()
        } catch {
          /* ignore */
        }
        worklet = null
      } finally {
        if (moduleUrl) URL.revokeObjectURL(moduleUrl)
      }
    }

    startAnalyserFallback()
  }

  void start()

  return meter
}

/**
 * Le processeur de mesure, exécuté dans le fil audio.
 *
 * Un RMS par bloc cumulé de 1024 échantillons — environ 21 ms à 48 kHz, assez
 * court pour suivre la parole, assez long pour ne pas inonder le fil principal.
 * Il s'arrête proprement quand on le lui demande, ou quand plus rien n'arrive
 * en entrée (`return false`), ce qui libère le processeur de lui-même.
 */
const LEVEL_WORKLET_SOURCE = `
class VeyvroLevel extends AudioWorkletProcessor {
  constructor() {
    super()
    this.acc = 0
    this.count = 0
    this.stopped = false
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stop') this.stopped = true
    }
  }
  process(inputs) {
    if (this.stopped) return false
    const input = inputs[0]
    if (!input || !input[0]) return true
    const channel = input[0]
    let sum = 0
    for (let i = 0; i < channel.length; i += 1) sum += channel[i] * channel[i]
    this.acc += sum
    this.count += channel.length
    if (this.count >= 1024) {
      this.port.postMessage({ rms: Math.sqrt(this.acc / this.count) })
      this.acc = 0
      this.count = 0
    }
    return true
  }
}
registerProcessor('veyvro-level', VeyvroLevel)
`
