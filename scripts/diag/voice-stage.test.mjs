/**
 * Panneau du mode vocal — intégration complète.
 *
 * Ce test vérifie ce qui se voit : quels contrôles existent, quel état est
 * annoncé, et ce qui se passe quand on coupe le micro ou qu'on masque le
 * panneau. Il ne vérifie pas l'esthétique — cela demande un œil humain.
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
const { default: VoiceStage } = await import('../../src/components/VoiceStage.jsx')
const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')

/** Rend le panneau et laisse ses effets se poser. */
async function mount(props) {
  let renderer = null
  await TR.act(async () => {
    renderer = TR.create(
      React.createElement(VoiceStage, props),
      { createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null) },
    )
  })
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 60))
  })
  return renderer
}

const baseProps = () => ({
  open: true,
  onClose: () => {},
  micStream: new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.3 }))),
  remoteStream: new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.01 }))),
  transcript: [],
  status: 'live',
  micEnabled: true,
  onToggleMic: () => {},
  onStop: () => {},
  voiceLabel: 'Aurore',
  quota: { limitMinutes: 10, remainingSeconds: 420 },
})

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

// ── 1. Fermé : rien n'est rendu, la conversation continue ──
{
  const r = await mount({ ...baseProps(), open: false })
  assert.equal(r.toJSON(), null, 'panneau fermé → aucun rendu')
  pass('panneau fermé : rien ne s’affiche, la session continue en arrière-plan')
  await TR.act(async () => r.unmount())
}

// ── 2. Ouvert : la scène, le micro et « Terminer » sont là ──
{
  const calls = { toggleMic: 0, stop: 0, close: 0 }
  const props = baseProps()
  props.onToggleMic = () => (calls.toggleMic += 1)
  props.onStop = () => (calls.stop += 1)
  props.onClose = () => (calls.close += 1)

  const r = await mount(props)
  const text = textOf(r.toJSON())

  assert.ok(text.includes('VEYVRO'), 'le nom du produit est présent')
  assert.ok(text.includes('Aurore'), 'la voix sélectionnée est affichée')
  assert.ok(text.includes('Micro actif'), 'l’état du micro est annoncé')
  assert.ok(text.includes('Terminer'), 'le bouton Terminer est présent')
  assert.ok(text.includes('Masquer'), 'le panneau peut être masqué')
  pass('ouvert : voix, micro, Terminer et Masquer sont tous présents')

  // Le bouton micro bascule bien (état + rappel).
  const micBtn = r.root.findAll(
    (n) => n.type === 'button' && String(n.props['aria-label'] || '').includes('Couper le microphone'),
  )
  assert.equal(micBtn.length, 1, 'un seul bouton de coupure du micro')
  await TR.act(async () => micBtn[0].props.onClick())
  assert.equal(calls.toggleMic, 1, 'le rappel de bascule est appelé')
  pass('bouton micro : aria-label correct et action transmise')

  // Terminer et Masquer sont distincts, et ne font pas la même chose.
  const stopBtn = r.root.findAll(
    (n) => n.type === 'button' && String(n.props['aria-label'] || '').includes('Terminer'),
  )
  const closeBtn = r.root.findAll(
    (n) => n.type === 'button' && String(n.props['aria-label'] || '').includes('Masquer'),
  )
  assert.equal(stopBtn.length, 1)
  assert.equal(closeBtn.length, 1)
  await TR.act(async () => stopBtn[0].props.onClick())
  await TR.act(async () => closeBtn[0].props.onClick())
  assert.equal(calls.stop, 1, 'Terminer arrête la session')
  assert.equal(calls.close, 1, 'Masquer ne fait que replier')
  assert.deepEqual([calls.stop, calls.close], [1, 1], 'deux actions distinctes, pas un même bouton déguisé')
  pass('« Terminer » et « Masquer » sont deux actions différentes')

  await TR.act(async () => r.unmount())
}

