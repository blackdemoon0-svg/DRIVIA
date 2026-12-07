/**
 * Commandes vocales AVANT connexion.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI EST PROUVÉ ICI
 *
 * 1. Les boutons Voice Live et « Voix » sont VISIBLES pour un visiteur.
 * 2. Les toucher n'ouvre AUCUN accès facturé : pas de micro demandé, pas de
 *    pair WebRTC ouvert, aucun `POST /api/voice-session`, aucun
 *    `/api/voice-preview`. C'est vérifié par des compteurs d'effets de bord, pas
 *    par la lecture d'un commentaire.
 * 3. L'invitation s'affiche et mène à la connexion.
 * 4. Après connexion, les commandes fonctionnent normalement.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI N'EST PAS PROUVÉ ICI
 *
 * La protection serveur elle-même : elle est vérifiée séparément, en appelant
 * les routes avec un faux Supabase (voir `voice-gate-server.test.mjs`). Ce
 * fichier-ci ne teste que le navigateur — il ne prétend pas qu'il suffirait.
 */

import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const React = require('react')
globalThis.React = React
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let checks = 0
const pass = (label) => {
  checks += 1
  console.log(`PASS  ${label}`)
}

const { installFakeBrowser, tone } = await import('./fake-browser.mjs')
const TR = require('react-test-renderer')

const env = installFakeBrowser()

// ── Interception réseau : tout appel est enregistré, et refusé proprement.
//    Un refus explicite vaut mieux qu'un `fetch` réel : si une requête partait,
//    elle serait visible dans `env.permissions.fetch`, et c'est cela qu'on
//    vérifie.
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  env.permissions.fetch.push({ url: String(url), method: init.method ?? 'GET' })
  return {
    ok: true,
    status: 200,
    json: async () => ({ defaultVoice: 'brise', voices: [], selected: null }),
    headers: { get: () => null },
  }
}
env.window.fetch = globalThis.fetch

const { default: VoiceLiveButton } = await import('../../src/components/VoiceLiveButton.jsx')
const { default: VoicePicker } = await import('../../src/components/VoicePicker.jsx')

const nodeMock = () => null

/** Rend le bouton vocal et laisse les effets se poser. */
async function mountButton(props = {}) {
  let renderer = null
  await TR.act(async () => {
    renderer = TR.create(React.createElement(VoiceLiveButton, props), { createNodeMock: nodeMock })
  })
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 40))
  })
  return renderer
}

const textOf = (node) => {
  const out = []
  const walk = (n) => {
    if (n == null) return
    if (typeof n === 'string') return out.push(n)
    if (Array.isArray(n)) return n.forEach(walk)
    if (n.children) n.children.forEach(walk)
  }
  walk(node)
  return out.join(' ')
}

const buttonsOf = (renderer) => renderer.root.findAll((n) => n.type === 'button')
// Insensible à la casse : les libellés varient (« Démarrer une conversation
// vocale » vs « Conversation vocale — connexion requise »), et un test ne doit
// pas dépendre d'une majuscule.
const byLabel = (renderer, fragment) =>
  buttonsOf(renderer).filter((b) =>
    String(b.props['aria-label'] || '').toLowerCase().includes(fragment.toLowerCase()),
  )

// ===========================================================================
// 1. Visiteur : les deux commandes sont VISIBLES
// ===========================================================================
{
  const r = await mountButton({ accessToken: null })
  const json = r.toJSON()
  assert.ok(json !== null, 'le bloc vocal est rendu pour un visiteur (il ne disparaît plus)')

  const mic = byLabel(r, 'Conversation vocale')
  assert.equal(mic.length, 1, 'le bouton Voice Live est présent')
  const picker = byLabel(r, 'voix')
  assert.ok(picker.length >= 1, 'le bouton de sélection des voix est présent')
  pass('avant connexion : Voice Live ET sélection des voix sont visibles')

  // Ils doivent être actionnables au clavier : visibles mais inertes serait un
  // piège. `disabled` ne doit pas être posé à cause de l'absence de compte.
  assert.ok(!mic[0].props.disabled, 'le bouton Voice Live n’est pas désactivé du fait de l’absence de compte')
  pass('les boutons restent actionnables : ils invitent, ils ne sont pas morts')

  await TR.act(async () => r.unmount())
}

