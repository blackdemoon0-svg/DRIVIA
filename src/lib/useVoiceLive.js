import { useCallback, useEffect, useRef, useState } from 'react'
import { startVoiceSession, endVoiceSession, heartbeatVoiceSession, voiceErrorMessage } from './chatApi'
// Descripteur de SDP : compteurs et indicateurs uniquement, jamais le contenu.
// Le même module sert le serveur et le navigateur, donc les deux côtés
// s'accordent sur ce qu'est une offre utilisable.
import { describeSdp } from '../../server/webrtc/sdp.js'
import { createTraceId, probeSdp, traceLine } from '../../server/webrtc/trace.js'

// Conversation vocale temps réel avec GPT-Live, en WebRTC.
//
// Séquence (documentation officielle, guide WebRTC) :
//   1. getUserMedia(audio) sur une action utilisateur ;
//   2. création du data channel « oai-events » AVANT l'offre SDP ;
//   3. createOffer / setLocalDescription, attente de la fin de collecte ICE ;
//   4. envoi de l'offre à /api/voice-session — le serveur détient la clé ;
//   5. setRemoteDescription(answer) ;
//   6. attente de `session.started` sur le data channel avant d'envoyer quoi que
//      ce soit : on n'envoie JAMAIS `session.start` (le POST HTTP démarre).
//
// Cycle de vie : `stop()` ferme la piste micro, le peer connection, puis appelle
// /api/voice-end pour régler la durée réelle côté serveur. Sans cet appel, la
// session resterait facturée.

const ICE_GATHERING_TIMEOUT_MS = 5000
const DATA_CHANNEL_LABEL = 'oai-events'
// Cadence du battement de cœur. Assez court pour couper une session quelques
// secondes après son plafond, assez long pour ne pas marteler /api/voice-heartbeat.
const HEARTBEAT_INTERVAL_MS = 15000

// Mémoire de la conversation vocale, conservée entre deux sessions.
//
// Une voix est figée dans une session GPT-Live : changer de voix impose de
// fermer la session et d'en ouvrir une neuve (voir `restartWithVoice`). Sans
// mémoire, VEYVRO repartait de zéro et oubliait tout ce qui venait d'être dit.
//
// La mémoire vit ici, dans le hook, et non dans `chat.messages` : le vocal et
// l'écrit restent deux fils distincts, mais le vocal se souvient de lui-même.
const MAX_VOICE_MEMORY_MESSAGES = 12
const MAX_VOICE_MEMORY_CHARACTERS = 4000

function microphoneSupported() {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') &&
    typeof window !== 'undefined' &&
    typeof window.RTCPeerConnection === 'function'
  )
}

/** Message lisible pour un refus de permission micro. */
export function microphoneErrorMessage(error) {
  const name = error?.name
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return "L'accès au microphone a été refusé. Autorisez le micro dans votre navigateur pour parler à VEYVRO."
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'Aucun microphone détecté sur cet appareil.'
  if (name === 'NotReadableError')
    return 'Le microphone est déjà utilisé par une autre application.'
  if (name === 'TypeError' || name === 'NotSupportedError')
    return "La conversation vocale n'est pas prise en charge par ce navigateur."
  return 'Impossible de démarrer le microphone.'
}

/**
 * Rôle d'un événement du data channel, ou `null` s'il n'en porte pas.
 *
 * Les deux événements qui comptent sont les transcriptions finalisées : celle
 * de l'utilisateur (sa parole, transcrite) et celle de l'assistant. Les
 * fragments de streaming sont ignorés — voir `MAX_VOICE_MEMORY_MESSAGES`.
 */
export function transcriptRole(payload) {
  const type = typeof payload?.type === 'string' ? payload.type : ''
  // ── GPT-Live ────────────────────────────────────────────────────────────────
  // GPT-Live n'a pas de `conversation.item…` : il émet deux flux distincts, et
  // le nom du flux EST le locuteur. `session.input_transcript.*` est l'appelant,
  // `session.output_transcript.*` l'assistant. Sans cette reconnaissance, une
  // transcription d'utilisateur pouvait être enregistrée comme un tour VEYVRO.
  if (type.startsWith('session.input_transcript.')) return 'user'
  if (type.startsWith('session.output_transcript.')) return 'assistant'
  // ── Realtime (conservé pour compatibilité de forme) ─────────────────────────
  if (typeof payload?.role === 'string') {
    if (payload.role === 'user' || payload.role === 'assistant') return payload.role
  }
  if (type === 'conversation.item.input_audio_transcription.completed') return 'user'
  if (type === 'response.audio_transcript.done') return 'assistant'
  if (type === 'response.text.done') return 'assistant'
  return null
}

