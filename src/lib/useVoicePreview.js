import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchVoicePreviewSdp } from './chatApi'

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
 *  COÛT
 * ─────────────────────────────────────────────────────────────────────────────
 * Une seconde ou deux de session facturée par aperçu. La session est coupée dès
 * que l'échantillon est capturé — pas après un délai fixe.
 */

/** Assez pour une phrase courte ; au-delà, le modèle s'égare ou l'aperçu traîne. */
const MAX_SAMPLE_MS = 6_000
/** Le temps de négocier la session et d'entendre le début de la réponse. */
const NEGOTIATION_TIMEOUT_MS = 20_000
/** Silence toléré après l'offre avant d'abandonner : le modèle doit dire quelque chose. */
const SILENCE_TIMEOUT_MS = 8_000

/** Le navigateur sait-il faire du WebRTC et enregistrer ? */
function previewSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection === 'function' &&
    typeof window.MediaRecorder === 'function' &&
    typeof window.Audio === 'function'
  )
}

/** Conteneur accepté par le plus de navigateurs pour un blob joué aussitôt. */
function recorderMimeType() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(type)) return type
  }
  return ''
}

export function useVoicePreview({ accessToken } = {}) {
  const [playingId, setPlayingId] = useState(null)
  const [loadingId, setLoadingId] = useState(null)
  const [error, setError] = useState(null)

  const pcRef = useRef(null)
  const sessionRef = useRef(null)
  const audioRef = useRef(null)
  const urlRef = useRef(null)
  const timersRef = useRef([])
  const mountedRef = useRef(true)

  /** Tout arrêter : session WebRTC, enregistreur, lecture, minuteurs. */
  const teardown = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer)
    timersRef.current = []
    try {
      pcRef.current?.close?.()
    } catch {
      /* déjà fermé */
    }
    pcRef.current = null
    sessionRef.current = null
    try {
      audioRef.current?.pause?.()
    } catch {
      /* rien à arrêter */
    }
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      teardown()
    }
  }, [teardown])

  const stop = useCallback(() => {
    teardown()
    if (mountedRef.current) {
      setPlayingId(null)
      setLoadingId(null)
    }
  }, [teardown])

  /**
   * Joue l'aperçu d'une voix.
   *
   * Renvoie `{ ok }` : l'appelant n'a pas à interpréter des exceptions, et un
   * échec doit laisser la voix sélectionnable — seul l'aperçu est indisponible.
   */
  const play = useCallback(
    async (voiceId) => {
      if (!voiceId) return { ok: false }
      if (!previewSupported()) {
        setError("Ce navigateur ne peut pas lire d'aperçu vocal.")
        return { ok: false }
      }

      // Un clic sur la voix déjà en cours = arrêt (comportement attendu d'un lecteur).
      if (playingId === voiceId || loadingId === voiceId) {
        stop()
        return { ok: true }
      }

      stop()
      setError(null)
      setLoadingId(voiceId)

      const cleanUpOnFailure = () => {
        teardown()
        if (mountedRef.current) {
          setLoadingId(null)
          setPlayingId(null)
        }
      }

      try {
        const pc = new RTCPeerConnection()
        pcRef.current = pc

        // Le son du modèle arrive en flux : on l'attache pour l'entendre, et on
        // l'enregistre pour pouvoir le rejouer si l'utilisateur reclique.
        const element = new Audio()
        element.autoplay = true
        audioRef.current = element

        let recorder = null
        const chunks = []
        const mimeType = recorderMimeType()

        pc.ontrack = (event) => {
          const [stream] = event.streams
          if (!stream) return
          element.srcObject = stream
          element.play?.().catch(() => {
            /* lecture refusée tant que l'utilisateur n'a pas interagi */
          })
          try {
            recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
            recorder.ondataavailable = (chunk) => {
              if (chunk.data?.size) chunks.push(chunk.data)
            }
            recorder.start()
          } catch {
            // Enregistrement impossible : le son reste audible en direct, ce qui
            // suffit à choisir. On ne fait pas échouer l'aperçu pour autant.
            recorder = null
          }
        }

        const stopRecording = () => {
          if (recorder && recorder.state !== 'inactive') {
            try {
              recorder.stop()
            } catch {
              /* déjà arrêté */
            }
          }
          recorder = null
        }

        // Fin de l'aperçu : on coupe la session, on fige l'enregistrement.
        const finish = () => {
          if (!mountedRef.current) return
          stopRecording()
          const finishedId = sessionRef.current?.voiceId ?? voiceId
          teardown()
          if (chunks.length > 0) {
            const blob = new Blob(chunks, mimeType ? { type: mimeType } : undefined)
            urlRef.current = URL.createObjectURL(blob)
          }
          setLoadingId(null)
          setPlayingId(finishedId)
        }

        const fail = (message) => {
          cleanUpOnFailure()
          if (mountedRef.current) setError(message)
        }

        // L'offre doit décrire ce qu'on veut recevoir : de l'audio.
        pc.addTransceiver('audio', { direction: 'recvonly' })

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            finish()
          }
        }

        // Le modèle parle : on arrête d'enregistrer dès qu'on a de quoi juger.
        const startCapture = () => {
          const captureTimer = setTimeout(() => finish(), MAX_SAMPLE_MS)
          timersRef.current.push(captureTimer)
        }

        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        const negotiationTimer = setTimeout(
          () => fail("L'aperçu vocal n'a pas répondu à temps."),
          NEGOTIATION_TIMEOUT_MS,
        )
        timersRef.current.push(negotiationTimer)

        const answer = await fetchVoicePreviewSdp(voiceId, pc.localDescription?.sdp ?? offer.sdp, {
          accessToken,
        })
        clearTimeout(negotiationTimer)

        if (!answer?.sdp) {
          fail("L'aperçu vocal n'a pas pu être ouvert.")
          return { ok: false }
        }

        sessionRef.current = { voiceId, sampleVoice: answer.sampleVoice ?? voiceId }
        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })

        // Si aucun son n'arrive, inutile de laisser la session ouverte à facturer.
        const silenceTimer = setTimeout(
          () => fail("Cette voix n'a envoyé aucun son. Réessayez."),
          SILENCE_TIMEOUT_MS,
        )
        timersRef.current.push(silenceTimer)

        pc.ontrack = ((original) => (event) => {
          clearTimeout(silenceTimer)
          original(event)
          startCapture()
        })(pc.ontrack)

        // Le flux peut être déjà arrivé entre-temps : on arme quand même la fin.
        if (pc.connectionState === 'connected') startCapture()

        return { ok: true }
      } catch (err) {
        cleanUpOnFailure()
        if (err?.name === 'AbortError') return { ok: false }
        if (mountedRef.current) {
          setError("L'aperçu vocal n'a pas pu être joué.")
        }
        return { ok: false }
      }
    },
    [accessToken, loadingId, playingId, stop, teardown],
  )

  const supported = previewSupported()

  return { play, stop, playingId, loadingId, error, supported }
}

export default useVoicePreview
