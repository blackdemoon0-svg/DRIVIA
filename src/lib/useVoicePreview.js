import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchVoicePreviewSdp } from './chatApi'
import { createSilentInputTrack, inputTrackState } from './silentInput'
import {
  classifyPreviewSignal,
  classifyProviderEvents,
  describeProviderEvents,
  readInboundAudioStats,
} from './previewSignal'
import { describeSdp } from '../../server/webrtc/sdp.js'
import { createTraceId } from '../../server/webrtc/trace.js'

/**
 * Aperçu audio d'une voix, joué depuis une VRAIE session GPT-Live.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI PAS UN FICHIER MP3, NI UN TTS GÉNÉRIQUE
 * ─────────────────────────────────────────────────────────────────────────────
 * Les voix de GPT-Live (brise, vesper, quartz…) ne sont PAS celles de l'endpoint
 * de synthèse (alloy, nova, onyx…). Un échantillon rendu par un autre modèle
 * ferait choisir une voix sur la foi d'une autre : c'est exactement le mensonge
 * que l'ancien message refusait d'afficher.
 *
 * On ouvre donc une session Live avec le modèle et `audio.output.voice` de la
 * conversation, on enregistre la première phrase du modèle, puis on ferme la
 * session immédiatement. Ce qu'on entend est ce qu'on aura.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  LE CACHE EST LE CŒUR DU DISPOSITIF
 * ─────────────────────────────────────────────────────────────────────────────
 * Chaque écoute coûte une session facturée. Un échantillon est donc enregistré
 * UNE fois, gardé en mémoire, puis rejoué gratuitement autant de fois que
 * l'utilisateur le souhaite — y compris après avoir appuyé sur « arrêter ».
 *
 * C'est ce que fait `recordingsRef` : une `Map` voiceId → URL de blob. Le
 * lecteur d'un rejeu est un `<audio>` distinct du flux temps réel, et il n'ouvre
 * AUCUNE session.
 */

/** Assez pour une phrase courte ; au-delà, on coupe et on garde ce qu'on a. */
const MAX_SAMPLE_MS = 6_000

/**
 * Marge après la dernière syllabe du modèle.
 *
 * Couper une voix en pleine syllabe donne un échantillon inutilisable. On attend
 * donc la fin de la transcription de sortie, plus cette marge — le temps que le
 * tampon audio côté navigateur se vide.
 */
const TAIL_AFTER_SPEECH_MS = 700
/** Combien de temps attendre la collecte ICE avant d'abandonner. */
const ICE_GATHERING_TIMEOUT_MS = 5000

/**
 * Attend la fin de la collecte ICE, en distinguant succès et expiration.
 *
 * Reproduit volontairement la version de `useVoiceLive` : deux implémentations
 * divergentes du même besoin finissent toujours par diverger sur le cas limite.
 */
function waitForIceGathering(pc) {
  return new Promise((resolve) => {
    // Aucun état ICE exposé : il n'y a rien à attendre, et attendre quand même
    // ajouterait cinq secondes à chaque aperçu pour un résultat identique.
    if (typeof pc?.iceGatheringState !== 'string') return resolve({ complete: false })
    let settled = false
    const finish = (complete) => {
      if (settled) return
      settled = true
      pc.removeEventListener?.('icegatheringstatechange', check)
      resolve({ complete })
    }
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish(true)
    }
    if (pc.iceGatheringState === 'complete') return finish(true)
    pc.addEventListener?.('icegatheringstatechange', check)
    setTimeout(() => finish(pc.iceGatheringState === 'complete'), ICE_GATHERING_TIMEOUT_MS)
  })
}

/** Le temps de négocier la session (`/api/voice-preview`). */
const NEGOTIATION_TIMEOUT_MS = 20_000
/** Silence toléré après la réponse avant d'abandonner : le modèle doit parler. */
const SILENCE_TIMEOUT_MS = 8_000
/**
 * Délai laissé au `MediaRecorder` pour livrer son dernier fragment après
 * `stop()`. `ondataavailable` est asynchrone : construire le Blob avant son
 * arrivée produit un fichier vide. On attend `onstop`, avec ce garde-fou.
 */
