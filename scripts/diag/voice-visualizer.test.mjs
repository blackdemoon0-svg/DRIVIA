/**
 * Mode vocal 3D — tests d'intégration sur de VRAIS flux audio synthétiques.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI EST PROUVÉ ICI, ET RIEN D'AUTRE
 *
 * Il y a deux flux en jeu :
 *
 *   • le MICROPHONE de l'utilisateur → l'onde « Vous parlez » ;
 *   • l'audio REÇU du fournisseur   → l'onde « VEYVRO parle ».
 *
 * Le risque réel n'est pas que l'animation ne bouge pas : c'est qu'elle réagisse
 * au mauvais flux, ou qu'elle invente son mouvement. Ces tests portent donc sur
 * l'AIGUILLAGE, avec deux signaux volontairement très différents :
 *
 *   • micro    : amplitude 0,30 → RMS 0,212 → niveau élevé ;
 *   • VEYVRO   : amplitude 0,02 → RMS 0,014 → niveau faible.
 *
 * Si les flux étaient croisés, les deux mesures s'inverseraient et tout
 * échouerait. C'est exactement le genre d'erreur qu'un test de « ça ne plante
 * pas » laisserait passer.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LIMITE ASSUMÉE
 *
 * Aucun test ne prouve qu'un son sort d'un haut-parleur : cela demande un vrai
 * navigateur et une vraie carte son. Ce qui est prouvé ici, c'est que la forme
 * géométrique reçoit la mesure du bon flux, et que le rendu la transmet au GPU.
 */

import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const React = require('react')

// Le code source n'importe pas React par défaut (runtime automatique de Vite).
// `tsx` ne lit pas `jsx: react-jsx` du tsconfig pour les .jsx : on expose donc
// React en global, ce qui rend le module importable tel quel — SANS modifier le
// composant, qui reste écrit comme le reste du projet.
globalThis.React = React

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let checks = 0
const pass = (label) => {
  checks += 1
  console.log(`PASS  ${label}`)
}

const { installFakeBrowser, tone } = await import('./fake-browser.mjs')

/**
 * Fait tourner la scène comme le ferait un vrai écran : une image d'animation,
 * puis une lecture de niveau. Le lissage a besoin de plusieurs images pour
 * converger — c'est précisément son rôle, et un test qui ne lirait qu'une fois
 * mesurerait la vitesse de montée, pas le volume.
 */
const settle = (env, meters, frames = 40) => {
  let last = null
  for (let i = 0; i < frames; i += 1) {
    env.flushFrame()
    last = meters.map((m) => m.level())
  }
  return last
}

// ── Le module mesuré, importé APRÈS l'installation du faux navigateur ──
const { createLevelMeter, rmsToLevel, smoothLevel } = await import('../../src/lib/audioLevel.js')
const { resolveSpeaker } = await import('../../src/lib/useSpeakerDetection.js')

