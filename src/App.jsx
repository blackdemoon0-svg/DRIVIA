import { useState, useRef, useCallback, useEffect, useMemo } from 'react'
import { useAuth } from './lib/auth'
import { useChat } from './lib/useChat'
import Scene from './components/scene/Scene'
import ChristmasDecor from './components/ChristmasDecor'
import Sidebar from './components/Sidebar'
import Topbar from './components/Topbar'
import HomeView from './components/HomeView'
import ChatView from './components/ChatView'
import ConversationsView from './components/ConversationsView'
import BattleView from './components/BattleView'
import AuthView from './components/AuthView'
import ProfileView from './components/ProfileView'
import SettingsView from './components/SettingsView'
import HelpView from './components/HelpView'
import VoiceLiveButton from './components/VoiceLiveButton'
import QuoteDialog from './components/QuoteDialog'
import AboutDialog from './components/AboutDialog'
import AudioDiagnostic from './components/AudioDiagnostic'

export default function App() {
  const { user, isDemo, status, session } = useAuth()
  const chat = useChat()
  const [view, setView] = useState(() => (typeof window !== 'undefined' && window.location.pathname.startsWith('/diagnostic-audio') ? 'diagnostic' : 'chat'))
  const [authMode, setAuthMode] = useState('signin')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [quoteOpen, setQuoteOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [input, setInput] = useState('')
  const textareaRef = useRef(null)
  const accessToken = session?.access_token ?? null
  const composerDisabled = status === 'loading'

  // Le bouton vocal vit dans la barre de saisie et il est monté POUR TOUT LE
  // MONDE, y compris sans compte.
  //
  // Pourquoi : une fonctionnalité invisible ne se découvre pas. Un visiteur doit
  // voir que VEYVRO parle, et que les voix se choisissent — c'est une partie de
  // ce qu'il vient évaluer. Le composant reste donc affiché, et c'est lui qui
  // invite à se connecter au clic.
  //
  // Cela n'ouvre AUCUN accès : le serveur refuse une session vocale sans jeton
  // (`401 auth_required`), et un aperçu vocal de la même façon. La clé du
  // fournisseur ne quitte jamais le serveur. Masquer le bouton n'était donc pas
  // une protection, seulement une perte de visibilité.
  //
  // Une seule instance partagée entre les deux écrans, sinon passer de l'accueil
  // à la conversation couperait la session en cours.
  const voiceHistory = useMemo(
    () =>
      chat.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role, content: m.content || '' }))
        .filter((m) => m.content.trim().length > 0),
    [chat.messages]
  )

  const hasMessages = chat.messages.length > 0
  const isChatSurface = view === 'chat'

  const navigate = useCallback((next) => {
    setView(next)
    setSidebarOpen(false)
  }, [])

  /**
   * Le visiteur qui touche une commande vocale est envoyé vers la connexion.
   *
   * `mode` distingue « se connecter » de « créer un compte » : les deux boutons
   * de l'invitation ne mènent pas au même écran.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * POURQUOI CE BLOC EST ICI ET NON PLUS HAUT
   *
   * Il utilisait `navigate` dans ses dépendances alors que `navigate` était
   * déclaré trente lignes PLUS BAS. `const` est soumis à la zone morte
   * temporelle : au premier rendu, l'évaluation du tableau `[navigate]` lève
   * « Cannot access before initialization ».
   *
   * L'application entière ne montait donc pas. Le navigateur n'affichait que le
   * fond décoratif vert et rouge du body — exactement l'écran vide signalé.
   * Toute l'interface manquait, pas seulement le visualiseur.
   * ───────────────────────────────────────────────────────────────────────────
   */
  const requireSignIn = useCallback(
    (mode) => {
      setAuthMode(mode === 'signup' ? 'signup' : 'signin')
      navigate('auth')
    },
    [navigate],
  )

  const voiceSlot = useMemo(
    () => (
      <VoiceLiveButton
        session={session}
        accessToken={accessToken}
        history={voiceHistory}
        disabled={composerDisabled}
        onRequireSignIn={user ? undefined : requireSignIn}
      />
    ),
    [user, session, accessToken, voiceHistory, composerDisabled, requireSignIn],
  )

  const focusComposer = useCallback(() => {
    setTimeout(() => textareaRef.current?.focus(), 60)
  }, [])

  const goChat = useCallback(() => {
    navigate('chat')
    focusComposer()
  }, [navigate, focusComposer])

  const newChat = useCallback(() => {
    chat.newChat()
    setInput('')
    navigate('chat')
    focusComposer()
  }, [chat, navigate, focusComposer])

  const handleSubmit = useCallback(
    (e) => {
      e?.preventDefault?.()
      const text = input.trim()
      if (!text || chat.isLoading) return
      // En production, le chat nécessite une connexion. En démo locale, il est ouvert.
      if (!user && !isDemo) {
        setAuthMode('signin')
        navigate('auth')
        return
      }
      setInput('')
      if (textareaRef.current) textareaRef.current.style.height = 'auto'
      chat.send(text)
    },
    [input, chat, user, isDemo, navigate]
  )

  const handleAction = useCallback(
    (prompt) => {
      if (!prompt) return
      setInput(prompt)
      navigate('chat')
      focusComposer()
      if (textareaRef.current) {
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (el) {
            el.style.height = 'auto'
            el.style.height = `${Math.min(el.scrollHeight, 160)}px`
          }
        })
      }
    },
    [navigate, focusComposer]
  )

  const handleQuoteAnalyze = useCallback(
    (file, attachments) => {
      setQuoteOpen(false)
      if (!user && !isDemo) {
        setAuthMode('signin')
        navigate('auth')
        return
      }
      navigate('chat')
      chat.send(`Analyser mon devis de garage : ${file.name}`, { attachments, task: 'garage-quote' })
    },
    [chat, user, isDemo, navigate]
  )

  const openConversation = useCallback(
    (id) => {
      chat.openConversation(id)
      navigate('chat')
    },
    [chat, navigate]
  )

  // Raccourci : Cmd/Ctrl+K pour nouvelle conversation.
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        newChat()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newChat])

  return (
    <div className={`app-shell${hasMessages && isChatSurface ? ' is-chatting' : ''}`}>
      <Scene />
      {/* Édition Spéciale Noël : décor commun à tous les écrans, monté une
          seule fois ici. Comme <Scene/>, il est décoratif et ne capte aucun clic. */}
      <ChristmasDecor />
      <Sidebar
        view={view}
        onNavigate={navigate}
        onNewChat={newChat}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />
      <div className="app-main">
        <Topbar
          onMenu={() => setSidebarOpen(true)}
          onAbout={() => setAboutOpen(true)}
          onProfile={() => navigate(user ? 'profile' : 'auth')}
          view={view}
        />
        <main className={`app-content${isChatSurface ? ' is-chat-surface' : ''}`} id="main">
          {isChatSurface && !hasMessages && (
            <HomeView
              value={input}
              onChange={setInput}
              onSubmit={handleSubmit}
              onStop={chat.stop}
              isLoading={chat.isLoading}
              onOpenQuote={() => setQuoteOpen(true)}
              onAction={handleAction}
              textareaRef={textareaRef}
              disabled={composerDisabled}
              voiceSlot={voiceSlot}
            />
          )}
          {isChatSurface && hasMessages && (
            <ChatView
              messages={chat.messages}
              isLoading={chat.isLoading}
              error={chat.error}
              onUpdateMessage={chat.updateMessage}
              value={input}
              onChange={setInput}
              onSubmit={handleSubmit}
              onStop={chat.stop}
              onOpenQuote={() => setQuoteOpen(true)}
              onAction={handleAction}
              onDismissError={chat.clearError}
              textareaRef={textareaRef}
              disabled={composerDisabled}
              voiceSlot={voiceSlot}
            />
          )}
          {view === 'conversations' && (
            <ConversationsView
              conversations={chat.conversations}
              activeId={chat.activeId}
              onOpen={openConversation}
              onDelete={chat.deleteConversation}
              onRename={chat.renameConversation}
              onNew={newChat}
              user={user}
            />
          )}
          {view === 'battle' && <BattleView />}
          {view === 'settings' && <SettingsView />}
          {view === 'help' && <HelpView onStartChat={goChat} />}
          {view === 'profile' && <ProfileView onSignIn={() => { setAuthMode('signin'); navigate('auth') }} conversationCount={chat.conversations.length} />}
          {view === 'auth' && (
            <AuthView
              mode={authMode}
              onModeChange={setAuthMode}
              onSignedIn={() => navigate('chat')}
            />
          )}
          {/*
            Page de diagnostic audio, servie sur /diagnostic-audio.
            Elle est protégée deux fois : le composant refuse de s'afficher sans
            session, et la route serveur `/api/voice-preview` exige de toute façon
            un jeton valide. Un aperçu coûte de l'argent : aucun visiteur
            anonyme ne doit pouvoir en déclencher un.
          */}
          {view === 'diagnostic' && (
            <AudioDiagnostic
              onBack={() => {
                setAuthMode('signin')
                navigate('auth')
              }}
            />
          )}
        </main>
      </div>

      {quoteOpen && <QuoteDialog onClose={() => setQuoteOpen(false)} onAnalyze={handleQuoteAnalyze} />}
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
    </div>
  )
}
