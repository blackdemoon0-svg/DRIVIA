import { useEffect, useRef, useState } from 'react'

// Détection du locuteur, pour la visualisation du mode vocal.
//
// ─────────────────────────────────────────────────────────────────────────────
// LE PROBLÈME
//
// Les deux formes doivent basculer au bon moment : quand l'utilisateur parle, son
// onde doit dominer ; quand VEYVRO répond, la sienne. Se tromper d'état est
// immédiatement visible — l'interface annonce « Vous parlez » pendant que la
// machine parle.
//
// ─────────────────────────────────────────────────────────────────────────────
// LA SOLUTION, ET POURQUOI ELLE NE SIMULE RIEN
//
// Deux signaux RÉELS, jamais un minuteur :
//
//   1. Le niveau mesuré de chaque flux — signal principal, quelques dizaines de
//      millisecondes de latence.
//   2. Les transcriptions du fournisseur — elles NOMMENT le locuteur
//      (`session.input_transcript.*` = utilisateur) et servent à tenir l'état
//      quand une réponse est brève : deux mots peuvent se terminer avant que le
//      niveau ne soit retombé.
//
// Le silence n'ouvre jamais un état : sans parole mesurée ni transcription
// récente, on retombe sur « en attente ». Une animation qui prétendrait que
// quelqu'un parle dans le silence serait précisément ce qui est interdit.
//
// ─────────────────────────────────────────────────────────────────────────────
// L'HYSTÉRÉSIS
//
// Comparer deux niveaux instantanés fait clignoter l'état quand les deux flux
// sont proches (écho, haut-parleur, chevauchement). On garde donc l'état pendant
// `HOLD_MS`, et on ne change que si l'autre locuteur domine franchement
// (`SWITCH_MARGIN`). Même principe que la détection d'activité vocale en
// téléphonie.

/** Durée pendant laquelle un locuteur garde la main après sa dernière parole. */
const HOLD_MS = 900

/** Écart de niveau nécessaire pour changer de locuteur. */
const SWITCH_MARGIN = 0.12

/** En dessous, pas de parole. */
const SPEAK_THRESHOLD = 0.06

/**
 * Fonction PURE : tout ce qui décide est passé en argument, donc testable sans
 * navigateur ni flux réel.
 *
 * @param {{
 *   userLevel: number,
 *   assistantLevel: number,
 *   transcriptRole: 'user'|'assistant'|null,
 *   sinceTranscript: number,   // ms depuis la dernière transcription (Infinity si aucune)
 *   active: boolean,
 *   previous: 'user'|'assistant'|'idle',
 *   sincePrevious: number,     // ms depuis le dernier changement d'état
 * }} input
 * @returns {'user'|'assistant'|'idle'}
 */
export function resolveSpeaker({
  userLevel,
  assistantLevel,
  transcriptRole = null,
  sinceTranscript = Infinity,
  active,
  previous = 'idle',
  sincePrevious = Infinity,
}) {
  if (!active) return 'idle'

  const u = Number.isFinite(userLevel) ? Math.max(0, userLevel) : 0
  const a = Number.isFinite(assistantLevel) ? Math.max(0, assistantLevel) : 0

  const userSpeaking = u > SPEAK_THRESHOLD
  const assistantSpeaking = a > SPEAK_THRESHOLD
  const recentTranscript = sinceTranscript < HOLD_MS

  // ── 1. Une transcription fraîche nomme le locuteur ──
  // Elle ne suffit pas seule : un texte peut arriver alors que le son est déjà
  // fini. On l'accepte donc si le niveau correspond, ou si elle est très récente
  // (le temps que le niveau suive).
  if (
    recentTranscript &&
    transcriptRole === 'user' &&
    (userSpeaking || sinceTranscript < 350) &&
    u >= a
  ) {
    return 'user'
  }
  if (
    recentTranscript &&
    transcriptRole === 'assistant' &&
    (assistantSpeaking || sinceTranscript < 350) &&
    a >= u
  ) {
    return 'assistant'
  }

  // ── 2. Personne ne parle mesurablement ──
  if (!userSpeaking && !assistantSpeaking) {
    // On garde brièvement l'état précédent pour ne pas clignoter entre deux
    // mots, puis on revient à l'attente. `sincePrevious` est le garde-fou : sans
    // lui, l'état resterait bloqué indéfiniment après une phrase.
    if (previous !== 'idle' && sincePrevious < HOLD_MS) return previous
    return 'idle'
  }

  // ── 3. Un seul parle : aucun doute ──
  if (userSpeaking && !assistantSpeaking) return 'user'
  if (assistantSpeaking && !userSpeaking) return 'assistant'

  // ── 4. Les deux parlent : l'hystérésis tranche ──
  if (previous === 'user' && a > u + SWITCH_MARGIN) return 'assistant'
  if (previous === 'assistant' && u > a + SWITCH_MARGIN) return 'user'
  if (previous === 'user' || previous === 'assistant') return previous
  return u >= a ? 'user' : 'assistant'
}