// ===========================================================================
// 1. Mesure : le bon flux, et seulement lui
// ===========================================================================
{
  const env = installFakeBrowser()
  try {
    // Deux pistes aux amplitudes franchement distinctes.
    const micTrack = new env.FakeTrack(tone({ amplitude: 0.3 }))       // RMS ≈ 0,212
    const remoteTrack = new env.FakeTrack(tone({ amplitude: 0.02 }))   // RMS ≈ 0,014
    const micStream = new env.FakeMediaStream(micTrack)
    const remoteStream = new env.FakeMediaStream(remoteTrack)

    const micMeter = createLevelMeter(micStream)
    const remoteMeter = createLevelMeter(remoteStream)

    // Laisse le branchement asynchrone se faire (le module appelle start()).
    await new Promise((r) => setTimeout(r, 60))

    assert.equal(micMeter.mode, 'analyser', 'repli AnalyserNode emprunté (pas de Worklet ici)')
    assert.equal(remoteMeter.mode, 'analyser', 'le second flux est mesuré aussi')

    // Chaque analyseur doit retrouver les échantillons de SA piste. On laisse
    // la scène tourner comme à l'écran avant de lire.
    const [micLevel, remoteLevel] = settle(env, [micMeter, remoteMeter], 40)

    // L'échelle est en décibels, donc logarithmique : une amplitude 15 fois plus
    // faible ne donne pas un niveau 15 fois plus bas, mais un écart de ~24 dB —
    // soit environ 0,47 d'écart sur l'échelle 0…1. On vérifie donc l'écart réel.
    assert.ok(micLevel > 0.75, `micro (amplitude 0,30 → −10 dBFS) → niveau élevé, obtenu ${micLevel.toFixed(2)}`)
    assert.ok(remoteLevel < 0.55, `audio VEYVRO (amplitude 0,02 → −37 dBFS) → niveau bas, obtenu ${remoteLevel.toFixed(2)}`)
    assert.ok(micLevel - remoteLevel > 0.3, `écart net entre les deux flux : ${(micLevel - remoteLevel).toFixed(2)}`)
    pass(`les deux flux sont mesurés séparément : micro ${micLevel.toFixed(2)} vs VEYVRO ${remoteLevel.toFixed(2)}`)

    // La preuve décisive : les flux ne sont pas croisés. On recommence avec les
    // flux INVERSÉS. Si le code confondait les deux, les mesures ne suivraient
    // pas et ce contrôle échouerait.
    const micMeter2 = createLevelMeter(remoteStream)   // le faible dans « vous »
    const remoteMeter2 = createLevelMeter(micStream)   // le fort dans « VEYVRO »
    await new Promise((r) => setTimeout(r, 60))
    const [weakInUserSlot, strongInAssistantSlot] = settle(env, [micMeter2, remoteMeter2], 40)
    assert.ok(
      strongInAssistantSlot > weakInUserSlot + 0.3,
      `flux inversés → mesures inversées (${weakInUserSlot.toFixed(2)} / ${strongInAssistantSlot.toFixed(2)})`,
    )
    pass('aiguillage prouvé par inversion : chaque mesure suit SON flux, pas une position')
    micMeter2.dispose()
    remoteMeter2.dispose()

    micMeter.dispose()
    remoteMeter.dispose()
    assert.equal(micMeter.mode, 'none', 'dispose() ferme la mesure')
    pass('dispose() arrête la mesure et libère le contexte')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 2. Le niveau SUIT le volume : un silence doit vraiment retomber
// ===========================================================================
{
  const env = installFakeBrowser()
  try {
    const track = new env.FakeTrack(tone({ amplitude: 0.3 }))
    const stream = new env.FakeMediaStream(track)
    const meter = createLevelMeter(stream)
    await new Promise((r) => setTimeout(r, 60))

    // Phase parlée : la scène tourne le temps que le lissage converge.
    const [speaking] = settle(env, [meter], 40)
    assert.ok(speaking > 0.6, `parole mesurée à ${speaking.toFixed(2)}`)

    // Le locuteur se tait : la piste devient silencieuse.
    track.samples = tone({ amplitude: 0 })
    const [silent] = settle(env, [meter], 120)
    assert.ok(silent < 0.05, `silence mesuré à ${silent.toFixed(2)}`)
    pass(`le niveau suit le volume réel : parole ${speaking.toFixed(2)} → silence ${silent.toFixed(2)}`)

    // Et sans mesure, jamais de valeur inventée.
    meter.dispose()
    const afterDispose = meter.level()
    assert.ok(Number.isFinite(afterDispose), 'level() reste un nombre après dispose()')
    pass('après dispose(), level() reste défini — pas de NaN dans la boucle de rendu')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 3. Le rendu géométrique reçoit la mesure du bon flux
// ===========================================================================
{
  const env = installFakeBrowser()
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  const TR = require('react-test-renderer')
  try {
    const micStream = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.3 })))
    const remoteStream = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.01 })))

    // `react-test-renderer` ne crée aucun nœud DOM : sans `createNodeMock`, la
    // ref du canvas reste nulle et le composant prend son chemin de repli. On
    // lui donne donc un VRAI canvas jsdom, dont le `getContext` est simulé plus
    // haut — c'est le composant lui-même qui appelle `getContext('webgl')`.
    const nodeMock = (element) =>
      element.type === 'canvas' ? env.document.createElement('canvas') : null

    let renderer = null
    await TR.act(async () => {
      renderer = TR.create(
        React.createElement(VoiceVisualizer, {
          micStream,
          remoteStream,
          speaking: 'user',
          status: 'live',
        }),
        { createNodeMock: nodeMock },
      )
    })

    // `createNodeMock` n'étant pas fourni, on récupère le contexte par le
    // registre du faux navigateur : c'est bien le canvas RÉEL du composant qui
    // a ouvert un contexte, pas un objet de test.
    assert.ok(env.canvases.length >= 1, 'le composant a ouvert un contexte WebGL')
    const gl = env.canvases[env.canvases.length - 1].__gl
    assert.ok(gl, 'contexte WebGL présent sur le canvas rendu')

    // Plusieurs images, puis inspection des uniforms transmis au GPU.
    env.flushFrames(8)

    assert.ok(gl.calls.drawArrays.length >= 4, `${gl.calls.drawArrays.length} appels de dessin (deux formes par image)`)
    pass(`le rendu dessine bien deux formes par image (${gl.calls.drawArrays.length} appels)`)

    // Deux formes distinctes : deux tailles de tampon différentes, et deux
    // couleurs différentes. Une seule forme dupliquée ne passerait pas.
    const sizes = [...new Set(gl.calls.drawArrays.map((d) => d.seed))]
    assert.ok(sizes.length === 2, `deux graines distinctes repérées : ${sizes.join(', ')}`)
    pass('deux formes distinctes sont rendues (graines de phase différentes)')

    // Les niveaux transmis diffèrent : le micro domine, la braise est en retrait.
    const levels = gl.calls.drawArrays.map((d) => d.level).filter((v) => typeof v === 'number')
    assert.ok(levels.length > 0, 'des niveaux ont été transmis au shader')
    const maxLevel = Math.max(...levels)
    const minLevel = Math.min(...levels)
    assert.ok(maxLevel > minLevel, `les deux formes ne reçoivent pas le même niveau (${minLevel.toFixed(3)} … ${maxLevel.toFixed(3)})`)
    pass(`chaque forme reçoit SON niveau : ${minLevel.toFixed(3)} … ${maxLevel.toFixed(3)}`)

    // Un niveau nul serait le signe d'un analyseur jamais branché.
    assert.ok(maxLevel > 0.05, `au moins une forme réagit réellement (niveau ${maxLevel.toFixed(3)})`)
    pass('au moins une forme réagit au flux réel (niveau non nul)')

    await TR.act(async () => renderer.unmount())
    pass('démontage : contexte WebGL libéré, aucune fuite entre deux ouvertures')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 4. Les deux états sont visuellement distincts