// ===========================================================================
// 2. Visiteur : toucher Voice Live n'ouvre AUCUN accès facturé
// ===========================================================================
{
  env.permissions.getUserMedia = 0
  env.permissions.peerConnections = 0
  env.permissions.fetch.length = 0

  let requested = null
  const r = await mountButton({ accessToken: null, onRequireSignIn: (m) => (requested = m) })

  const mic = byLabel(r, 'Conversation vocale')[0]
  await TR.act(async () => {
    mic.props.onClick()
  })
  await TR.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })

  // ── Les effets de bord interdits
  assert.equal(env.permissions.getUserMedia, 0, 'aucune demande de microphone')
  assert.equal(env.permissions.peerConnections, 0, 'aucun pair WebRTC ouvert')
  const sessionCalls = env.permissions.fetch.filter((c) => c.url.includes('/api/voice-session'))
  assert.equal(sessionCalls.length, 0, 'aucune requête POST /api/voice-session')
  const previewCalls = env.permissions.fetch.filter((c) => c.url.includes('/api/voice-preview'))
  assert.equal(previewCalls.length, 0, 'aucune requête /api/voice-preview')
  pass('visiteur → zéro micro, zéro pair WebRTC, zéro session facturée')

  // ── L'invitation, elle, doit apparaître
  const text = textOf(r.toJSON())
  assert.ok(/Connectez-vous pour parler/.test(text), 'l’invitation explique pourquoi')
  assert.ok(text.includes('Se connecter'), 'un bouton « Se connecter » est proposé')
  assert.ok(text.includes('Créer un compte'), 'un bouton « Créer un compte » est proposé')
  pass('le clic affiche une invitation avec les deux issues')

  // ── Et elle mène quelque part
  const signIn = buttonsOf(r).find((b) => textOf(b.props.children?.[0] ?? '') === 'Se connecter' ||
    String(b.props.children) === 'Se connecter')
  const signUp = buttonsOf(r).find((b) => String(b.props.children) === 'Créer un compte')
  assert.ok(signIn, 'le bouton « Se connecter » est cliquable')
  assert.ok(signUp, 'le bouton « Créer un compte » est cliquable')
  await TR.act(async () => signUp.props.onClick())
  assert.equal(requested, 'signup', '« Créer un compte » demande bien l’inscription')
  pass('l’invitation mène à l’écran de connexion, avec le bon mode')

  await TR.act(async () => r.unmount())
}

// ===========================================================================
// 3. Visiteur : le catalogue s'ouvre, l'aperçu ne se déclenche pas
// ===========================================================================
{
  const voices = [
    { id: 'brise', label: 'Brise', language: 'Français', accent: '—', presentation: 'feminine', featured: true, previewAvailable: false },
    { id: 'vesper', label: 'Vesper', language: 'Anglais', accent: 'Britannique', presentation: 'masculine', featured: true, previewAvailable: false },
  ]

  const previewAttempts = []
  let renderer = null
  await TR.act(async () => {
    renderer = TR.create(
      React.createElement(VoicePicker, {
        voices,
        selected: 'brise',
        onSelect: () => {},
        onClose: () => {},
        accessToken: null,
        requiresSignIn: true,
        onRequireSignIn: (why) => previewAttempts.push(why ?? 'signin'),
      }),
      { createNodeMock: nodeMock },
    )
  })
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })

  const text = textOf(renderer.toJSON())
  // Le catalogue est consultable : c'est la décision du serveur, qui renvoie les
  // voix sans jeton pour que le choix se prépare avant l'inscription.
  assert.ok(text.includes('Brise'), 'la voix Brise est listée pour un visiteur')
  assert.ok(text.includes('Vesper'), 'la voix Vesper est listée pour un visiteur')
  assert.ok(text.includes('voix féminine'), 'la présentation féminine est indiquée')
  assert.ok(text.includes('voix masculine'), 'la présentation masculine est indiquée')
  pass('visiteur : les voix féminines et masculines sont consultables, avec leur présentation')

  // Les boutons d'aperçu existent, mais sont bloqués et expliquent pourquoi.
  const previews = buttonsOf(renderer).filter((b) => String(b.props['aria-label'] || '').includes('aperçu'))
  assert.ok(previews.length >= 2, 'un bouton d’aperçu par voix')
  assert.ok(previews.every((b) => b.props.disabled), 'les aperçus sont bloqués sans compte')
  assert.ok(
    previews.some((b) => String(b.props.title || '').includes('Connectez-vous')),
    'le blocage est expliqué : connexion requise, pas « navigateur incompatible »',
  )
  pass('visiteur : aperçus visibles mais bloqués, avec le bon motif')

  // Et même en forçant le clic, aucun aperçu ne part.
  env.permissions.fetch.length = 0
  await TR.act(async () => {
    previews[0].props.onClick()
  })
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })
  const previewCalls = env.permissions.fetch.filter((c) => c.url.includes('/api/voice-preview'))
  assert.equal(previewCalls.length, 0, 'aucun appel à /api/voice-preview')
  assert.ok(previewAttempts.length >= 1, 'le clic a bien demandé la connexion')
  pass('visiteur : forcer un aperçu déclenche l’invitation, jamais une facture')

  await TR.act(async () => renderer.unmount())
}

