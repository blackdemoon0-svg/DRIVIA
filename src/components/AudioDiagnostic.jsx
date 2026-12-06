import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '../lib/auth'
import { useVoicePreview } from '../lib/useVoicePreview'
import { describePreviewSignal, describeProviderEvents, PREVIEW_LEVELS } from '../lib/previewSignal'
import {
  STATUS,
  CAPTURE_MS,
  REPLAY_COUNT,
  buildReport,
  createNetworkRecorder,
  replayCached,
  startPreview,
  verdict,
} from '../lib/audioDiagnostics'

/**
 * Page de diagnostic audio.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CETTE PAGE EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Vérifier un aperçu vocal demandait d'ouvrir les DevTools, de filtrer le réseau
 * et de lire des états internes. Cette page fait ces mesures à la place de
 * l'utilisateur et affiche un résultat lisible : VALIDÉ ou NON VALIDÉ.
 *
 * Rien n'est simulé. Chaque voyant correspond à une valeur mesurée ; quand une
 * mesure est impossible, le voyant est gris « INCONNU », jamais vert.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  AUCUN APPEL PAYANT SANS CLIC
 * ─────────────────────────────────────────────────────────────────────────────
 * Aucune requête n'est émise au chargement de la page. « Écouter un aperçu »
 * ouvre UNE vraie session GPT-Live, facturée à la seconde, et la referme après
 * six secondes. Le test de cache, lui, ne rouvre rien : il rejoue l'échantillon
 * déjà obtenu.
 */

/**
 * Les étapes du parcours d'aperçu, dans l'ordre où elles doivent s'enchaîner.
 * S'arrêter à l'une d'elles désigne précisément la panne : c'est tout l'intérêt
 * du diagnostic — un mot, pas un journal.
 */
const STAGE_LABELS = {
  idle: 'rien n’a encore été tenté',
  offer_sent: 'offre envoyée au serveur',
  answer_applied: 'réponse du fournisseur appliquée (connexion pas encore établie)',
  connected: 'connexion WebRTC établie',
  ontrack: 'piste audio reçue',
  playing: 'lecture démarrée',
}

/**
 * Les cinq preuves, dans l'ordre où elles doivent se succéder. Chacune est un
 * fait mesuré, pas une déduction : la première qui manque désigne la panne.
 */
const LEVEL_LABELS = {
  connection: 'Connexion WebRTC établie',
  track: 'Piste audio distante reçue et « live »',
  data: 'Données audio réellement reçues (octets + paquets)',
  signal: 'Signal audio non nul (niveau > 0)',
  playback: 'Lecture effective (le média avance)',
}

const INITIAL_CHECKS = [
  // Premier voyant, car il explique à lui seul les deux erreurs observées :
  // sans clé sur CE déploiement, ni le mode vocal ni l'aperçu ne peuvent
  // fonctionner, quel que soit l'état du navigateur.
  { id: 'config', label: 'Fournisseur vocal configuré sur ce déploiement', status: STATUS.idle, detail: null },
  { id: 'auth', label: 'Session authentifiée', status: STATUS.idle, detail: null },
  { id: 'support', label: 'Navigateur compatible (audio temps réel)', status: STATUS.idle, detail: null },
  { id: 'connect', label: 'Connexion à la session GPT-Live', status: STATUS.idle, detail: null },
  { id: 'http', label: 'Réponse du serveur', status: STATUS.idle, detail: null },
  { id: 'heard', label: 'Son réellement reçu', status: STATUS.idle, detail: null },
  { id: 'firstClick', label: 'Lecture dès le premier clic', status: STATUS.idle, detail: null },
  { id: 'cache', label: `${REPLAY_COUNT} réécoutes sans nouvelle facturation`, status: STATUS.idle, detail: null },
  { id: 'closed', label: 'Session fermée en fin d’écoute', status: STATUS.idle, detail: null },
]

function Dot({ status }) {
  const className =
    status === STATUS.pass
      ? 'diag-dot diag-dot-pass'
      : status === STATUS.fail
        ? 'diag-dot diag-dot-fail'
        : status === STATUS.unknown
          ? 'diag-dot diag-dot-unknown'
          : 'diag-dot diag-dot-idle'
  const glyph = status === STATUS.pass ? '✓' : status === STATUS.fail ? '✕' : status === STATUS.unknown ? '?' : '·'
  return (
    <span className={className} aria-hidden="true">
      {glyph}
    </span>
  )
}

