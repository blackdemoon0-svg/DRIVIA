import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchVoicePreviewSdp } from './chatApi'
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

export function useVoicePreview({ accessToken } = {}) {
  const [playingId, setPlayingId] = useState(null)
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
    const session = sessionRef.current
    sessionRef.current = null
    if (!session) return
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
      // Une autre voix joue : on la coupe avant d'en ouvrir une nouvelle.
      stop()

      if (!webrtcSupported()) {
        setError("Ce navigateur ne peut pas lire d'aperçu vocal.")
        return { ok: false }
      }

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
        settled: false,
      }
      sessionRef.current = session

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

      try {
        const pc = new RTCPeerConnection()
        session.pc = pc

        const element = new Audio()
        element.autoplay = true
        session.element = element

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

          // Le son temps réel : c'est lui qui rend l'aperçu audible tout de suite.
          element.srcObject = stream
          element.play?.().catch(() => {
            /* lecture refusée tant que l'utilisateur n'a pas interagi */
          })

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

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            finalize()
          }
        }

        pc.addTransceiver('audio', { direction: 'recvonly' })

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

        const answer = await fetchVoicePreviewSdp(session.voiceId, localSdp, {
          accessToken,
          trace,
        })
        clearTimeout(negotiationTimer)

        if (!answer?.sdp) {
          abandon("L'aperçu vocal n'a pas pu être ouvert.")
          return { ok: false }
        }

        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })

        // Le serveur a ouvert une session facturée : on la referme au plus vite.
        const captureTimer = setTimeout(() => finalize(), MAX_SAMPLE_MS)
        timersRef.current.push({ id: 'capture', handle: captureTimer })

        const silenceTimer = setTimeout(
          () => abandon("Cette voix n'a envoyé aucun son. Réessayez."),
          SILENCE_TIMEOUT_MS,
        )
        timersRef.current.push({ id: 'silence', handle: silenceTimer })

        // Un `ontrack` peut précéder `setRemoteDescription` : on vérifie donc
        // aussi l'état déjà atteint, sinon on attendrait un événement déjà passé.
        if (pc.connectionState === 'connected' || pc.getReceivers?.().some?.((r) => r.track)) {
          clearTimeout(silenceTimer)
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
      }
    },
    [accessToken, closeSession, loadingId, playingId, replay, stop, stopReplay],
  )

  /** Voix dont un échantillon est déjà en cache (rejouable sans coût). */
  const hasRecording = useCallback((voiceId) => recordingsRef.current.has(voiceId), [])

  const supported = webrtcSupported()

  return { play, stop, playingId, loadingId, error, errorCode, supported, hasRecording }
}

export default useVoicePreview