/**
 * Ajoute un tour à la mémoire vocale, en tenant les deux bornes.
 *
 * `MAX_VOICE_MEMORY_MESSAGES` limite la profondeur du fil ;
 * `MAX_VOICE_MEMORY_CHARACTERS` limite ce que la session suivante recevra. Un
 * long monologue ne doit pas faire exploser la requête de session.
 */
function pushMemory(memory, role, content) {
  const next = [...memory, { role, content }]
  let kept = next.slice(-MAX_VOICE_MEMORY_MESSAGES)
  let total = kept.reduce((sum, message) => sum + message.content.length, 0)
  while (kept.length > 1 && total > MAX_VOICE_MEMORY_CHARACTERS) {
    total -= kept[0].content.length
    kept = kept.slice(1)
  }
  return kept
}

/**
 * Fusionne deux fils sans doublon consécutif.
 *
 * Le parent peut fournir la conversation texte (`history`), la session en cours
 * fournit son propre fil vocal (`voiceHistoryRef`). Les deux sont utiles : le
 * vocal doit reprendre le contexte écrit ET ce qui vient d'être dit à voix
 * haute.
 */
export function mergeVoiceHistory(chatHistory, voiceMemory) {
  const merged = []
  const consider = (role, content) => {
    if (role !== 'user' && role !== 'assistant') return
    if (typeof content !== 'string') return
    const text = content.trim()
    if (!text) return
    const last = merged[merged.length - 1]
    if (last && last.role === role && last.content === text) return
    merged.push({ role, content: text })
  }
  if (Array.isArray(chatHistory)) {
    for (const message of chatHistory) consider(message?.role, message?.content)
  }
  if (Array.isArray(voiceMemory)) {
    for (const message of voiceMemory) consider(message?.role, message?.content)
  }
  return merged
}

/**
 * Journalise une ligne de trace, sans jamais faire échouer la négociation.
 *
 * La console du navigateur n'est pas un canal fiable (absente, bridée, ou
 * silencieuse en production) : ce journal est un CONFORT de diagnostic. La
 * trace qui compte est celle que le serveur écrit, et l'identifiant voyage dans
 * le corps de la requête pour la retrouver.
 */
function traceLog(line) {
  try {
    console.info(`[voice] ${line}`)
  } catch {
    /* la trace ne doit jamais interrompre un appel */
  }
}