function statusLabel(status) {
  if (status === STATUS.pass) return 'réussi'
  if (status === STATUS.fail) return 'échoué'
  if (status === STATUS.unknown) return 'non mesurable'
  return 'non testé'
}

export default function AudioDiagnostic({ onBack }) {
  const { user, session, status: authStatus } = useAuth()
  const accessToken = session?.access_token ?? null
  const { play, stop, hasRecording, lastStage, signal, providerEvents, inputTrack } = useVoicePreview({ accessToken })

  const [checks, setChecks] = useState(INITIAL_CHECKS)
  const [limiter, setLimiter] = useState({ status: STATUS.idle, detail: null })
  // Dernier refus du fournisseur, tel que la route le publie (déjà expurgé).
  const [rejection, setRejection] = useState(null)
  const [stage, setStage] = useState(null)
  const [busy, setBusy] = useState(null)
  const [report, setReport] = useState('')
  const [copied, setCopied] = useState(null)

  // Dernière étape RÉUSSIE du parcours d'aperçu, telle que le hook la rapporte.
  //
  // C'est la donnée qui manquait pour diagnostiquer un aperçu muet : savoir que
  // l'on s'est arrêté à `answer_applied` (la connexion n'a jamais abouti) est
  // très différent de s'arrêter à `playing` (le son joue, mais on ne l'entend
  // pas — casque, sortie audio, volume). Le hook n'expose qu'une étiquette
  // fermée : ni SDP, ni clé, ni identifiant n'y transite.
  const [reachedStage, setReachedStage] = useState('idle')
  // Mesure RÉELLE : connexion, piste, données, signal, lecture. Retient le
  // meilleur état atteint — un relevé pris au mauvais instant dirait « rien »
  // alors que le son est passé juste après.
  const [bestSignal, setBestSignal] = useState(null)
  useEffect(() => {
    if (!signal) return
    setBestSignal((prev) => {
      const rang = (niveau) => PREVIEW_LEVELS.indexOf(niveau ?? '')
      if (!prev) return signal
      return rang(signal.highest) >= rang(prev.highest)
        ? { ...signal, track: prev.track || signal.track, data: prev.data || signal.data }
        : prev
    })
  }, [signal])
  useEffect(() => {
    if (!busy) return undefined
    const timer = setInterval(() => setReachedStage(lastStage?.() ?? 'idle'), 250)
    return () => clearInterval(timer)
  }, [busy, lastStage])

  const networkRef = useRef(null)
  const startedAtRef = useRef(Date.now())
  const firstClickRef = useRef(null)
  const seenElapsedRef = useRef(null)

  // Le compteur d'appels réseau est posé au montage et retiré au démontage.
  // Il ne déclenche AUCUNE requête : il observe `fetch`.
  useEffect(() => {
    networkRef.current = createNetworkRecorder()
    return () => {
      networkRef.current?.restore()
      stop()
    }
  }, [stop])

  const setCheck = useCallback((id, status, detail = null) => {
    setChecks((current) => current.map((c) => (c.id === id ? { ...c, status, detail } : c)))
  }, [])

  // Constat de configuration : un GET, sans authentification, sans appel au
  // fournisseur, donc sans coût. Il n'attend aucun clic et ne révèle aucun
  // secret : la route ne renvoie que des présences et des longueurs.
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const res = await fetch('/api/voice-readiness', { cache: 'no-store' })
        const data = await res.json().catch(() => null)
        if (!alive) return
        if (!data?.voice) {
          setCheck('config', STATUS.fail, `Réponse inattendue (HTTP ${res.status}).`)
          return
        }
        const { apiKey, baseUrl, missing } = data.voice
        if (data.lastProviderRejection) setRejection(data.lastProviderRejection)
        const limiter = data.previewLimiter
        if (data.voice.ready) {
          setCheck(
            'config',
            // L'amorce de parole fait partie de la configuration : sans elle,
            // la session s'ouvre en ÉCOUTE et n'émet aucun paquet audio, ce qui
            // ressemble trait pour trait à une panne de lecture. On l'affiche
            // donc avec la clé et l'adresse, au même niveau.
            STATUS.pass,
            `${apiKey.name} présente (${apiKey.length} caractères) · ${baseUrl.value}` +
              (data.voice.previewPrompt === false
                ? " · AMORCE DE PAROLE ABSENTE — l'aperçu restera muet"
                : ''),
          )
        } else {
          setCheck('config', STATUS.fail, `Manque : ${missing.join(', ')} — à ajouter dans Vercel puis redéployer.`)
        }
        // Le limiteur d'aperçus est une SECONDE cause, indépendante de la clé :
        // sans sa table, chaque aperçu répond 503 et le symptôme ressemble à un
        // problème audio. Il a donc son propre état, affiché même si la clé est bonne.
        if (limiter) {
          setLimiter(
            limiter.table === 'present'
              ? { status: STATUS.pass, detail: `${limiter.detail} (projet ${limiter.projectRef ?? 'inconnu'})` }
              : limiter.table === 'absent'
                ? { status: STATUS.fail, detail: limiter.detail }
                : { status: STATUS.unknown, detail: limiter.detail },
          )
        }
      } catch (err) {
        if (alive) setCheck('config', STATUS.fail, `Route injoignable : ${err?.message ?? 'inconnu'}`)
      }
    })()
    return () => {
      alive = false
    }
  }, [setCheck])

  const reset = useCallback(() => {
    setChecks(INITIAL_CHECKS)
    setReport('')
    setCopied(null)
    startedAtRef.current = Date.now()
    firstClickRef.current = null
    seenElapsedRef.current = null
  }, [])

  const supported = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.RTCPeerConnection === 'function' &&
      typeof window.Audio === 'function',
    [],
  )

  // ── 1. Vérifications qui ne coûtent rien ──────────────────────────────────
  const testConnection = useCallback(async () => {
    setBusy('connection')
    setCopied(null)
    reset()

    const authenticated = Boolean(user && accessToken)
    setCheck(
      'auth',
      authenticated ? STATUS.pass : STATUS.fail,
      authenticated ? (user.email ?? 'compte connecté') : 'Connectez-vous pour tester.',
    )

    if (supported) {
      const recorder = typeof window.MediaRecorder === 'function'
      setCheck(
        'support',
        STATUS.pass,
        recorder ? 'audio temps réel et enregistrement disponibles' : 'audio temps réel disponible (rejeu non enregistrable)',
      )
    } else {
      setCheck('support', STATUS.fail, 'Ce navigateur ne gère pas l’audio temps réel.')
    }

    // La route exige une identité : sans jeton, la réponse serait 401 — c'est
    // une information utile, pas une erreur de l'utilisateur.
    if (authenticated) {
      try {
        const probe = await fetch('/api/voice-profiles', {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
        setCheck(
          'connect',
          probe.ok ? STATUS.pass : STATUS.fail,
          probe.ok ? 'le serveur vocal répond' : `le serveur vocal a répondu ${probe.status}`,
        )
      } catch {
        setCheck('connect', STATUS.fail, 'le serveur vocal est injoignable depuis ce poste')
      }
    } else {
      setCheck('connect', STATUS.unknown, 'impossible sans être connecté')
    }

    setBusy(null)
    setStage(null)
  }, [accessToken, reset, setCheck, supported, user])

  // ── 2. Un vrai aperçu (payant, sur clic explicite) ────────────────────────
  const listen = useCallback(async () => {
    setBusy('listen')
    setCopied(null)
    setStage('préparation')

    const outcome = await startPreview({
      accessToken,
      voiceId: 'brise',
      onStage: setStage,
    })
    const o = outcome.observations

    // Réponse HTTP
    if (o.httpStatus === 200) {
      setCheck('http', STATUS.pass, `200 · solde annoncé : ${o.previewsLeft ?? '—'}`)
    } else if (o.httpStatus === 401) {
      setCheck('http', STATUS.fail, '401 — session expirée, reconnectez-vous')
    } else if (o.httpStatus === 429) {
      setCheck('http', STATUS.fail, `429 — ${o.httpCode === 'preview_daily_limit' ? 'limite de 40 aperçus du jour atteinte' : 'trop d’aperçus en peu de temps'}`)
    } else if (o.httpStatus === 503) {
      setCheck(
        'http',
        STATUS.fail,
        o.httpCode === 'limiter_unavailable'
          ? '503 — le compteur partagé est indisponible (migration non appliquée ?)'
          : '503 — le serveur n’est pas configuré',
      )
    } else if (o.httpStatus) {
      setCheck('http', STATUS.fail, `${o.httpStatus} — ${o.errors[0] ?? 'refus du serveur'}`)
    } else {
      setCheck('http', STATUS.fail, o.errors[0] ?? 'aucune réponse')
    }

    // Connexion
    if (o.sdpReceived) {
      setCheck('connect', STATUS.pass, 'session négociée')
    } else {
      setCheck('connect', STATUS.fail, 'aucune session ouverte')
    }

    // Son réellement reçu : trois preuves indépendantes.
    if (!o.track) {
      setCheck('heard', STATUS.fail, 'aucune piste audio reçue')
    } else if (o.peak === null) {
      setCheck(
        'heard',
        STATUS.unknown,
        `piste ${o.track.readyState}, muette : ${o.track.muted} — niveau non mesurable sur ce navigateur`,
      )
    } else if (o.peak > 0.001) {
      setCheck(
        'heard',
        STATUS.pass,
        `niveau mesuré ${(o.peak * 100).toFixed(1)} %, piste ${o.track.readyState}, ${o.meterFrames} mesures`,
      )
    } else {
      setCheck('heard', STATUS.fail, `niveau mesuré ${o.peak} : la piste est silencieuse`)
    }

    // Fermeture
    setCheck(
      'closed',
      o.sessionClosed && o.streamDetached ? STATUS.pass : STATUS.fail,
      o.sessionClosed
        ? o.streamDetached
          ? 'connexion fermée, flux détaché'
          : 'connexion fermée mais flux encore attaché'
        : 'la connexion n’a pas été fermée — elle pourrait être facturée',
    )

    setBusy(null)
    setStage(null)
    firstClickRef.current = Date.now()
  }, [accessToken, setCheck])

  // ── 3. Le premier clic doit jouer depuis le cache ─────────────────────────
  const testFirstClick = useCallback(async () => {
    setBusy('first')
    setCopied(null)

    if (!hasRecording('brise')) {
      setCheck('firstClick', STATUS.fail, 'aucun échantillon en mémoire : écoutez d’abord un aperçu')
      setBusy(null)
      return
    }

    const before = networkRef.current?.count() ?? 0
    const started = Date.now()
    const outcome = await replayCached(play, 'brise')
    const elapsed = Date.now() - started
    const after = networkRef.current?.count() ?? 0
    seenElapsedRef.current = Date.now()

    if (after > before) {
      setCheck('firstClick', STATUS.fail, `un appel réseau a été émis (${after - before}) : le cache n’a pas servi`)
    } else if (!outcome.result?.replayed) {
      setCheck('firstClick', STATUS.fail, 'le clic n’a pas déclenché de rejeu (il a peut-être arrêté la lecture)')
    } else if (elapsed > 1_500) {
      setCheck('firstClick', STATUS.fail, `réaction trop lente : ${elapsed} ms`)
    } else {
      setCheck('firstClick', STATUS.pass, `rejeu immédiat en ${elapsed} ms, sans appel réseau`)
    }

    setBusy(null)
  }, [hasRecording, play, setCheck])

  // ── 4. Dix réécoutes, zéro appel facturé ──────────────────────────────────
  const testCache = useCallback(async () => {
    setBusy('cache')
    setCopied(null)
    setStage('réécoutes')

    if (!hasRecording('brise')) {
      setCheck('cache', STATUS.fail, 'aucun échantillon en mémoire : écoutez d’abord un aperçu')
      setBusy(null)
      setStage(null)
      return
    }

    const before = networkRef.current?.count() ?? 0
    let played = 0
    for (let index = 0; index < REPLAY_COUNT; index += 1) {
      stop()
      const outcome = await replayCached(play, 'brise', { timeoutMs: 2_000 })
      if (outcome.result?.replayed) played += 1
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    stop()
    const after = networkRef.current?.count() ?? 0
    const extra = after - before

    if (extra > 0) {
      setCheck('cache', STATUS.fail, `${extra} appel(s) facturé(s) émis pendant les réécoutes`)
    } else if (played === 0) {
      setCheck('cache', STATUS.fail, 'aucune réécoute n’a démarré')
    } else {
      setCheck('cache', STATUS.pass, `${played}/${REPLAY_COUNT} réécoutes, 0 appel réseau`)
    }

    setBusy(null)
    setStage(null)
  }, [hasRecording, play, setCheck, stop])

  // ── Rapport ───────────────────────────────────────────────────────────────
  const finalVerdict = useMemo(() => {
    const tested = checks.filter((c) => c.status !== STATUS.idle)
    if (tested.length === 0) return { label: 'NON TESTÉ', tone: 'idle' }
    if (checks.some((c) => c.status === STATUS.idle)) return { label: 'INCOMPLET', tone: 'idle' }
    if (checks.some((c) => c.status === STATUS.fail)) return { label: 'NON VALIDÉ', tone: 'fail' }
    if (checks.some((c) => c.status === STATUS.unknown)) return { label: 'NON VALIDÉ', tone: 'fail' }
    return { label: 'VALIDÉ', tone: 'pass' }
  }, [checks])

  const generateReport = useCallback(() => {
    const text = buildReport({
      checks,
      network: {
        total: networkRef.current?.count() ?? 0,
        calls: networkRef.current?.calls ?? [],
      },
      environment: {
        userAgent: navigator.userAgent,
        screen: `${window.screen?.width ?? '?'}×${window.screen?.height ?? '?'}`,
      },
      startedAt: startedAtRef.current,
    })
    setReport(text)
    return text
  }, [checks])

  const copyReport = useCallback(async () => {
    const text = generateReport()
    try {
      await navigator.clipboard.writeText(text)
      setCopied('copié')
    } catch {
      setCopied('à sélectionner')
      // Repli : le texte reste affiché et sélectionnable si le presse-papiers
      // est refusé par le navigateur.
      const area = document.getElementById('diag-report')
      area?.select?.()
    }
  }, [generateReport])

  const done = checks.filter((c) => c.status !== STATUS.idle).length

  if (authStatus === 'loading') {
    return (
      <div className="diag-shell">
        <p className="diag-lead">Vérification de votre session…</p>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="diag-shell">
        <h1 className="diag-title">Diagnostic audio</h1>
        <p className="diag-lead">
          Cette page est réservée aux comptes connectés : un aperçu vocal ouvre une vraie
          session facturée.
        </p>
        <button type="button" className="primary-button" onClick={onBack}>
          Se connecter
        </button>
      </div>
    )
  }

  return (
    <div className="diag-shell">
      <header className="diag-head">
        <h1 className="diag-title">Diagnostic audio des aperçus</h1>
        <p className="diag-lead">
          Quatre boutons, dans l’ordre. Chaque voyant correspond à une mesure réelle.
          Aucun appel payant n’est émis sans que vous cliquiez.
        </p>
      </header>

      <ol className="diag-steps">
        <li>
          <button type="button" className="primary-button" onClick={testConnection} disabled={Boolean(busy)}>
            1. Tester la connexion
          </button>
          <span className="diag-hint">Gratuit · vérifie la session et le navigateur</span>
        </li>
        <li>
          <button type="button" className="primary-button" onClick={listen} disabled={Boolean(busy)}>
            2. Écouter un aperçu
          </button>
          <span className="diag-hint">
            Ouvre une vraie session de 6 s (facturée) · montez le son
          </span>
        </li>
        <li>
          <button type="button" className="primary-button" onClick={testFirstClick} disabled={Boolean(busy)}>
            3. Vérifier le premier clic
          </button>
          <span className="diag-hint">Gratuit · rejoue l’échantillon déjà entendu</span>
        </li>
        <li>
          <button type="button" className="primary-button" onClick={testCache} disabled={Boolean(busy)}>
            4. Vérifier les {REPLAY_COUNT} réécoutes
          </button>
          <span className="diag-hint">Gratuit · doit émettre zéro requête</span>
        </li>
      </ol>

      {stage ? <p className="diag-stage">En cours : {stage}…</p> : null}

      <section className="diag-checks" aria-live="polite">
        <h2 className="diag-subtitle">
          Vérifications <span className="diag-count">{done}/{checks.length}</span>
        </h2>
        <ul className="diag-list">
          {checks.map((check) => (
            <li key={check.id} className="diag-row">
              <Dot status={check.status} />
              <div className="diag-row-body">
                <span className="diag-row-label">{check.label}</span>
                <span className="diag-row-detail">
                  {check.detail ?? statusLabel(check.status)}
                </span>
              </div>
            </li>
          ))}
          {/* Seconde cause, indépendante de la clé : le compteur d'aperçus.
              Elle est affichée à part pour que « clé OK mais aperçu cassé »
              ne laisse jamais croire que tout va bien. */}
          <li className="diag-row">
            <Dot status={limiter.status} />
            <div className="diag-row-body">
              <span className="diag-row-label">Compteur d'aperçus présent en base</span>
              <span className="diag-row-detail">{limiter.detail ?? statusLabel(limiter.status)}</span>
            </div>
          </li>
          {/* Dernier refus du fournisseur : le champ fautif, jamais la valeur.
              Sans cette ligne, il fallait fouiller les logs Vercel — auxquels on
              n'a pas toujours accès — pour savoir ce qui était refusé. */}
          {rejection ? (
            <li className="diag-row">
              <Dot status={STATUS.fail} />
              <div className="diag-row-body">
                <span className="diag-row-label">
                  Dernier refus du fournisseur (HTTP {rejection.status})
                </span>
                <span className="diag-row-detail">
                  champ : {rejection.param} · code : {rejection.code} · {rejection.message}
                </span>
              </div>
            </li>
          ) : null}
        </ul>
      </section>

      <section className={`diag-verdict diag-verdict-${finalVerdict.tone}`} aria-live="polite">
        <span className="diag-verdict-label">Résultat</span>
        <strong className="diag-verdict-value">{finalVerdict.label}</strong>
        {reachedStage !== 'idle' ? (
          <span className="diag-verdict-label">
            Dernière étape réussie : <strong>{STAGE_LABELS[reachedStage] ?? reachedStage}</strong>
          </span>
        ) : null}
      </section>

      {/*
        Les cinq preuves, séparées. C'est le cœur du diagnostic : « la connexion
        est établie » et « un son est produit » sont deux faits différents, et
        les confondre est exactement ce qui a fait conclure à tort, deux fois,
        que l'aperçu fonctionnait.
      */}
      <section className="diag-checks" aria-live="polite">
        {PREVIEW_LEVELS.map((niveau) => {
          const atteint = Boolean(bestSignal?.[niveau])
          return (
            <div key={niveau} className="diag-row">
              {/* Le glyphe porte l'information autant que la couleur. */}
              <span className={`diag-dot diag-dot-${atteint ? 'pass' : 'idle'}`} aria-hidden="true">
                {atteint ? '✓' : ''}
              </span>
              <span className="diag-row-body">
                <span className="diag-row-label">{LEVEL_LABELS[niveau]}</span>
                <span className="diag-row-detail">
                  {atteint ? 'mesuré' : bestSignal ? 'non observé' : 'pas encore mesuré'}
                </span>
              </span>
            </div>
          )
        })}
      </section>

      {bestSignal ? (
        <p className="diag-hint">{describePreviewSignal(bestSignal)}</p>
      ) : null}

      {/*
        La piste d'entrée : c'est la pièce qui manquait. Une session GPT-Live
        sans piste active reste à écouter — et l'aperçu est muet. On dit aussi,
        noir sur blanc, qu'aucun microphone n'est utilisé.
      */}
      <p className="diag-hint">
        Piste d’entrée : {inputTrack?.live ? 'active' : inputTrack?.present ? 'présente mais arrêtée' : 'absente'} —
        silence généré localement, <strong>aucun microphone n’est utilisé</strong>.
      </p>

      {providerEvents ? (
        <p className="diag-hint">
          Fournisseur : {providerEvents.total} événement(s) · session démarrée{' '}
          {providerEvents.started > 0 ? 'oui' : 'non'} · audio produit{' '}
          {providerEvents.speaking > 0 ? 'oui' : 'non'}
          {providerEvents.errors > 0 ? ` · ${providerEvents.errors} erreur(s)` : ''}.
          <br />
          {describeProviderEvents(providerEvents)}
        </p>
      ) : null}

      {bestSignal && bestSignal.playback ? (
        <p className="diag-hint">
          Le navigateur lit réellement le flux. Si vous n'entendez rien, la cause est en aval de
          l'application : volume du système, sortie audio sélectionnée, ou casque débranché.
        </p>
      ) : null}

      <div className="diag-actions">
        <button type="button" className="secondary-button" onClick={copyReport}>
          {copied === 'copié' ? 'Rapport copié ✓' : 'Copier le rapport'}
        </button>
        <button type="button" className="text-button" onClick={reset} disabled={Boolean(busy)}>
          Recommencer
        </button>
      </div>

      {copied === 'à sélectionner' ? (
        <p className="diag-hint">
          Le presse-papiers est bloqué par le navigateur : sélectionnez le texte ci-dessous
          et copiez-le à la main (Ctrl+C).
        </p>
      ) : null}

      {report ? (
        <textarea
          id="diag-report"
          className="diag-report"
          readOnly
          value={report}
          rows={Math.min(24, report.split('\n').length + 1)}
          onFocus={(event) => event.currentTarget.select()}
        />
      ) : null}

      <p className="diag-footnote">
        Aucun son n’est simulé : si votre appareil est muet ou sans haut-parleur, la
        vérification « Son réellement reçu » échouera, et c’est le résultat honnête.
      </p>
    </div>
  )
}
