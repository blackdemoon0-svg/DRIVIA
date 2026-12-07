import { CloseIcon, MicIcon } from './Icons'

// Invitation à se connecter, affichée quand un visiteur touche une commande
// vocale.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI UNE CARTE ET PAS UNE INFOBULLE
//
// Les boutons vocaux sont VISIBLES pour un visiteur : leur fonction doit se
// comprendre avant la connexion, sans être grisée au point de sembler mort. Le
// clic ne doit donc pas échouer silencieusement ni se contenter d'un `title` —
// qui n'existe pas au tactile et n'est pas annoncé par un lecteur d'écran. On
// ouvre une carte qui dit trois choses, dans cet ordre : ce qu'est la
// fonctionnalité, ce qu'elle coûte (rien, c'est offert), et quoi faire.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUE CETTE CARTE N'EST PAS
//
// Ce n'est pas une protection. Aucune décision de sécurité ne se prend ici : le
// serveur refuse une session vocale sans jeton (`401 auth_required`), et un
// aperçu sans jeton. Cette carte est un service rendu au visiteur, pas une
// barrière — c'est pour cela qu'elle invite au lieu de bloquer.

export default function VoiceSignInNotice({ reason, onSignIn, onSignUp, onClose }) {
  const isPreview = reason === 'preview'

  return (
    <div
      className="voice-gate"
      role="dialog"
      aria-modal="true"
      aria-labelledby="voice-gate-title"
      aria-describedby="voice-gate-body"
    >
      <button type="button" className="voice-gate-close" onClick={onClose} aria-label="Fermer">
        <CloseIcon size={18} />
      </button>

      <span className="voice-gate-icon" aria-hidden="true">
        <MicIcon size={22} />
      </span>

      <h2 id="voice-gate-title">
        {isPreview ? 'Connectez-vous pour écouter les voix' : 'Connectez-vous pour parler à VEYVRO'}
      </h2>

      <p id="voice-gate-body" className="voice-gate-body">
        {isPreview
          ? 'Chaque aperçu est une véritable génération vocale. Il demande donc un compte — le vôtre, gratuitement.'
          : 'La conversation vocale et les aperçus audio sont offerts, mais ils ont besoin d’un compte : c’est ce qui garantit vos minutes et votre voix préférée d’un appareil à l’autre.'}
      </p>

      <ul className="voice-gate-list">
        <li>Conversation vocale avec VEYVRO, en temps réel</li>
        <li>Voix féminines et masculines, à écouter avant de choisir</li>
        <li>Votre voix préférée conservée sur votre compte</li>
      </ul>

      <div className="voice-gate-actions">
        <button type="button" className="voice-gate-primary" onClick={onSignIn}>
          Se connecter
        </button>
        <button type="button" className="voice-gate-secondary" onClick={onSignUp}>
          Créer un compte
        </button>
      </div>

      <p className="voice-gate-foot">Vous pouvez choisir votre voix plus tard, sans compte.</p>
    </div>
  )
}