const RECORDER_STOP_TIMEOUT_MS = 1_500

/** Le navigateur sait-il faire du WebRTC ? (l'enregistrement est optionnel) */
function webrtcSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection === 'function' &&
    typeof window.Audio === 'function'
  )
}

function recorderSupported() {
  return typeof window !== 'undefined' && typeof window.MediaRecorder === 'function'
}

/** Conteneur accepté par le plus de navigateurs pour un blob joué aussitôt. */
function recorderMimeType() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
  for (const type of candidates) {
    if (recorderSupported() && MediaRecorder.isTypeSupported?.(type)) return type
  }
  return ''
}

/**
 * Message affichable pour un refus de lecture.
 *
 * Le cas dominant est l'autoplay : le navigateur refuse de démarrer un son sans
 * geste utilisateur récent. Le dire explicitement est la seule façon pour
 * l'utilisateur de savoir qu'il doit recliquer — un silence sans message est
 * indiscernable d'une panne.
 */
function playbackErrorMessage(error) {
  const name = error?.name ?? ''
  if (name === 'NotAllowedError') {
    return "Le navigateur a bloqué la lecture automatique. Cliquez sur ▶ à nouveau. / The browser blocked audio playback. Click ▶ again."
  }
  if (name === 'NotSupportedError') {
    return "Le format audio de cet aperçu n'est pas pris en charge par ce navigateur."
  }
  return "Le son de l'aperçu n'a pas pu démarrer. Réessayez."
}

