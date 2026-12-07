import { useEffect, useRef, useState } from 'react'
import { CloseIcon } from './Icons'
import { useVoicePreview } from '../lib/useVoicePreview'

// Sélecteur de voix VEYVRO.
//
// Règle d'honnêteté : un aperçu audio n'est joué QUE s'il correspond réellement à
// la voix. Il est produit par une vraie session GPT-Live avec le modèle et la
// voix de la conversation — jamais par un fichier générique, jamais par un autre
// modèle de synthèse dont les voix ne sont pas celles de GPT-Live.

function VoiceRow({
  voice,
  selected,
  onSelect,
  onPreview,
  playing,
  loading,
  previewSupported,
  cached,
  requiresSignIn = false,
}) {
  const initials = voice.label.slice(0, 1).toUpperCase()
  // Deux causes distinctes de blocage, et deux messages distincts : dire
  // « votre navigateur ne peut pas » à un visiteur qui doit simplement se
  // connecter l'enverrait chercher une panne qui n'existe pas.
  const disabled = !previewSupported || requiresSignIn
  return (
    <li className={`voice-row${selected ? ' is-selected' : ''}`}>
      <button
        type="button"
        className="voice-row-main"
        onClick={() => onSelect(voice.id)}
        aria-pressed={selected}
        aria-label={`Choisir la voix ${voice.label}`}
      >
        <span className="voice-avatar" aria-hidden="true">{initials}</span>
        <span className="voice-meta">
          <span className="voice-name">{voice.label}</span>
          <span className="voice-tags">
            {voice.language !== '—' ? voice.language : 'Multilingue'}
            {voice.accent && voice.accent !== '—' ? ` · ${voice.accent}` : ''}
            {' · '}
            {voice.presentation === 'feminine' ? 'voix féminine' : 'voix masculine'}
          </span>
        </span>
      </button>
      <button
        type="button"
        className={`voice-preview${loading ? ' is-loading' : ''}`}
        onClick={() => onPreview(voice)}
        disabled={disabled}
        aria-label={
          loading
            ? `Chargement de l'aperçu de ${voice.label}`
            : playing
              ? `Arrêter l'aperçu de ${voice.label}`
              : `Écouter un aperçu de ${voice.label}`
        }
        title={
          requiresSignIn
            ? 'Connectez-vous pour écouter un aperçu'
            : disabled
              ? "Ce navigateur ne peut pas lire d'aperçu vocal"
              : playing
              ? "Arrêter l'aperçu"
              : cached
                ? `Réécouter ${voice.label} (aucune nouvelle session)`
                : `Écouter ${voice.label}`
        }
      >
        {loading ? '…' : playing ? '■' : '▶'}
      </button>
      {cached && !loading && !playing ? (
        <span className="voice-preview-cached" title="Aperçu déjà écouté — réécoute immédiate" aria-hidden="true" />
      ) : null}
    </li>
  )
}

export default function VoicePicker({
  voices = [],
  selected,
  onSelect,
  onClose,
  loading = false,
  saving = false,
  error = null,
  accessToken = null,
  /**
   * Visiteur non connecté.
   *
   * Le catalogue reste consultable — c'est la décision du serveur, qui renvoie
   * le catalogue même sans jeton (`GET /api/voice-profiles`). Ce qui est bloqué,
   * c'est l'APERÇU : il ouvre une vraie session GPT-Live, donc il est facturé.
   * Un visiteur peut lire les voix et leurs présentations ; il ne peut pas
   * déclencher de dépense.
   */
  requiresSignIn = false,
  onRequireSignIn,
}) {
  const [notice, setNotice] = useState(null)
  const closeRef = useRef(null)
  const { play, stop, playingId, loadingId, error: previewError, supported, hasRecording } = useVoicePreview({ accessToken })

  // Un aperçu en cours doit s'arrêter quand la fenêtre se ferme : laisser une
  // session GPT-Live ouverte facturerait du silence.
  useEffect(() => () => stop(), [stop])

  useEffect(() => {
    if (previewError) setNotice(previewError)
  }, [previewError])

  const preview = (voice) => {
    // Aucune session, aucun son, aucune dépense : on invite à se connecter.
    // C'est une garde d'interface ; le serveur refuse de toute façon
    // (`/api/voice-preview` exige un jeton) — mais mieux vaut ne pas tenter.
    if (requiresSignIn || !accessToken) {
      onRequireSignIn?.()
      return
    }
    setNotice(null)
    void play(voice.id)
  }

  // Échap ferme la fenêtre : un dialogue modal sans issue au clavier est un piège.
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        stop()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, stop])

  const featured = voices.filter((voice) => voice.featured)
  const others = voices.filter((voice) => !voice.featured)

  return (
    <div className="voice-picker" role="dialog" aria-modal="true" aria-label="Choisir la voix de VEYVRO">
      <header className="voice-picker-header">
        <div>
          <h2>Voix de VEYVRO</h2>
          <p>
            Écoutez chaque voix avant de choisir. Votre choix est enregistré sur votre compte. La voix parle toutes
            les langues : changer de langue ne la change pas.
          </p>
        </div>
        <button
          type="button"
          className="voice-close"
          onClick={() => {
            stop()
            onClose?.()
          }}
          aria-label="Fermer"
          ref={closeRef}
        >
          <CloseIcon size={18} />
        </button>
      </header>

      {error && <p className="voice-error" role="alert">Impossible de charger vos voix. Réessayez.</p>}
      {!supported && (
        <p className="voice-notice" role="status">
          Ce navigateur ne peut pas lire d&apos;aperçu vocal. Choisir une voix reste possible.
        </p>
      )}
      {notice && <p className="voice-notice" role="status">{notice}</p>}

      {loading ? (
        <p className="voice-loading">Chargement du catalogue…</p>
      ) : voices.length === 0 ? (
        <p className="voice-loading">Aucune voix disponible pour le moment.</p>
      ) : (
        <div className="voice-groups">
          <section>
            <h3>Suggérées</h3>
            <ul className="voice-list">
              {featured.map((voice) => (
                <VoiceRow
                  key={voice.id}
                  voice={voice}
                  selected={voice.id === selected}
                  onSelect={onSelect}
                  onPreview={preview}
                  playing={playingId === voice.id}
                  loading={loadingId === voice.id}
                  previewSupported={supported}
                  cached={hasRecording(voice.id)}
                  requiresSignIn={requiresSignIn}
                />
              ))}
            </ul>
          </section>
          {others.length > 0 && (
            <section>
              <h3>Toutes les voix</h3>
              <ul className="voice-list">
                {others.map((voice) => (
                  <VoiceRow
                    key={voice.id}
                    voice={voice}
                    selected={voice.id === selected}
                    onSelect={onSelect}
                    onPreview={preview}
                    playing={playingId === voice.id}
                    loading={loadingId === voice.id}
                    previewSupported={supported}
                    cached={hasRecording(voice.id)}
                    requiresSignIn={requiresSignIn}
                  />
                ))}
              </ul>
            </section>
          )}
        </div>
      )}

      <footer className="voice-picker-footer">
        <span aria-live="polite">
          {saving ? 'Enregistrement…' : 'Votre voix est appliquée dès la prochaine session vocale.'}
        </span>
        <button type="button" className="voice-done" onClick={() => { stop(); onClose?.() }}>
          Terminé
        </button>
      </footer>
    </div>
  )
}