/**
 * Suit le locuteur en continu et rend l'état à afficher.
 *
 * Les niveaux sont LUS à chaque tour via des fonctions, jamais stockés dans un
 * état React : mettre à jour un état 60 fois par seconde relancerait le rendu de
 * tout l'arbre du composeur, pendant une conversation audio en cours.
 *
 * `onLevels` reçoit les deux niveaux lus — c'est ce qui permet à la
 * visualisation de ne pas ouvrir deux boucles concurrentes.
 */
export function useSpeakerDetection({ userMeter, assistantMeter, transcript, active, onLevels }) {
  const [speaking, setSpeaking] = useState('idle')
  const stateRef = useRef({ speaker: 'idle', since: 0 })
  const transcriptRef = useRef({ role: null, at: 0 })
  const onLevelsRef = useRef(onLevels)
  onLevelsRef.current = onLevels

  // La dernière transcription est suivie par ref : le tableau change à chaque
  // fragment, l'effet ne doit pas se recréer pour autant.
  useEffect(() => {
    if (!Array.isArray(transcript) || transcript.length === 0) return
    const last = transcript[transcript.length - 1]
    if (!last || typeof last.role !== 'string') return
    transcriptRef.current = { role: last.role, at: Date.now() }
  }, [transcript])

  useEffect(() => {
    if (!active) {
      setSpeaking('idle')
      stateRef.current = { speaker: 'idle', since: 0 }
      return undefined
    }

    let timer = 0
    let stopped = false

    const tick = () => {
      if (stopped) return
      const now = Date.now()
      // `peek()` et non `level()` : la détection OBSERVE, elle ne fait pas
      // avancer le lissage. Interroger à 20 Hz avec `level()` retarderait la
      // montée de la forme dessinée à 60 Hz — les deux lectures se voleraient
      // l'intégration du temps. Repli sur `level()` pour un analyseur qui
      // n'exposerait pas `peek()`.
      const read = (meter) =>
        typeof meter?.peek === 'function' ? meter.peek() : meter?.level?.() ?? 0
      const userLevel = read(userMeter)
      const assistantLevel = read(assistantMeter)
      const { role, at } = transcriptRef.current
      const sinceTranscript = at ? now - at : Infinity

      onLevelsRef.current?.({ user: userLevel, assistant: assistantLevel })

      const next = resolveSpeaker({
        userLevel,
        assistantLevel,
        transcriptRole: role,
        sinceTranscript,
        active: true,
        previous: stateRef.current.speaker,
        sincePrevious: stateRef.current.since ? now - stateRef.current.since : Infinity,
      })

      if (next !== stateRef.current.speaker) {
        stateRef.current = { speaker: next, since: now }
        setSpeaking(next)
      }

      // 20 Hz suffit : un changement de locuteur n'est pas une animation, et
      // interroger à 60 Hz ne rendrait pas l'état plus juste.
      timer = window.setTimeout(tick, 50)
    }

    tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, userMeter, assistantMeter])

  return speaking
}
