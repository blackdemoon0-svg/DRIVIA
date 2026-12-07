import { useState } from 'react'
import { useVoiceLive } from '../lib/useVoiceLive'
import { useVoicePreference } from '../lib/useVoicePreference'
import VoicePicker from './VoicePicker'
import VoiceStage from './VoiceStage'
import { MicIcon, MicOffIcon } from './Icons'

// Bouton de conversation vocale, posé à côté de la barre de saisie.
//
// Trois états visibles : inactif (micro fermé), en connexion, en direct. Le micro
// peut être coupé sans terminer la session ; « Terminer » ferme la session et
// arrête la facturation. Changer de voix pendant une session redémarre
// proprement la session avec le même contexte.
//
// Rien n'est simulé : si le navigateur ne sait pas faire de WebRTC, le bouton le
// dit au lieu d'afficher un état « en direct » mensonger.

export default function VoiceLiveButton({ session, accessToken, history = [], disabled = false }) {
  const enabled = Boolean(accessToken)
  const {
    voices,
    selected,
    current: currentVoice,
    loading,
    saving,
    error: preferenceError,
    choose,
    voiceMinutesPerDay,
    voiceGranted,
  } = useVoicePreference({
    session,
    accessToken,
  })

  const [pickerOpen, setPickerOpen] = useState(false)
  const [notice, setNotice] = useState(null)
  const [substitutedVoice, setSubstitutedVoice] = useState(null)
  // Le panneau immersif s'ouvre au démarrage de la session (voir `handleStart`),
  // pas au montage : rien ne doit s'afficher tant qu'aucune conversation n'a
  // commencé. Il reste fermable — « Masquer » rend le fil sans raccrocher.
  const [stageOpen, setStageOpen] = useState(false)

  const {
    status,
    micEnabled,
    error,
    quota,
    audioRef,
    start,
    stop,
    toggleMic,
    restartWithVoice,
    supported,
    micStream,
    remoteStream,
    transcript,
  } = useVoiceLive({
    accessToken,
    voice: selected,
    history,
    // Le serveur valide la voix et peut la remplacer (identifiant retiré du
    // catalogue). On répare alors la préférence du compte : sans cela, la même
    // requête serait refusée puis corrigée à chaque session.
    onVoiceSubstituted: (voiceId) => {
      setSubstitutedVoice(voiceId)
      choose(voiceId)
    },
  })

  // L'élément audio doit exister dans le DOM pour recevoir la piste distante, et
  // un navigateur sans WebRTC doit le dire au lieu d'afficher un bouton mort.
  const unsupported = notice ?? (supported ? null : "La conversation vocale n'est pas prise en charge par ce navigateur.")

  /**
   * Démarrage de la session : on ouvre le panneau immersif.
   *
   * L'ouverture accompagne `start()` : le panneau gère lui-même l'état de
   * connexion, il a donc quelque chose à montrer dès la première milliseconde —
   * un indicateur de chargement sur une scène déjà dessinée, jamais un cadre
   * vide. Si le démarrage échoue, le panneau se replace de lui-même sur l'état
   * d'erreur, puisque son affichage est conditionné à `live || connecting`.
   */
  const handleStart = async () => {
    setStageOpen(true)
    await start()
  }

  const handleStop = async () => {
    setStageOpen(false)
    await stop()
  }

  /**
   * Choix d'une voix, y compris en cours de conversation.
   *
   * Ordre impératif : `restartWithVoice` ferme la session en cours ET la règle
   * côté serveur (`cleanupPeer` → `/api/voice-end`) avant d'en ouvrir une
   * nouvelle. Sans cet ordre, deux sessions seraient facturées en parallèle —
   * et la base les refuserait de toute façon, la seconde en `409`.
   *
   * La préférence est enregistrée avant, pour que la nouvelle session trouve
   * la bonne voix même si le parent n'a pas encore re-rendu.
   */
  const handleVoiceSelect = async (voiceId) => {
    const result = await choose(voiceId)
    if (!result.ok) {
      setNotice("La voix a été choisie sur cet appareil, mais n'a pas pu être enregistrée sur le compte.")
      return
    }
    setNotice(null)
    if (status === 'live' || status === 'connecting') {
      // `restartWithVoice` attend la fermeture réglée avant de rouvrir.
      await restartWithVoice(voiceId)
    }
  }

  // Le mode vocal est ouvert à TOUTES les formules, Découverte comprise ; la
  // formule ne décide plus que de la durée autorisée. Ce drapeau ne désactive
  // donc plus rien dans le cas normal : il ne s'arme que si le serveur annonce
  // explicitement l'absence de droit vocal (moins d'une minute par jour, sous le
  // plancher de réservation de 60 s — un cas anormal, jamais une formule).
  //
  // La décision appartient au serveur (`voiceGranted`), pour que le bouton n'ait
  // pas sa propre règle à tenir à jour. `voiceMinutesPerDay` reste lu en repli
  // pour les réponses antérieures à ce champ.
  //
  // `null` = droit encore inconnu (réponse en vol, ou compte sans jeton) : on
  // laisse alors le bouton dans son état par défaut, et le serveur tranche.
  const noVoiceAllowance =
    voiceGranted === false || (voiceGranted === null && voiceMinutesPerDay === 0)
  if (!enabled) return null

  const live = status === 'live'
  const connecting = status === 'connecting'

  return (
    <>
      <audio ref={audioRef} autoPlay playsInline className="sr-only" aria-hidden="true" />

      <div className="voice-live">
        {!live && !connecting ? (
          <button
            type="button"
            className="composer-icon-button"
            onClick={handleStart}
            disabled={disabled || !supported || noVoiceAllowance}
            aria-label={
              noVoiceAllowance
                ? "Conversation vocale indisponible : votre formule n'inclut pas de minutes vocales"
                : 'Démarrer une conversation vocale'
            }
            aria-describedby={noVoiceAllowance ? 'voice-live-allowance' : undefined}
            title={
              noVoiceAllowance
                ? "Votre formule n'inclut pas de minutes vocales"
                : supported
                  ? 'Parler à VEYVRO'
                  : 'Non pris en charge par ce navigateur'
            }
          >
            <MicIcon size={19} />
          </button>
        ) : (
          <div className="voice-live-active" role="group" aria-label="Conversation vocale en cours">
            <button
              type="button"
              className={`composer-icon-button${micEnabled ? ' is-active' : ''}`}
              onClick={toggleMic}
              aria-pressed={micEnabled}
              aria-label={micEnabled ? 'Couper le microphone' : 'Réactiver le microphone'}
              title={micEnabled ? 'Couper le microphone' : 'Réactiver le microphone'}
            >
              {micEnabled ? <MicIcon size={19} /> : <MicOffIcon size={19} />}
            </button>
            {!stageOpen && (
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => setStageOpen(true)}
                aria-label="Afficher la visualisation du mode vocal"
                title="Afficher la visualisation"
              >
                ⋯
              </button>
            )}
            <button
              type="button"
              className="voice-live-stop"
              onClick={handleStop}
              aria-label="Terminer la conversation vocale"
            >
              Terminer
            </button>
            <span className="voice-live-state" aria-live="polite">
              {connecting ? 'Connexion…' : micEnabled ? 'En direct' : 'Micro coupé'}
            </span>
          </div>
        )}

        <button
          type="button"
          className="voice-live-picker"
          onClick={() => setPickerOpen(true)}
          aria-label="Changer la voix de VEYVRO"
          title="Changer la voix"
        >
          Voix
        </button>
      </div>

      {/*
        L'explication est écrite à côté du bouton, pas seulement dans un `title` :
        une infobulle n'existe pas au tactile et n'est pas annoncée de façon
        fiable par les lecteurs d'écran.
      */}
      {noVoiceAllowance && !live && !connecting ? (
        <p className="voice-live-hint" id="voice-live-allowance" role="status">
          La conversation vocale n'est pas incluse dans votre formule.
        </p>
      ) : null}

      {(error || unsupported) && (
        <p className="voice-live-error" role="alert">
          {error || unsupported}
        </p>
      )}
      {substitutedVoice && !error ? (
        <p className="voice-live-quota" role="status">
          Cette voix n'est plus disponible : VEYVRO utilise la voix par défaut.
        </p>
      ) : null}
      {/*
        Le quota n'est affiché que pendant une session. Le chiffre renvoyé au
        démarrage est une photo de l'instant, périmée dès la fermeture : l'afficher
        après coup annoncerait des minutes qui ont déjà été consommées.
      */}
      {quota?.limitMinutes && (live || connecting) ? (
        <p className="voice-live-quota">
          {Math.max(0, Math.floor((quota.remainingSeconds ?? 0) / 60))} min restantes aujourd'hui sur{' '}
          {quota.limitMinutes} min.
        </p>
      ) : null}

      {/*
        Panneau immersif : il s'ajoute À CÔTÉ des contrôles, il ne les remplace
        pas. Le bouton Voice Live, le sélecteur de voix, l'aperçu audio et
        « Terminer » restent tous présents et fonctionnels.
      */}
      <VoiceStage
        open={stageOpen && (live || connecting)}
        onClose={() => setStageOpen(false)}
        micStream={micStream}
        remoteStream={remoteStream}
        transcript={transcript}
        status={status}
        micEnabled={micEnabled}
        onToggleMic={toggleMic}
        onStop={handleStop}
        voiceLabel={currentVoice?.label}
        quota={quota}
      />

      {pickerOpen && (
        <VoicePicker
          voices={voices}
          selected={selected}
          accessToken={accessToken}
          onSelect={handleVoiceSelect}
          onClose={() => setPickerOpen(false)}
          loading={loading}
          saving={saving}
          error={preferenceError}
        />
      )}
    </>
  )
}