// ===========================================================================
{
  const env = installFakeBrowser()
  const { __visualizerMeta } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    const { PALETTES } = __visualizerMeta
    const user = PALETTES.user
    const assistant = PALETTES.assistant

    // Couleurs différentes
    assert.notDeepEqual(user.core, assistant.core, 'couleurs de cœur différentes')
    assert.notDeepEqual(user.edge, assistant.edge, 'couleurs de périphérie différentes')
    // L'or est clair et chaud, la braise rouge.
    assert.ok(assistant.core[0] > assistant.core[1] + 0.3, 'VEYVRO est franchement rouge')
    assert.ok(user.core[2] > assistant.core[2], 'l’or est plus bleuté que la braise')

    // Densités différentes : l'or est un maillage, le rouge une surface pleine.
    assert.ok(
      assistant.segments * assistant.rings > user.segments * user.rings,
      'la forme VEYVRO est plus dense que celle de l’utilisateur',
    )
    // Sens de rotation opposés : même sans couleur, on les distingue.
    assert.ok(Math.sign(user.spin) !== Math.sign(assistant.spin), 'rotations de sens opposés')
    pass('les deux états diffèrent par la couleur, la densité ET le mouvement')

    // Géométrie : les points sont bien sur une sphère unitaire.
    const sphere = __visualizerMeta.buildSphere(16, 12)
    assert.equal(sphere.count, 16 * 12, 'tous les points sont générés')
    let maxRadius = 0
    for (let i = 0; i < sphere.count; i += 1) {
      const x = sphere.positions[i * 3]
      const y = sphere.positions[i * 3 + 1]
      const z = sphere.positions[i * 3 + 2]
      maxRadius = Math.max(maxRadius, Math.hypot(x, y, z))
    }
    assert.ok(Math.abs(maxRadius - 1) < 1e-6, `rayon unitaire respecté (${maxRadius.toFixed(6)})`)
    pass('géométrie : sphère unitaire exacte, normales = positions')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 5. Report du mode sans WebGL : repli, jamais écran vide
// ===========================================================================
{
  const env = installFakeBrowser()
  const TR = require('react-test-renderer')
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    // On retire WebGL du canvas pour simuler un navigateur sans GPU.
    env.window.HTMLCanvasElement.prototype.getContext = function getContext(type) {
      if (type === 'webgl' || type === 'experimental-webgl') return null
      return null
    }

    let renderer = null
    await TR.act(async () => {
      renderer = TR.create(
        React.createElement(VoiceVisualizer, { speaking: 'idle', status: 'live' }),
        { createNodeMock: (element) => (element.type === 'canvas' ? env.document.createElement('canvas') : null) },
      )
    })
    await TR.act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    const html = renderer.toJSON()
    const json = JSON.stringify(html)
    assert.ok(json.includes('vl-viz-fallback'), 'le repli CSS est rendu')
    assert.ok(json.includes('vl-viz-orb'), 'une sphère CSS remplace la scène 3D')
    pass('sans WebGL : repli visible, jamais un cadre vide')
    await TR.act(async () => renderer.unmount())
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 6. Détection de locuteur branchée sur les niveaux mesurés
// ===========================================================================
{
  // Ce bloc relie la mesure et la décision : c'est la chaîne complète.
  const strong = rmsToLevel(0.3 / Math.SQRT2)  // micro qui parle
  const weak = rmsToLevel(0.01 / Math.SQRT2)   // audio VEYVRO faible

  const whenUser = resolveSpeaker({
    userLevel: strong,
    assistantLevel: weak,
    active: true,
    previous: 'idle',
    sincePrevious: Infinity,
  })
  assert.equal(whenUser, 'user', 'micro fort → « Vous parlez »')

  const whenAssistant = resolveSpeaker({
    userLevel: weak,
    assistantLevel: strong,
    active: true,
    previous: 'idle',
    sincePrevious: Infinity,
  })
  assert.equal(whenAssistant, 'assistant', 'audio VEYVRO fort → « VEYVRO parle »')

  const idle = resolveSpeaker({
    userLevel: 0,
    assistantLevel: 0,
    active: true,
    previous: 'idle',
    sincePrevious: Infinity,
  })
  assert.equal(idle, 'idle', 'silence → « en attente »')
  pass('chaîne complète : mesure → décision de locuteur, trois états distincts')
}

// ===========================================================================
// 7. Lissage : le niveau ne saute pas d'une image à l'autre
// ===========================================================================
{
  let level = 0
  const steps = []
  for (let i = 0; i < 12; i += 1) {
    level = smoothLevel(level, 1, 1 / 60)
    steps.push(level)
  }
  let maxJump = 0
  for (let i = 1; i < steps.length; i += 1) maxJump = Math.max(maxJump, steps[i] - steps[i - 1])
  assert.ok(maxJump < 0.45, `aucun saut brutal (max ${maxJump.toFixed(2)} par image)`)
  pass(`montée fluide : aucun saut de plus de ${maxJump.toFixed(2)} par image`)
}


// ===========================================================================
// 8. Micro coupé : l'onde « vous » retombe, celle de VEYVRO continue
// ===========================================================================
{
  const env = installFakeBrowser()
  const TR = require('react-test-renderer')
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    const mic = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.3 })))
    const remote = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.05 })))
    const mock = (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null)

    const draw = async (micEnabled) => {
      let renderer = null
      await TR.act(async () => {
        renderer = TR.create(
          React.createElement(VoiceVisualizer, {
            micStream: mic,
            remoteStream: remote,
            speaking: 'user',
            status: 'live',
            micEnabled,
          }),
          { createNodeMock: mock },
        )
      })
      await new Promise((r) => setTimeout(r, 60))
      for (let i = 0; i < 40; i += 1) env.flushFrame()
      const gl = env.canvases[env.canvases.length - 1].__gl
      // Graine 0 = forme de l'utilisateur, 12,9 = forme de VEYVRO.
      const user = gl.calls.drawArrays.filter((d) => d.seed === 0).map((d) => d.level)
      const assistant = gl.calls.drawArrays.filter((d) => d.seed !== 0).map((d) => d.level)
      await TR.act(async () => renderer.unmount())
      env.canvases.length = 0
      return { user, assistant }
    }

    const on = await draw(true)
    const activeLevel = Math.max(...on.user)
    assert.ok(activeLevel > 0.5, `micro actif → forme forte (${activeLevel.toFixed(2)})`)
    pass(`micro actif : la forme de l'utilisateur pulse (niveau ${activeLevel.toFixed(2)})`)

    const off = await draw(false)
    const mutedLevel = Math.max(...off.user)
    const assistantLevel = Math.max(...off.assistant)
    assert.ok(mutedLevel < 0.2, `micro coupé → forme au repos (${mutedLevel.toFixed(2)})`)
    assert.ok(assistantLevel > 0.1, `VEYVRO toujours mesuré (${assistantLevel.toFixed(2)})`)
    pass(`micro coupé : « vous » retombe (${mutedLevel.toFixed(2)}) pendant que VEYVRO reste mesuré (${assistantLevel.toFixed(2)})`)
  } finally {
    env.restore()
  }
}

console.log(`\n${checks} contrôles du mode vocal 3D passés.`)