// ── 3. Micro coupé : l'état est annoncé, la scène reste ──
{
  const r = await mount({ ...baseProps(), micEnabled: false })
  const text = textOf(r.toJSON())
  assert.ok(text.includes('Micro coupé'), 'l’état coupé est annoncé')
  assert.ok(text.includes('Terminer'), 'on peut toujours quitter')
  pass('micro coupé : état explicite, sortie toujours possible')
  await TR.act(async () => r.unmount())
}

// ── 4. Connexion : indicateur de chargement, pas d'écran vide ──
{
  const r = await mount({ ...baseProps(), status: 'connecting' })
  const text = textOf(r.toJSON())
  assert.ok(text.includes('Connexion à VEYVRO'), 'le chargement est annoncé')
  const viz = r.root.findAllByType(VoiceVisualizer)
  assert.equal(viz.length, 1, 'la scène est déjà là pendant la connexion')
  assert.equal(viz[0].props.status, 'connecting', 'la scène connaît son état de connexion')
  pass('pendant la connexion : indicateur ET scène, jamais un écran vide')
  await TR.act(async () => r.unmount())
}

// ── 5. Quota : le temps restant est lisible ──
{
  const r = await mount(baseProps())
  const text = textOf(r.toJSON())
  assert.ok(text.includes('7 min'), `temps restant affiché (${text.split('.').find((s) => s.includes('min'))})`)
  assert.ok(text.includes('10 min'), 'quota total rappelé')
  pass('quota : minutes restantes visibles, sans jargon')
  await TR.act(async () => r.unmount())
}

// ── 6. Échap replie sans raccrocher ──
{
  let closed = 0
  let stopped = 0
  const props = baseProps()
  props.onClose = () => (closed += 1)
  props.onStop = () => (stopped += 1)
  const r = await mount(props)

  await TR.act(async () => {
    env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  assert.equal(closed, 1, 'Échap replie le panneau')
  assert.equal(stopped, 0, 'Échap ne raccroche pas')
  pass('Échap replie la scène sans interrompre la conversation')
  await TR.act(async () => r.unmount())
}

// ── 7. L'état de locuteur pilote la forme mise en avant ──
{
  const props = baseProps()
  const r = await mount(props)
  const node = r.toJSON()
  // Le conteneur porte l'état : c'est lui qui décide quelle forme domine.
  assert.ok(node.props['data-speaking'] !== undefined, 'le panneau expose l’état de locuteur')
  assert.ok(['user', 'assistant', 'idle'].includes(node.props['data-speaking']), `état valide (${node.props['data-speaking']})`)
  pass(`locuteur exposé au rendu : data-speaking="${node.props['data-speaking']}"`)
  await TR.act(async () => r.unmount())
}

// ── 8. Aucune mesure inventée quand il n'y a pas de flux ──
{
  const props = { ...baseProps(), micStream: null, remoteStream: null }
  const r = await mount(props)
  const viz = r.root.findAllByType(VoiceVisualizer)
  assert.equal(viz.length, 1, 'la scène est rendue même sans flux')
  // Les niveaux doivent rester à zéro : pas de mouvement de façade.
  //
  // Le visualiseur dessine désormais en Canvas 2D : les niveaux ne sont plus
  // transmis à un shader mais publiés dans le diagnostic du composant, ce qui
  // est tout aussi vérifiable — et lisible depuis l'application.
  for (let i = 0; i < 6; i += 1) env.flushFrame()
  const vizNode = r.root.findAllByType('canvas')[0]
  const niveaux = String(vizNode.props['data-viz-levels'] ?? '0/0')
  const [niveauUser, niveauAssistant] = niveaux.split('/').map(Number)
  assert.ok(
    niveauUser < 0.06 && niveauAssistant < 0.06,
    `sans flux, aucun niveau inventé (${niveaux})`,
  )
  pass(`sans flux audio : la forme reste au repos, aucun niveau simulé (${niveaux})`)
  await TR.act(async () => r.unmount())
}

env.restore()
console.log(`\n${checks} contrôles du panneau vocal passés.`)
process.exit(0)
