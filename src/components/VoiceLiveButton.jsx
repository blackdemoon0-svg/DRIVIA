import { useState } from 'react'
import { useVoiceLive } from '../lib/useVoiceLive'
import { useVoicePreference } from '../lib/useVoicePreference'
import VoicePicker from './VoicePicker'
import VoiceStage from './VoiceStage'
import VoiceSignInNotice from './VoiceSignInNotice'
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

export default function VoiceLiveButton({
  session,
  accessToken,
  history = [],
  disabled = false,
  /**
   * Demandé quand un visiteur touche une commande qui exige un compte.
   *
   * L'interface ne décide pas ici de la navigation : elle signale l'intention,
   * et l'application l'envoie vers l'écran de connexion. Un composant qui
   * déciderait lui-même de changer d'écran serait impossible à réutiliser.
   */
  onRequireSignIn,
}) {
  const enabled = Boolean(accessToken)
  // Visiteur non connecté : les commandes restent VISIBLES, mais aucune ne
  // déclenche d'action facturée. Le serveur refuserait de toute façon ; ici on
  // évite d'ouvrir le micro, de créer un pair WebRTC et d'envoyer une offre.
  const requiresSignIn = !enabled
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
  // `null` = fermé ; 'session' ou 'preview' = raison de l'invitation, pour que
  // le message parle de ce que le visiteur a réellement touché.
  const [gateReason, setGateReason] = useState(null)

  /** Toute commande exigeant un compte passe par ici. */
  const requireAccount = (reason) => {
    setGateReason(reason)
    onRequireSignIn?.(reason)
  }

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
    // Garde AVANT tout effet de bord : pas de panneau ouvert, pas de
    // `getUserMedia`, pas de pair WebRTC, pas d'offre SDP envoyée.
    if (requiresSignIn) {
      requireAccount('session')
      return
    }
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
    if (requiresSignIn) {
      // Le choix reste local (cache de l'appareil) : le visiteur peut préparer
      // sa voix. On ne poste rien au serveur, puisqu'il n'y a pas de compte à
      // mettre à jour — et on ne fait pas croire non plus que c'est enregistré.
      const local = await choose(voiceId).catch(() => null)
      setPickerOpen(false)
      setNotice(
        local?.persisted === false
          ? 'Votre choix est gardé sur cet appareil. Créez un compte pour le conserver partout.'
          : null,
      )
      return
    }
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
  const live = status === 'live'
  const connecting = status === 'connecting'

  return (
    <>
      <audio ref={audioRef} autoPlay playsInline className="sr-only" aria-hidden="true" />

      <div className="voice-live">
        {!live && !connecting ? (
          <button
            type="button"
            className={`composer-icon-button${requiresSignIn ? ' is-locked' : ''}`}
            onClick={requiresSignIn ? () => requireAccount('session') : handleStart}
            disabled={disabled || !supported || noVoiceAllowance}
            aria-label={
              noVoiceAllowance
                ? "Conversation vocale indisponible : votre formule n'inclut pas de minutes vocales"
                : requiresSignIn
                  ? 'Conversation vocale — connexion requise'
                  : 'Démarrer une conversation vocale'
            }
            aria-describedby={noVoiceAllowance ? 'voice-live-allowance' : undefined}
            title={
              noVoiceAllowance
                ? "Votre formule n'inclut pas de minutes vocales"
                : !supported
                  ? 'Non pris en charge par ce navigateur'
                  : requiresSignIn
                    ? 'Connectez-vous pour parler à VEYVRO'
                    : 'Parler à VEYVRO'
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

        {/*
          Le sélecteur reste ACCESSIBLE à un visiteur : le serveur renvoie le
          catalogue sans jeton, précisément pour que le choix puisse se préparer
          avant de créer un compte. Seul l'aperçu — une vraie génération
          facturée — demande une connexion.
        */}
        <button
          type="button"
          className={`voice-live-picker${requiresSignIn ? ' is-locked' : ''}`}
          onClick={() => setPickerOpen(true)}
          aria-label={requiresSignIn ? 'Choisir une voix — un compte sera nécessaire pour l’écouter' : 'Changer la voix de VEYVRO'}
          title={requiresSignIn ? 'Choisir une voix — connexion requise pour l’aperçu' : 'Changer la voix'}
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

      {/*
        Invitation à se connecter. Elle ne protège rien : elle explique. La
        protection est côté serveur (`401 auth_required` sans jeton), et la garde
        ci-dessus évite simplement d'engager une négociation vouée à l'échec.
      */}
      {gateReason ? (
        <VoiceSignInNotice
          reason={gateReason}
          onClose={() => setGateReason(null)}
          onSignIn={() => {
            setGateReason(null)
            onRequireSignIn?.('signin')
          }}
          onSignUp={() => {
            setGateReason(null)
            onRequireSignIn?.('signup')
          }}
        />
      ) : null}

      {pickerOpen && (
        <VoicePicker
          voices={voices}
          selected={selected}
          accessToken={accessToken}
          onSelect={handleVoiceSelect}
          onClose={() => setPickerOpen(false)}
          requiresSignIn={requiresSignIn}
          onRequireSignIn={() => requireAccount('preview')}
          loading={loading}
          saving={saving}
          error={preferenceError}
        />
      )}
    </>
  )
}
