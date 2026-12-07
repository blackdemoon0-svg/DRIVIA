import { useEffect, useMemo, useRef, useState } from 'react'
import VoiceVisualizer from './VoiceVisualizer'
import { useSpeakerDetection } from '../lib/useSpeakerDetection'
import { createLevelMeter } from '../lib/audioLevel'
import { MicIcon, MicOffIcon } from './Icons'

// Panneau immersif du mode vocal.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QU'IL NE FAIT PAS
//
// Il ne remplace AUCUN contrôle existant. Le bouton Voice Live, le bouton de
// sélection des voix, le choix des voix masculines et féminines, l'aperçu audio
// et le bouton « Terminer » restent exactement là où ils étaient et continuent de
// fonctionner : ce panneau s'affiche À CÔTÉ d'eux, pendant la session.
//
// Il ne touche ni à la session WebRTC, ni à GPT-Live, ni à la facturation. Il
// REÇOIT des flux et un état, et ne fait que les représenter.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI CE PANNEAU EST FERMABLE
//
// Un panneau plein écran qu'on ne peut pas fermer serait une régression : on ne
// verrait plus le fil de la conversation. « Masquer » et la touche Échap le
// replient SANS interrompre la session. C'est une amélioration, pas un passage
// obligé — elle doit donc pouvoir être écartée.

export default function VoiceStage({
  open,
  onClose,
  micStream,
  remoteStream,
  transcript = [],
  status,
  micEnabled,
  onToggleMic,
  onStop,
  voiceLabel,
  quota,
}) {
  const dialogRef = useRef(null)
  const userMeterRef = useRef(null)
  const assistantMeterRef = useRef(null)
  const [meters, setMeters] = useState({ user: null, assistant: null })
  const [measured, setMeasured] = useState({ user: false, assistant: false })

  // ── Une mesure par flux, créée et détruite avec lui ──
  //
  // Les deux analyseurs sont indépendants : le niveau du micro ne peut donc pas
  // contaminer l'animation de VEYVRO, et réciproquement. C'est la condition pour
  // que les deux états soient réellement distincts.
  useEffect(() => {
    const previousUser = userMeterRef.current
    const previousAssistant = assistantMeterRef.current

    const user = open && micStream ? createLevelMeter(micStream) : null
    const assistant = open && remoteStream ? createLevelMeter(remoteStream) : null

    userMeterRef.current = user
    assistantMeterRef.current = assistant
    setMeters({ user, assistant })

    previousUser?.dispose()
    previousAssistant?.dispose()

    return () => {
      user?.dispose()
      assistant?.dispose()
      if (userMeterRef.current === user) userMeterRef.current = null
      if (assistantMeterRef.current === assistant) assistantMeterRef.current = null
    }
  }, [open, micStream, remoteStream])

  // Le témoin de mesure : il n'apparaît que si un analyseur produit réellement
  // des valeurs. C'est la preuve, à l'écran, que la forme réagit à un flux et
  // non à une animation inventée.
  useEffect(() => {
    if (!open || status !== 'live') {
      setMeasured({ user: false, assistant: false })
      return undefined
    }
    const timer = setInterval(() => {
      setMeasured({
        user: Boolean(userMeterRef.current?.ready),
        assistant: Boolean(assistantMeterRef.current?.ready),
      })
    }, 700)
    return () => clearInterval(timer)
  }, [open, status])

  const speaking = useSpeakerDetection({
    userMeter: meters.user,
    assistantMeter: meters.assistant,
    transcript,
    active: open && status === 'live',
  })

  // Échap ferme le panneau, et rien d'autre. Le piège serait d'arrêter la
  // session : l'utilisateur veut retrouver le fil, pas raccrocher.
  useEffect(() => {
    if (!open) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Le focus part sur le panneau à l'ouverture : sans cela, un lecteur d'écran
  // reste sur le bouton d'origine et n'annonce pas le changement de contexte.
  useEffect(() => {
    if (open) dialogRef.current?.focus()
  }, [open])

  const remaining = useMemo(() => {
    if (!quota?.limitMinutes) return null
    return Math.max(0, Math.floor((quota.remainingSeconds ?? 0) / 60))
  }, [quota])

  if (!open) return null

  return (
    <section
      ref={dialogRef}
      className="vl-stage"
      role="dialog"
      aria-modal="false"
      aria-label="Conversation vocale avec VEYVRO"
      tabIndex={-1}
      data-speaking={speaking}
      data-status={status}
    >
      <div className="vl-stage-head">
        <span className="vl-stage-brand">
          VEYVRO<span className="vl-stage-brand-sep">·</span>
          <span className="vl-stage-voice">{voiceLabel || 'voix par défaut'}</span>
        </span>
        <button
          type="button"
          className="vl-stage-close"
          onClick={onClose}
          aria-label="Masquer la visualisation, la conversation continue"
        >
          Masquer
        </button>
      </div>

      {/* Les analyseurs du panneau sont transmis au visualiseur : une seule
          mesure par flux, au lieu de deux analyseurs pour la même piste. */}
      <VoiceVisualizer
        micStream={micStream}
        remoteStream={remoteStream}
        userMeter={meters.user}
        assistantMeter={meters.assistant}
        micEnabled={micEnabled}
        speaking={status === 'live' ? speaking : 'idle'}
        status={status}
      />

      {status === 'live' && (
        <p className="vl-stage-meters" aria-hidden="true">
          <span className={`vl-meter-dot${measured.user ? ' is-on' : ''}`} />
          <span className="vl-meter-label">micro</span>
          <span className={`vl-meter-dot${measured.assistant ? ' is-on' : ''}`} />
          <span className="vl-meter-label">VEYVRO</span>
        </p>
      )}

      <div className="vl-stage-controls">
        <button
          type="button"
          className={`vl-stage-btn${micEnabled ? ' is-on' : ''}`}
          onClick={onToggleMic}
          aria-pressed={micEnabled}
          aria-label={micEnabled ? 'Couper le microphone' : 'Réactiver le microphone'}
        >
          {micEnabled ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
          <span>{micEnabled ? 'Micro actif' : 'Micro coupé'}</span>
        </button>

        <button
          type="button"
          className="vl-stage-btn is-stop"
          onClick={onStop}
          aria-label="Terminer la conversation vocale"
        >
          <span>Terminer</span>
        </button>
      </div>

      <p className="vl-stage-foot" aria-live="polite">
        {status === 'connecting'
          ? 'Connexion à VEYVRO…'
          : remaining !== null
            ? `${remaining} min restantes aujourd'hui sur ${quota.limitMinutes} min.`
            : 'Session en cours.'}
      </p>
    </section>
  )
}