export function useVoicePreview({ accessToken } = {}) {
  const [playingId, setPlayingId] = useState(null)
  // Mesure RÉELLE de ce qui sort de l'aperçu (connexion, piste, données,
  // signal, lecture). Remplace les indices trompeurs (`ontrack`, `paused`).
  const [signal, setSignal] = useState(null)
  // Ce que le FOURNISSEUR a dit : démarré, en train de parler, en erreur.
  // Sans cela, « il n'émet rien » et « le navigateur ne joue pas » ont le même
  // symptôme — un silence — et le diagnostic se trompe de coupable.
  const [providerEvents, setProviderEvents] = useState(null)
  // État de la piste d'entrée silencieuse : { present, live, muted }.
  const [inputTrack, setInputTrack] = useState(null)
  const [loadingId, setLoadingId] = useState(null)
  const [error, setError] = useState(null)
  // Code machine de la dernière erreur (missing_api_key, preview_daily_limit…),
  // pour que l'interface et le diagnostic puissent nommer la cause exacte.
  const [errorCode, setErrorCode] = useState(null)

  // Session en cours (WebRTC + enregistreur) — une seule à la fois.
  const sessionRef = useRef(null)
  // Cache des échantillons déjà obtenus : voiceId → URL de blob. Rejouer ne
  // rouvre AUCUNE session, donc ne coûte rien.
  const recordingsRef = useRef(new Map())
  // Dernière étape réussie du parcours d'aperçu. Rend le diagnostic possible
  // sans journaliser ni le SDP, ni une clé : un seul mot, jamais une valeur.
  const lastStageRef = useRef('idle')
  // Annule le garde-fou de silence depuis `attemptPlay` (portée différente).
  const cancelSilenceRef = useRef(null)
  // Arrête le sondage de signal de la session en cours.
  const stopSignalRef = useRef(null)
  // Vrai tant qu'une ouverture d'aperçu est en vol : empêche deux sessions
  // facturées pour un seul geste de l'utilisateur.
  const inFlightRef = useRef(false)
  // Élément qui joue un rejeu (distinct du flux temps réel).
  const replayRef = useRef(null)
  const timersRef = useRef([])
  const mountedRef = useRef(true)

  const clearTimers = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer.handle ?? timer)
    timersRef.current = []
  }, [])

  /** Ferme la session en cours. Le cache de rejeu n'est PAS touché. */
  const closeSession = useCallback(() => {
    clearTimers()
    // Le sondage de signal doit cesser AVANT `pc.close()` : sinon la prochaine
    // itération interroge une connexion morte.
    try {
      stopSignalRef.current?.()
    } catch {
      /* déjà arrêté */
    }
    stopSignalRef.current = null
    const session = sessionRef.current
    sessionRef.current = null
    if (!session) return
    try {
      // Coupe l'oscillateur ET ferme le contexte : un `AudioContext` oublié
      // garde un graphe audio vivant pour toute la durée de vie de la page.
      session.silentInput?.stop?.()
    } catch {
      /* déjà arrêté */
    }
    if (mountedRef.current) setInputTrack(null)
    try {
      session.recorder?.state === 'recording' && session.recorder.stop()
    } catch {
      /* déjà arrêté */
    }
    try {
      session.pc?.close?.()
    } catch {
      /* déjà fermé */
    }
    if (session.element) {
      try {
        session.element.pause?.()
      } catch {
        /* rien à arrêter */
      }
      session.element.srcObject = null
    }
  }, [clearTimers])

  const stopReplay = useCallback(() => {
    const element = replayRef.current
    replayRef.current = null
    if (!element) return
    try {
      element.pause?.()
    } catch {
      /* rien à arrêter */
    }
    element.currentTime = 0
  }, [])

  // Nettoyage complet au démontage : sessions ET URLs de blob.
  useEffect(() => {
    mountedRef.current = true
    const recordings = recordingsRef.current
    return () => {
      mountedRef.current = false
      closeSession()
      stopReplay()
      for (const url of recordings.values()) URL.revokeObjectURL(url)
      recordings.clear()
    }
  }, [closeSession, stopReplay])

  /** Arrête tout ce qui joue, sans oublier le cache. */
  const stop = useCallback(() => {
    closeSession()
    stopReplay()
    if (mountedRef.current) {
      setPlayingId(null)
      setLoadingId(null)
    }
  }, [closeSession, stopReplay])

  /** Rejoue un échantillon déjà enregistré. Aucun appel réseau. */
  const replay = useCallback((voiceId, url) => {
    stopReplay()
    const element = new Audio()
    replayRef.current = element
    element.src = url
    element.onended = () => {
      if (mountedRef.current) setPlayingId(null)
    }
    element.onerror = () => {
      if (mountedRef.current) {
        setPlayingId(null)
        setError("L'aperçu n'a pas pu être relu.")
      }
    }
    element.play?.().catch(() => {
      if (mountedRef.current) {
        setPlayingId(null)
        setError("Le navigateur a refusé de lire l'aperçu.")
      }
    })
  }, [stopReplay])

  const play = useCallback(
    async (voiceId) => {
      if (!voiceId) return { ok: false }

      // 1. Déjà enregistré : rejeu gratuit, ou arrêt si c'est celui qui joue.
      const cached = recordingsRef.current.get(voiceId)
      if (cached) {
        if (playingId === voiceId) {
          stopReplay()
          setPlayingId(null)
          return { ok: true }
        }
        setError(null)
        setErrorCode(null)
        setLoadingId(null)
        setPlayingId(voiceId)
        replay(voiceId, cached)
        return { ok: true, replayed: true }
      }

      // 2. Un chargement ou une écoute est en cours sur cette voix : on arrête.
      if (playingId === voiceId || loadingId === voiceId) {
        stop()
        return { ok: true }
      }

      // 2bis. Une ouverture est DÉJÀ en cours sur une autre voix.
      //
      // Sans cette garde, un double-clic ou un changement de voix pendant le
      // chargement ouvrait deux sessions GPT-Live : les deux étaient facturées,
      // et la seconde écrasait `sessionRef`, rendant la première impossible à
      // fermer. Mesuré : deux POST pour un seul clic utilisateur — c'est ce que
      // montraient les journaux du serveur.
      // La garde est ARMÉE APRÈS les contrôles qui retournent tôt : armée trop
      // tôt, un simple refus de support bloquerait définitivement tous les
      // aperçus, le `finally` ne couvrant pas les sorties qui le précèdent.
      if (inFlightRef.current) {
        return { ok: false, busy: true }
      }

      if (!webrtcSupported()) {
        setError("Ce navigateur ne peut pas lire d'aperçu vocal.")
        return { ok: false }
      }

      // Une autre voix joue : on la coupe avant d'en ouvrir une nouvelle.
      stop()

      setError(null)
      setErrorCode(null)
      setLoadingId(voiceId)

      const session = {
        voiceId,
        pc: null,
        element: null,
        recorder: null,
        chunks: [],
        mimeType: recorderMimeType(),
        silentInput: null,
        settled: false,
      }
      sessionRef.current = session

      /**
       * Tente la lecture, et SIGNALE l'échec au lieu de l'avaler.
       *
       * Avant : `element.play?.().catch(() => {})`. Un refus d'autoplay — le cas
       * le plus courant — ne produisait donc ni son ni message : l'interface
       * restait sur un chargement perpétuel, puis s'arrêtait en silence. C'est
       * exactement ce qui rendait ce défaut invisible au diagnostic.
       */
      const attemptPlay = (element) => {
        let result
        try {
          result = element.play?.()
        } catch (error) {
          abandon(playbackErrorMessage(error), 'playback_blocked')
          return
        }
        if (result && typeof result.catch === 'function') {
          result.then(
            () => {
              lastStageRef.current = 'playing'
              // Le son démarre réellement : l'état « en écoute » doit le dire,
              // et le chargement doit cesser.
              if (mountedRef.current) {
                setLoadingId(null)
                setPlayingId(voiceId)
              }
              cancelSilenceRef.current?.()
            },
            (error) => {
              abandon(playbackErrorMessage(error), 'playback_blocked')
            },
          )
        }
      }

      /** Ferme la session et rend la main, sans jamais laisser de ressource. */
      const abandon = (message, code = null) => {
        if (session.settled) return
        session.settled = true
        closeSession()
        if (mountedRef.current) {
          setLoadingId(null)
          setPlayingId(null)
          if (message) setError(message)
          setErrorCode(code)
        }
      }

      // Armée ici, et non plus tôt : entre ce point et le `try`, il n'y a que
      // des définitions de références et de fonctions, qui ne peuvent pas lever.
      // Tout ce qui suit est couvert par le `finally` qui la relâche.
      inFlightRef.current = true

      try {
        const pc = new RTCPeerConnection()
        session.pc = pc

        const element = new Audio()
        element.autoplay = true
        session.element = element

        /**
         * ── MESURE RÉELLE DU SIGNAL ───────────────────────────────────────────
         *
         * `ontrack` et `paused === false` ne prouvent rien : une piste peut être
         * négociée sans transporter un octet, et un élément peut « jouer » un
         * flux vide. Le seul témoin fiable est `getStats()` : il compte les
         * octets et les paquets réellement reçus, et expose le niveau audio.
         *
         * On l'interroge toutes les 400 ms pendant la session, et on retient le
         * MEILLEUR état atteint — un échantillon pris au mauvais instant dirait
         * « rien » alors que le son est passé juste après.
         */
        let best = { connected: false, stats: null, playedSeconds: 0 }
        let baseTime = null
        let closed = false

        const sample = async () => {
          if (closed) return
          const stats = pc.getStats ? readInboundAudioStats(await pc.getStats().catch(() => null)) : null
          const receivers = pc.getReceivers?.() ?? []
          const track = receivers.find((r) => r?.track?.kind === 'audio')?.track ?? null

          // Progression réelle dans le média : c'est la seule preuve que
          // l'élément rend quelque chose, indépendamment de `paused`.
          if (baseTime === null && typeof element.currentTime === 'number') baseTime = element.currentTime
          const avance = typeof element.currentTime === 'number' && baseTime !== null ? element.currentTime - baseTime : 0

          const connected = pc.connectionState === 'connected' || pc.connectionState === 'completed'
          best = {
            connected: best.connected || connected,
            // On garde la mesure la plus riche : des octets déjà vus ne
            // redeviennent pas « zéro » parce qu'un échantillon tombe entre
            // deux paquets.
            stats:
              stats?.found && (stats.bytesReceived > (best.stats?.bytesReceived ?? 0) || !best.stats)
                ? stats
                : best.stats,
            playedSeconds: Math.max(best.playedSeconds, avance),
          }

          if (mountedRef.current) {
            setSignal(
              classifyPreviewSignal({
                connected: best.connected,
                track,
                stats: best.stats,
                // On transmet l'état BRUT de l'élément : `paused` est une
                // propriété du navigateur, pas une interprétation. La classer
                // ici reviendrait à juger deux fois la même chose.
                element: {
                  paused: element.paused,
                  volume: element.volume,
                  muted: element.muted,
                },
                playedSeconds: best.playedSeconds,
              }),
            )
          }
        }

        // Une première mesure immédiate : sans elle, une session très courte
        // n'aurait aucun relevé.
        void sample()
        const sampleTimer = setInterval(() => void sample(), 400)
        timersRef.current.push({ id: 'signal', handle: sampleTimer })

        // ── DÉVERROUILLAGE AUDIO, DANS LE GESTE ──────────────────────────────
        //
        // C'est ici que se jouait la cause du silence. `play()` n'est appelé
        // qu'à `ontrack`, c'est-à-dire APRÈS : création de l'offre, collecte ICE
        // (jusqu'à 5 s), aller-retour serveur, puis `setRemoteDescription`. Or
        // un navigateur n'accorde l'activation utilisateur que quelques secondes
        // après le clic : au moment de l'appel, la fenêtre est souvent fermée et
        // `play()` est rejeté avec `NotAllowedError`.
        //
        // Cette promesse est rejetée (le média n'a pas encore de piste), mais
        // l'APPEL lui-même est ce qui compte : il a lieu pendant le geste, sur
        // CET élément, et marque l'élément comme autorisé à jouer ensuite.
        // Mesuré : sans cet appel, `play()` échouait silencieusement et l'aperçu
        // restait muet en affichant un chargement perpétuel.
        try {
          const unlock = element.play?.()
          if (unlock && typeof unlock.catch === 'function') unlock.catch(() => {})
        } catch {
          /* le déverrouillage ne doit jamais faire échouer l'aperçu */
        }

        /**
         * Fin normale : on a de quoi juger.
         *
         * L'ordre est impératif — `recorder.stop()`, PUIS on attend `onstop`
         * avant de bâtir le Blob. `ondataavailable` est livré de façon
         * asynchrone ; construire le Blob juste après `stop()` donne un fichier
         * vide, ce qui rendait le rejeu impossible.
         */
        const finalize = () => {
          if (session.settled) return
          session.settled = true

          const commit = () => {
            const { chunks, mimeType } = session
            if (chunks.length > 0) {
              const blob = new Blob(chunks, mimeType ? { type: mimeType } : undefined)
              const previous = recordingsRef.current.get(voiceId)
              const url = URL.createObjectURL(blob)
              recordingsRef.current.set(voiceId, url)
              if (previous) URL.revokeObjectURL(previous)
            }
            closeSession()
            if (mountedRef.current) {
              setLoadingId(null)
              // Plus rien ne joue : la session vient d'être fermée. On ne
              // prétend donc PAS être en lecture. C'est le cache qui signale
              // l'échantillon (pastille) et rend le clic suivant gratuit.
              //
              // Avant, on posait `playingId = voiceId` quand l'échantillon
              // était en cache : le bouton affichait « ■ Arrêter » alors que le
              // son était fini, et le premier clic sur ▶ exécutait la branche
              // « déjà en lecture → arrêter ». Il fallait cliquer DEUX fois
              // pour réécouter, sans qu'aucun son ne sorte au premier clic.
              setPlayingId(null)
            }
          }

          const recorder = session.recorder
          if (!recorder || recorder.state === 'inactive') {
            commit()
            return
          }

          // `onstop` est le seul signal fiable : il arrive APRÈS le dernier
          // `ondataavailable`. Le garde-fou empêche un navigateur fautif de
          // bloquer l'interface pour toujours.
          let committed = false
          let stopGuard = null
          const finishOnce = () => {
            if (committed) return
            committed = true
            if (stopGuard) clearTimeout(stopGuard)
            commit()
          }
          recorder.addEventListener?.('stop', finishOnce)
          recorder.onstop = finishOnce
          try {
            recorder.stop()
          } catch {
            finishOnce()
            return
          }
          stopGuard = setTimeout(finishOnce, RECORDER_STOP_TIMEOUT_MS)
        }

        pc.ontrack = (event) => {
          const [stream] = event.streams ?? []
          if (!stream) return

          // La piste est arrivée : on le consigne. C'est l'étape qui prouve que
          // le WebRTC a bien abouti, et celle qui manquait au diagnostic.
          lastStageRef.current = 'ontrack'

          // Le son temps réel : c'est lui qui rend l'aperçu audible tout de suite.
          element.srcObject = stream
          attemptPlay(element)

          // L'enregistrement n'est qu'un bonus (rejeu gratuit). Son échec ne
          // doit pas priver l'utilisateur de l'écoute en direct.
          if (!recorderSupported()) return
          try {
            const recorder = new MediaRecorder(stream, session.mimeType ? { mimeType: session.mimeType } : undefined)
            session.recorder = recorder
            const chunks = session.chunks
            recorder.ondataavailable = (chunk) => {
              if (chunk.data?.size) chunks.push(chunk.data)
            }
            recorder.start()
          } catch {
            session.recorder = null
          }
        }


        /**
         * ── PISTE D'ENTRÉE : DU SILENCE, JAMAIS LE MICROPHONE ─────────────────
         *
         * L'offre était `recvonly` : aucune piste d'entrée. Or la documentation
         * GPT-Live demande de « keep input audio running, including silence
         * before the caller speaks », et de garder la piste d'entrée ACTIVE.
         *
         * On envoie donc une piste silencieuse fabriquée localement (oscillateur
         * à gain nul → `MediaStreamAudioDestinationNode`). Aucune demande
         * d'autorisation micro : écouter une voix ne justifie pas d'en capter.
         */
        const transceiver = pc.addTransceiver('audio', { direction: 'sendrecv' })
        let silentInput = null
        try {
          silentInput = await createSilentInputTrack()
          if (silentInput?.track) {
            session.silentInput = silentInput
            // `replaceTrack` garde une seule section `m=audio` : ajouter une
            // piste créerait une seconde section et un flux à deux directions.
            await transceiver.sender.replaceTrack(silentInput.track)
            lastStageRef.current = 'input_track'
            if (mountedRef.current) setInputTrack(inputTrackState(silentInput.track))
          }
        } catch {
          // Sans piste, l'aperçu reste possible : on ne prive pas l'utilisateur
          // de l'écoute parce qu'un détail de transport a échoué.
          silentInput = null
        }

        /**
         * ── LE CANAL D'ÉVÉNEMENTS DU FOURNISSEUR ──────────────────────────────
         *
         * Le mode conversation en ouvre un (`oai-events`) et c'est par lui qu'il
         * apprend que la session a démarré et que le modèle parle. L'aperçu n'en
         * avait aucun : il négociait donc une session à l'aveugle, sans jamais
         * savoir si le fournisseur avait accepté, échoué, ou renoncé à parler.
         *
         * On n'en garde que des CATÉGORIES et des COMPTEURS : le contenu d'un
         * événement ne quitte jamais le navigateur et n'est jamais journalisé.
         */
        /**
         * Fermeture APRÈS l'extrait, pas après un délai fixe.
         *
         * Le minuteur de capture coupe à 6 s quoi qu'il arrive : si le modèle
         * parle encore, on tronque la voix ; s'il n'a pas commencé, on paie 6 s
         * de silence. Chaque transcription de sortie repousse donc la fermeture
         * d'une marge courte — la session se referme quand la voix s'est tue.
         */
        let tailTimer = null
        const scheduleCloseAfterSpeech = () => {
          if (tailTimer) clearTimeout(tailTimer)
          tailTimer = setTimeout(() => finalize(), TAIL_AFTER_SPEECH_MS)
          timersRef.current.push({ id: 'tail', handle: tailTimer })
        }

        const evenementsVus = []
        let canal = null
        try {
          canal = pc.createDataChannel('oai-events')
          canal.addEventListener('message', (message) => {
            let type = null
            try {
              const charge = JSON.parse(message.data)
              type = typeof charge?.type === 'string' ? charge.type : null
            } catch {
              return
            }
            if (!type) return
            evenementsVus.push(type)
            // Le modèle parle : on repousse la fermeture pour ne pas le couper.
            if (type === 'session.output_transcript.delta') scheduleCloseAfterSpeech()
            if (mountedRef.current) setProviderEvents(classifyProviderEvents(evenementsVus))
            if (type === 'error') lastStageRef.current = 'provider_error'
          })
          canal.addEventListener('open', () => {
            lastStageRef.current = 'events_open'
          })
        } catch {
          /* sans canal, l'aperçu reste possible : on perd seulement la visibilité */
        }

        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        // ── Attente de la collecte ICE ───────────────────────────────────────
        // Elle était TOTALEMENT ABSENTE ici : le SDP était lu juste après
        // `setLocalDescription`, donc avant que le moindre candidat réseau ne
        // soit réuni. Une offre sans candidat n'aboutit à aucune connexion —
        // et le serveur la refuse désormais explicitement plutôt que de la
        // transmettre au fournisseur.
        await waitForIceGathering(pc)

        const negotiationTimer = setTimeout(
          () => abandon("L'aperçu vocal n'a pas répondu à temps."),
          NEGOTIATION_TIMEOUT_MS,
        )
        timersRef.current.push({ id: 'negotiation', handle: negotiationTimer })

        // Lu APRÈS la collecte, sur `localDescription` (état négocié), et
        // vérifié avant l'envoi : rien ne part si l'offre est inutilisable.
        const localSdp = pc.localDescription?.sdp ?? null
        const shape = describeSdp(localSdp)
        const trace = createTraceId()
        if (!localSdp || !shape.hasAudio || shape.candidates === 0) {
          throw new Error(
            "La préparation du réseau audio a pris trop de temps. Réessayez. / Audio networking timed out.",
          )
        }

        // L'offre part maintenant : c'est la première étape qui dépend du réseau.
        lastStageRef.current = 'offer_sent'
        const answer = await fetchVoicePreviewSdp(session.voiceId, localSdp, {
          accessToken,
          trace,
        })
        clearTimeout(negotiationTimer)

        if (!answer?.sdp) {
          abandon("L'aperçu vocal n'a pas pu être ouvert.")
          return { ok: false }
        }

        lastStageRef.current = 'answer_applied'
        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })

        // Le serveur a ouvert une session facturée : on la referme au plus vite.
        const captureTimer = setTimeout(() => finalize(), MAX_SAMPLE_MS)
        timersRef.current.push({ id: 'capture', handle: captureTimer })

        // ── Garde-fou de silence ─────────────────────────────────────────────
        // Il n'était levé QUE si l'état était déjà `connected` à cet instant
        // précis. Or `connectionState` devient `connected` APRÈS — donc le
        // minuteur n'était jamais annulé : à +8 s, une session qui jouait
        // parfaitement était fermée et remplacée par « Cette voix n'a envoyé
        // aucun son ». L'utilisateur voyait un échec alors que le son passait.
        //
        // Désormais il est annulé dès qu'une piste arrive (`ontrack`) OU dès que
        // la connexion s'établit — les deux signaux qui prouvent que le média
        // circule. Le minuteur reste armé pour le cas où rien n'arrive.
        let silenceTimer = null
        const cancelSilenceGuard = () => {
          if (silenceTimer) {
            clearTimeout(silenceTimer)
            silenceTimer = null
          }
        }
        cancelSilenceRef.current = cancelSilenceGuard
        // Le sondage s'arrête avec la session : une boucle qui survit à un
        // `pc.close()` interroge un objet mort et fait lever `getStats()`.
        stopSignalRef.current = () => {
          closed = true
          clearInterval(sampleTimer)
        }
        silenceTimer = setTimeout(() => {
          silenceTimer = null
          abandon(
            "Cette voix n'a envoyé aucun son. Réessayez. / This voice sent no audio.",
            'no_audio',
          )
        }, SILENCE_TIMEOUT_MS)
        timersRef.current.push({ id: 'silence', handle: silenceTimer })

        // Signal 1 : la connexion WebRTC est établie.
        pc.onconnectionstatechange = () => {
          if (
            pc.connectionState === 'connected' ||
            pc.connectionState === 'completed'
          ) {
            lastStageRef.current = 'connected'
            cancelSilenceGuard()
            return
          }
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            abandon(
              "La connexion audio avec la voix a échoué. Réessayez. / The audio connection failed.",
              'connection_failed',
            )
          }
        }

        // Signal 2 : une piste est déjà là (ontrack a pu précéder).
        if (pc.getReceivers?.().some?.((r) => r.track)) {
          cancelSilenceGuard()
          lastStageRef.current = 'ontrack'
        }

        // Signal 3 : la connexion est DÉJÀ établie au moment où l'on s'inscrit.
        // `connectionState` peut passer à `connected` pendant
        // `setRemoteDescription`, avant que ce gestionnaire n'existe : sans cette
        // vérification, l'étape restait bloquée sur `answer_applied` et le
        // garde-fou n'était pas annulé.
        if (pc.connectionState === 'connected' || pc.connectionState === 'completed') {
          lastStageRef.current = 'connected'
          cancelSilenceGuard()
        }

        return { ok: true }
      } catch (err) {
        // ── Une cause serveur ne doit JAMAIS être remplacée par un texte générique.
        //
        // Avant, tout échec affichait « L'aperçu vocal n'a pas pu être joué. »
        // Un « clé du fournisseur absente » (503 missing_api_key), une limite
        // atteinte (429) ou un compteur indisponible (503 limiter_unavailable)
        // devenaient donc indiscernables d'une panne réseau : impossible de savoir
        // quoi réparer. On transmet le message du serveur, qui est déjà rédigé pour
        // l'utilisateur, et on ne garde le texte générique que si la cause est
        // réellement inconnue.
        if (err?.name === 'AbortError') {
          abandon(null)
          return { ok: false }
        }
        const cause =
          typeof err?.message === 'string' && err.message.trim() && err.name === 'VoiceApiError'
            ? err.message
            : "L'aperçu vocal n'a pas pu être joué."
        abandon(cause, err?.code ?? null)
        return { ok: false, error: cause, code: err?.code ?? null }
      } finally {
        // La garde doit être relâchée quoi qu'il arrive — sinon un seul échec
        // bloquerait définitivement tous les aperçus de la session.
        inFlightRef.current = false
      }
    },
    [accessToken, closeSession, loadingId, playingId, replay, stop, stopReplay],
  )

  /** Voix dont un échantillon est déjà en cache (rejouable sans coût). */
  const hasRecording = useCallback((voiceId) => recordingsRef.current.has(voiceId), [])

  const supported = webrtcSupported()

  // Diagnostic : la DERNIÈRE étape réussie du parcours d'aperçu.
  // Volontairement une liste fermée de mots (`offer_sent`, `answer_applied`,
  // `connected`, `ontrack`, `playing`). Aucune clé, aucun SDP, aucune donnée
  // personnelle ne peut y transiter : c'est une étiquette, pas un journal.
  const lastStage = () => lastStageRef.current

  return {
    play,
    stop,
    playingId,
    loadingId,
    error,
    errorCode,
    supported,
    hasRecording,
    lastStage,
    // Mesure réelle : { connection, track, data, signal, playback, highest }.
    signal,
    // Ce que le fournisseur a dit : { total, started, speaking, errors, closed }.
    providerEvents,
    // La piste d'entrée silencieuse : { present, live, muted }.
    inputTrack,
  }
}

export default useVoicePreview