export function useVoiceLive({ accessToken, voice, history, onVoiceSubstituted }) {
  const [status, setStatus] = useState('idle') // idle | connecting | live | error
  const [micEnabled, setMicEnabled] = useState(false)
  const [error, setError] = useState(null)
  // Identifiant de la négociation en cours, partagé par les trois étapes.
  const traceIdRef = useRef(null)
  const [quota, setQuota] = useState(null)
  const [transcript, setTranscript] = useState([])
  /**
   * Le flux audio REÇU du fournisseur, exposé à l'interface.
   *
   * Un état, et non une simple ref, parce que l'interface doit se remettre à
   * jour au moment où la piste arrive — un `ontrack` peut survenir après le
   * premier rendu. Ce flux n'est pas copié ni transformé : c'est exactement
   * `event.streams[0]`, la même piste que celle jouée dans `<audio>`.
   *
   * `null` hors session : l'interface ne doit jamais analyser un flux mort.
   */
  const [remoteStream, setRemoteStream] = useState(null)

  const pcRef = useRef(null)
  const streamRef = useRef(null)
  const channelRef = useRef(null)
  const sessionIdRef = useRef(null)
  const audioRef = useRef(null)
  const startingRef = useRef(false)
  // Instant où la session a réellement été ouverte, pour pouvoir déclarer une
  // durée si le serveur a perdu la trace (autre instance serverless).
  const startedAtRef = useRef(null)
  // Une session est ouverte : l'état React peut retarder d'un rendu, ce drapeau
  // non. Il empêche deux sessions simultanées, donc deux facturations.
  const activeRef = useRef(false)
  // Fil de la conversation vocale, y compris à travers les changements de voix.
  // Une ref et non un état : la valeur doit être lue au moment exact où la
  // nouvelle session est créée, sans attendre un rendu.
  const voiceHistoryRef = useRef([])

  /** Secondes écoulées depuis l'ouverture de la session, ou null. */
  const elapsedSeconds = () => {
    const startedAt = startedAtRef.current
    if (!startedAt) return null
    return Math.max(0, Math.round((Date.now() - startedAt) / 1000))
  }

  /** Ajoute un tour à la mémoire vocale, sans provoquer de rendu inutile. */
  const appendVoiceMemory = useCallback((role, content) => {
    voiceHistoryRef.current = pushMemory(voiceHistoryRef.current, role, content)
  }, [])

  // ── Battement de cœur ────────────────────────────────────────────────────
  //
  // Un `setTimeout` local ne suffit PAS à arrêter une conversation : un onglet
  // suspendu, un timer throttlé ou un client modifié continuent après le plafond,
  // et le fournisseur continue d'être payé pour du temps que PostgreSQL a cessé
  // de facturer. L'autorité est donc le serveur : il répond `stop` quand la
  // réservation est épuisée, et il a alors déjà close et facturé la session.
  //
  // Le minuteur local reste, mais comme SECOURS : si le réseau est coupé, la
  // session n'est pas maintenue indéfiniment par un compteur optimiste.
  const beatRef = useRef(null)

  const stopHeartbeat = useCallback(() => {
    if (beatRef.current) {
      clearInterval(beatRef.current)
      beatRef.current = null
    }
  }, [])

  // La fonction de fermeture est lue à travers une ref : `cleanupPeer` est
  // défini APRÈS ce bloc, et le capturer directement créerait une dépendance
  // circulaire dans le tableau de dépendances.
  const cleanupRef = useRef(null)

  const startHeartbeat = useCallback(
    (maxSessionSeconds) => {
      stopHeartbeat()
      if (!accessToken) return

      // Plafond local, en secondes : jamais un chiffre inventé côté client, il
      // vient de la réservation accordée par PostgreSQL (`maxSessionSeconds`).
      const localDeadlineMs =
        Number.isFinite(maxSessionSeconds) && maxSessionSeconds > 0
          ? Date.now() + maxSessionSeconds * 1000
          : null

      const beat = async () => {
        const sessionId = sessionIdRef.current
        if (!sessionId) return

        // Filet de sécurité purement local : si le serveur est injoignable, la
        // conversation s'arrête quand même à la borne annoncée.
        if (localDeadlineMs && Date.now() >= localDeadlineMs) {
          await cleanupRef.current?.()
          setMicEnabled(false)
          setStatus('idle')
          return
        }

        const result = await heartbeatVoiceSession({ sessionId, accessToken }).catch(() => null)
        if (!result) return // panne réseau : on retentera au battement suivant

        if (result.stop === true) {
          await cleanupRef.current?.({ alreadySettled: result.settled === true })
          setMicEnabled(false)
          setStatus('idle')
        }
      }

      beatRef.current = setInterval(beat, HEARTBEAT_INTERVAL_MS)
    },
    [accessToken, stopHeartbeat]
  )

  const cleanupPeer = useCallback(async (options = {}) => {
    // `alreadySettled` : la session a été close et facturée par PostgreSQL
    // pendant un battement de cœur. Rappeler /api/voice-end serait sans effet
    // (idempotent) mais enverrait un règlement pour une session déjà close.
    const alreadySettled = options.alreadySettled === true
    const sessionId = sessionIdRef.current
    const durationSeconds = elapsedSeconds()
    sessionIdRef.current = null
    startedAtRef.current = null
    activeRef.current = false

    // Fermeture GRACIEUSE côté fournisseur.
    //
    // `session.close` est un ÉVÉNEMENT du canal de données : c'est le seul moyen
    // documenté de terminer une session GPT-Live depuis le client. Sans lui, le
    // fournisseur garde la session ouverte jusqu'à son expiration — du temps
    // facturé par OpenAI que VEYVRO ne refacture pas.
    //
    // On ne peut pas le faire depuis le serveur : `v1/live/sessions` n'expose
    // aucun endpoint de fermeture, et le `hangup` documenté appartient à l'API
    // Realtime (`/v1/realtime/calls`), que ce projet n'utilise pas.
    //
    // On envoie puis on ferme la connexion dans la même tâche : attendre
    // `session.closed` ajouterait un aller-retour avant de régler, et le
    // règlement reste la seule chose qui arrête la facturation VEYVRO.
    try {
      if (channelRef.current?.readyState === 'open') {
        channelRef.current.send(JSON.stringify({ type: 'session.close' }))
      }
    } catch {
      /* canal déjà fermé : rien à signaler au fournisseur */
    }

    try {
      channelRef.current?.close()
    } catch {
      /* déjà fermé */
    }
    channelRef.current = null

    try {
      pcRef.current?.close()
    } catch {
      /* déjà fermé */
    }
    pcRef.current = null

    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null

    if (audioRef.current) {
      audioRef.current.srcObject = null
    }
    // Le flux est mort avec la session : le garder exposerait l'interface à une
    // piste arrêtée, donc à un silence qu'elle interpréterait comme du calme.
    setRemoteStream(null)

    // Toujours régler côté serveur : c'est ce qui arrête la facturation.
    //
    // `durationSeconds` n'est qu'un indice de diagnostic. Le serveur facture
    // `now() - started_at`, mesuré par PostgreSQL : envoyer 0, une valeur
    // négative ou un chiffre énorme ne change rien à ce qui est débité.
    if (sessionId && accessToken && !alreadySettled) {
      await endVoiceSession({ sessionId, durationSeconds, accessToken }).catch(() => null)
    }
  }, [accessToken])

  const stop = useCallback(async () => {
    stopHeartbeat()
    await cleanupPeer()
    setMicEnabled(false)
    setStatus('idle')
    // Fin voulue par l'utilisateur : la mémoire vocale est effacée. Elle ne
    // survit qu'aux changements de voix, pas à une conversation terminée.
    voiceHistoryRef.current = []
    setTranscript([])
  }, [cleanupPeer])

  /** Coupe ou rétablit le micro sans fermer la session (la session reste facturée). */
  const toggleMic = useCallback(() => {
    const stream = streamRef.current
    if (!stream) return
    const next = !micEnabled
    stream.getAudioTracks().forEach((track) => {
      track.enabled = next
    })
    setMicEnabled(next)
  }, [micEnabled])

  /**
   * Attend la fin de la collecte ICE.
   *
   * Rend `{ complete }` : `true` seulement si l'état a réellement atteint
   * « complete ». Avant, la fonction résolvait `undefined` aussi bien sur succès
   * que sur expiration du délai, et l'appelant ne pouvait pas faire la
   * différence — il envoyait donc une offre sans candidat réseau, que le
   * fournisseur ne pouvait pas utiliser.
   */
  const waitForIceGathering = (pc) =>
    new Promise((resolve) => {
      let settled = false
      const done = (complete) => {
        if (settled) return
        settled = true
        pc.removeEventListener('icegatheringstatechange', check)
        resolve({ complete })
      }
      const check = () => {
        if (pc.iceGatheringState === 'complete') done(true)
      }
      if (pc.iceGatheringState === 'complete') return done(true)
      pc.addEventListener('icegatheringstatechange', check)
      setTimeout(() => done(pc.iceGatheringState === 'complete'), ICE_GATHERING_TIMEOUT_MS)
    })

  /**
   * Ouvre une session Live.
   *
   * `voiceOverride` existe pour le changement de voix en cours de session : la
   * nouvelle voix doit être utilisée immédiatement, sans attendre que le parent
   * ait re-rendu avec la nouvelle préférence. Un événement de clic n'est pas un
   * identifiant de voix : tout ce qui n'est pas une chaîne est ignoré.
   */
  // `cleanupPeer` est la seule fermeture correcte : on publie sa version
  // courante pour que le battement de cœur l'appelle sans la capturer.
  cleanupRef.current = cleanupPeer

  const startSession = useCallback(
    async (voiceOverride) => {
      const sessionVoice = typeof voiceOverride === 'string' && voiceOverride ? voiceOverride : voice
      if (!sessionVoice) return
      if (startingRef.current || activeRef.current) return
      if (!microphoneSupported()) {
        setError("La conversation vocale n'est pas prise en charge par ce navigateur.")
        setStatus('error')
        return
      }
      startingRef.current = true
      setStatus('connecting')
      setError(null)

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        streamRef.current = stream

        const pc = new RTCPeerConnection()
        pcRef.current = pc

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            setError('La connexion vocale a été interrompue. Relancez la conversation.')
            setStatus('error')
            void cleanupPeer()
          }
        }

        const remoteAudio = audioRef.current
        pc.ontrack = (event) => {
          if (remoteAudio) {
            remoteAudio.srcObject = event.streams[0]
            remoteAudio.play?.().catch(() => {
              /* lecture refusée tant que l'utilisateur n'a pas interagi */
            })
          }
          // Le MÊME flux est publié pour la visualisation. Aucune seconde piste,
          // aucune copie : l'animation lit exactement ce qui est joué.
          setRemoteStream(event.streams[0] ?? null)
        }

        // Le data channel est créé AVANT l'offre : il doit être dans la négociation.
        const channel = pc.createDataChannel(DATA_CHANNEL_LABEL)
        channelRef.current = channel
        channel.addEventListener('message', (event) => {
          let payload
          try {
            payload = JSON.parse(event.data)
          } catch {
            return
          }
          if (typeof payload?.type !== 'string') return
          if (payload.type === 'session.started') {
            setStatus('live')
          }
          const delta = payload?.delta ?? payload?.transcript ?? null
          if (payload.type.endsWith('.delta') && typeof delta === 'string' && delta) {
            // Le locuteur vient du type d'événement, jamais d'une valeur par
            // défaut : afficher la parole de l'utilisateur comme celle de
            // l'assistant donne un fil faux, et une mémoire fausse.
            const speaker = transcriptRole(payload) ?? 'assistant'
            setTranscript((prev) => [...prev.slice(-40), { role: speaker, text: delta }])
          }

          // Mémoire de session : on ne garde que du texte final, jamais des
          // fragments. Un `delta` recopié tel quel produirait un historique
          // haché, où chaque mot serait un message.
          const role = transcriptRole(payload)
          const text =
            payload.type === 'conversation.item.input_audio_transcription.completed' ||
            payload.type === 'response.audio_transcript.done' ||
            payload.type === 'response.text.done'
              ? payload.transcript ?? payload.text ?? null
              : null
          if (role && typeof text === 'string' && text.trim()) {
            appendVoiceMemory(role, text.trim())
          }
        })

        stream.getTracks().forEach((track) => pc.addTrack(track, stream))

        const offer = await pc.createOffer()
        // `await` n'est pas décoratif : `localDescription` n'est renseigné
        // qu'une fois cette promesse tenue. Lire le SDP avant donnerait `null`.
        await pc.setLocalDescription(offer)

        const gathering = await waitForIceGathering(pc)

        // Le SDP est lu sur `pc.localDescription`, qui reflète l'état NÉGOCIÉ
        // (avec les candidats), et non sur l'offre initiale.
        let traceId = traceIdRef.current
        const localSdp = pc.localDescription?.sdp ?? null
        const shape = describeSdp(localSdp)

        // ── Étape 1/3 : ce que le NAVIGATEUR produit réellement ─────────────
        // Trois mesures, sur une même trace : l'offre brute, l'offre négociée,
        // et l'état de collecte. Un SDP qui existe à l'offre mais pas dans
        // `localDescription` désigne un `setLocalDescription` non tenu ; un
        // `localDescription` sans candidat désigne une collecte ICE inaboutie.
        traceId = createTraceId()
        traceIdRef.current = traceId
        const offerProbe = probeSdp(offer.sdp)
        const localProbe = probeSdp(localSdp)
        traceLog(
          traceLine(traceId, 'browser', {
            ...localProbe,
            detail: `offer=${offerProbe.length} ice=${pc.iceGatheringState} complete=${gathering.complete ? 1 : 0}`,
          }),
        )

        // ── Ne jamais envoyer une offre qu'on sait inutilisable ──────────────
        // Une offre sans candidat ICE n'aboutit à aucune connexion. L'envoyer
        // quand même faisait échouer le fournisseur sur une session déjà
        // facturée, avec un message qui ne désignait aucun coupable.
        if (!localSdp || !shape.hasSessionSection || !shape.hasAudio || shape.candidates === 0) {
          throw Object.assign(
            new Error(
              gathering.complete
                ? "La connexion audio n'a produit aucune adresse réseau. Vérifiez votre réseau, puis réessayez."
                : "La préparation du réseau audio a pris trop de temps. Réessayez.",
            ),
            {
              name: 'VoiceSdpError',
              code: 'invalid_offer',
              // Ce n'est pas une erreur de microphone : ne pas la présenter comme telle.
              sdpProblem: gathering.complete ? 'incomplete' : 'timeout',
            },
          )
        }

        // Le contexte transmis est la fusion du fil écrit (fourni par le
        // parent) et du fil vocal de cette conversation. C'est ce qui permet à
        // VEYVRO de garder le fil après un changement de voix.
        const answer = await startVoiceSession({
          sdp: localSdp,
          // Identifiant de traçage : fabriqué ici, journalisé aux trois étapes.
          trace: traceId,
          voice: sessionVoice,
          history: mergeVoiceHistory(history, voiceHistoryRef.current),
          accessToken,
        })

        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
        sessionIdRef.current = answer.sessionId
        startedAtRef.current = Date.now()
        activeRef.current = true
        setQuota(answer.quota ?? null)

        // Le serveur a refusé l'identifiant demandé et utilisé un autre : on le
        // dit à l'appelant pour qu'il répare la préférence du compte.
        if (answer.voice?.replacedInvalidRequest && typeof onVoiceSubstituted === 'function') {
          onVoiceSubstituted(answer.voice.id)
        }
        setMicEnabled(true)
        // L'autorité de fin de session est le serveur, interrogé régulièrement.
        startHeartbeat(answer.quota?.maxSessionSeconds)
        // `status` passe à « live » sur session.started ; en attendant, on reste
        // en « connecting » pour ne pas promettre une session qui n'a pas démarré.
      } catch (err) {
        // Un SDP inutilisable n'est PAS une erreur de microphone : la présenter
        // comme telle enverrait l'utilisateur vérifier ses permissions alors que
        // le problème est réseau. Elle porte son propre code.
        const isSdpError = err?.name === 'VoiceSdpError'
        const isMediaError =
          !isSdpError &&
          typeof err?.name === 'string' &&
          (err.name.startsWith('Not') || err.name === 'TypeError' || err.name === 'SecurityError')
        setError(
          isSdpError
            ? err.message
            : isMediaError
              ? microphoneErrorMessage(err)
              : voiceErrorMessage(err),
        )
        setStatus('error')
        await cleanupPeer()
      } finally {
        startingRef.current = false
      }
    },
    [accessToken, cleanupPeer, history, onVoiceSubstituted, voice]
  )

  // `startSession` change d'identité à chaque nouvelle voix ou nouveau fil.
  // `restartWithVoice` doit pourtant appeler la PLUS RÉCENTE version : sans
  // cette ref, il appellerait celle capturée au rendu du clic, et la nouvelle
  // session repartirait avec l'ancienne voix. Le bug est silencieux et
  // n'apparaît qu'après un second changement de voix.
  const startRef = useRef(startSession)
  useEffect(() => {
    startRef.current = startSession
  }, [startSession])

  /**
   * Redémarrage propre après changement de voix.
   *
   * La voix est figée dans une session GPT-Live : la seule façon honnête de
   * changer de voix est de fermer la session et d'en ouvrir une nouvelle avec le
   * même contexte. On attend la fermeture avant de rouvrir, sinon deux sessions
   * seraient facturées en parallèle.
   */
  const restartWithVoice = useCallback(
    async (nextVoice) => {
      if (!nextVoice || nextVoice === voice) return
      if (!activeRef.current && status !== 'live' && status !== 'connecting') return
      await cleanupPeer()
      setStatus('connecting')
      if (!accessToken) {
        setStatus('idle')
        return
      }
      await startRef.current(nextVoice)
    },
    [accessToken, cleanupPeer, status, voice]
  )

  // Fermeture de page : on ne peut pas attendre une réponse HTTP, mais on peut
  // régler la durée avec un `fetch keepalive` (sendBeacon n'envoie pas
  // d'en-tête Authorization).
  useEffect(() => {
    const onHide = () => {
      const sessionId = sessionIdRef.current
      if (!sessionId || !accessToken) return
      try {
        fetch('/api/voice-end', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
          body: JSON.stringify({ sessionId, durationSeconds: elapsedSeconds() }),
          keepalive: true,
        }).catch(() => {})
      } catch {
        /* rien de plus à faire à la fermeture */
      }
    }
    window.addEventListener('pagehide', onHide)
    return () => window.removeEventListener('pagehide', onHide)
  }, [accessToken])

  // Nettoyage au démontage : jamais de session ni de micro abandonnés.
  useEffect(() => {
    return () => {
      stopHeartbeat()
      cleanupPeer()
    }
  }, [cleanupPeer, stopHeartbeat])

  return {
    status,
    micEnabled,
    error,
    quota,
    transcript,
    audioRef,
    /**
     * Flux du microphone de l'utilisateur, tel qu'il est envoyé au fournisseur.
     * Lu par la ref au moment de l'analyse : il n'y a pas de raison de
     * re-rendre l'interface quand la piste change de main.
     */
    get micStream() {
      return streamRef.current
    },
    /** Flux audio reçu du fournisseur (voir `remoteStream` plus haut). */
    remoteStream,
    start: startSession,
    stop,
    toggleMic,
    restartWithVoice,
    supported: microphoneSupported(),
  }
}
