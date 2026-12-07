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
  // L'état ne sert plus qu'aux témoins ; les analyseurs transmis au visualiseur
  // viennent directement de `created`, ci-dessous.

  // ── Analyseurs créés PENDANT le rendu, pas dans un effet ──
  //
  // L'ordre des effets React est celui des enfants avant le parent : le
  // visualiseur (enfant) s'initialise AVANT l'effet du panneau. Créés dans un
  // effet, les analyseurs du panneau arrivaient donc trop tard — le visualiseur
  // avait déjà ouvert les siens, et les deux paires restaient actives pour le
  // même flux. Mesuré : deux `createMediaStreamSource` par piste, et une forme
  // qui montait trois fois trop lentement parce que deux analyseurs se
  // disputaient le même compteur de lecture.
  //
  // Les créer pendant le rendu, c'est s'assurer qu'ils existent quand le enfant
  // se monte. Le cleanup reste dans un effet : libérer pendant le rendu serait
  // une fuite si React abandonne le rendu.
  const created = useMemo(() => {
    const user = open && micStream ? createLevelMeter(micStream) : null
    const assistant = open && remoteStream ? createLevelMeter(remoteStream) : null
    return { user, assistant }
  }, [open, micStream, remoteStream])
  const [measured, setMeasured] = useState({ user: false, assistant: false })

  // ── Publication puis libération des analyseurs ──
  //
  // Les analyseurs sont créés pendant le rendu (voir ci-dessus) : cet effet les
  // publie pour le visualiseur et pour les témoins, puis libère ceux de la
  // création précédente. Un seul `createLevelMeter` par flux, donc un seul
  // `createMediaStreamSource` — et deux flux réellement indépendants.
  useEffect(() => {
    const previousUser = userMeterRef.current
    const previousAssistant = assistantMeterRef.current

    userMeterRef.current = created.user
    assistantMeterRef.current = created.assistant

    // L'ancien analyseur est libéré APRÈS que le nouveau est en place : le
    // visualiseur ne doit jamais se retrouver sans aucune mesure entre deux.
    previousUser?.dispose()
    previousAssistant?.dispose()

    return () => {
      created.user?.dispose()
      created.assistant?.dispose()
      if (userMeterRef.current === created.user) userMeterRef.current = null
      if (assistantMeterRef.current === created.assistant) assistantMeterRef.current = null
    }
  }, [created])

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
    userMeter: created.user,
    assistantMeter: created.assistant,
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
        userMeter={created.user}
        assistantMeter={created.assistant}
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