// ===========================================================================
// 4. Connecté : tout fonctionne comme avant
// ===========================================================================
{
  env.permissions.fetch.length = 0
  const r = await mountButton({ accessToken: 'jeton-de-test', session: { user: { id: 'u1' } } })

  const mic = byLabel(r, 'Conversation vocale')
  assert.equal(mic.length, 1, 'le bouton Voice Live est présent')
  assert.ok(!String(mic[0].props['aria-label']).includes('connexion requise'), 'aucune mention de connexion pour un compte')
  const picker = byLabel(r, 'Changer la voix')
  assert.equal(picker.length, 1, 'le sélecteur est dans son état normal')
  pass('connecté : commandes normales, sans mention de connexion')

  // Le catalogue est bien demandé au serveur, comme avant.
  const profileCalls = env.permissions.fetch.filter((c) => c.url.includes('/api/voice-profiles'))
  assert.ok(profileCalls.length >= 1, 'le catalogue est chargé auprès du serveur')
  pass('connecté : le catalogue est chargé normalement')

  await TR.act(async () => r.unmount())
}

// ===========================================================================
// 5. La 3D reste branchée après connexion
// ===========================================================================
{
  const { default: VoiceStage } = await import('../../src/components/VoiceStage.jsx')
  const micStream = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.3 })))
  const remoteStream = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.01 })))

  let renderer = null
  await TR.act(async () => {
    renderer = TR.create(
      React.createElement(VoiceStage, {
        open: true,
        onClose: () => {},
        micStream,
        remoteStream,
        transcript: [],
        status: 'live',
        micEnabled: true,
        onToggleMic: () => {},
        onStop: () => {},
        voiceLabel: 'Brise',
        quota: { limitMinutes: 10, remainingSeconds: 300 },
      }),
      { createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null) },
    )
  })
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 60))
  })
  // Les images doivent être exécutées DANS `act` : le diagnostic est un état
  // React mis à jour depuis la boucle de rendu. Hors `act`, l'arbre lu reste
  // celui du premier rendu et les niveaux affichés sont périmés.
  await TR.act(async () => {
    for (let i = 0; i < 90; i += 1) env.flushFrame()
  })

  // Le visualiseur dessine en Canvas 2D : les niveaux mesurés sont publiés dans
  // le diagnostic du canvas, ce qui se vérifie aussi bien qu'un uniforme.
  const canvasNode = renderer.root.findAllByType('canvas')[0]
  const niveaux = String(canvasNode.props['data-viz-levels'] ?? '0/0')
  const [niveauVous, niveauVeyvro] = niveaux.split('/').map(Number)
  // On vérifie la progression, pas un seuil absolu : un niveau figé serait le
  // signe d'une mesure morte.
  const max = Math.max(niveauVous, niveauVeyvro)
  const min = Math.min(niveauVous, niveauVeyvro)
  assert.ok(max > 0.3, `la visualisation réagit au flux réel (max ${max.toFixed(2)})`)
  assert.ok(max > min, `les deux formes ne reçoivent pas la même valeur (${min.toFixed(2)} … ${max.toFixed(2)})`)
  assert.equal(canvasNode.props['data-viz-engine'], 'canvas2d', 'le moteur Canvas 2D est actif')
  pass(`connecté : la visualisation réactive au flux réel est intacte (${min.toFixed(2)} … ${max.toFixed(2)})`)

  await TR.act(async () => renderer.unmount())
}

globalThis.fetch = realFetch
env.restore()
console.log(`\n${checks} contrôles « avant / après connexion » passés.`)
process.exit(0)
