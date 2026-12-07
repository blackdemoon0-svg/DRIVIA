/**
 * Mode vocal 3D — contrôles du montage réel et des shaders.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE CE FICHIER A APPRIS À SES DÉPENS
 *
 * Les 25 contrôles de la version précédente passaient au vert alors que le
 * composant n'affichait RIEN dans le navigateur. La raison : le faux contexte
 * WebGL renvoyait des emplacements valides pour des attributs que le vrai
 * compilateur SUPPRIME. Les tests validaient donc un montage que le GPU refuse.
 *
 * Trois garde-fous ont été ajoutés en conséquence, et ce sont eux les plus
 * importants de ce fichier :
 *
 *   1. le faux contexte reproduit la règle réelle — un attribut ou un varying
 *      déclaré mais non utilisé par le shader renvoie -1 / null ;
 *   2. un contrôle statique vérifie qu'aucun attribut du shader n'est inutilisé,
 *      car c'est exactement le défaut qui a causé la panne ;
 *   3. un contrôle exige que le shader soit réellement dessiné en TRIANGLES :
 *      une sphère pleine ne peut pas se confondre avec des halos de fond.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LIMITE ASSUMÉE, ET ELLE EST IMPORTANTE
 *
 * Aucun navigateur n'est disponible dans cet environnement : impossible de
 * prendre une capture d'écran ni de lire les pixels du GPU. Ces contrôles
 * prouvent que le composant demande au navigateur ce qu'il faut, dans le bon
 * ordre, avec des shaders compilables. Ils NE PROUVENT PAS que des pixels
 * apparaissent à l'écran. Seul l'utilisateur peut le constater sur la Preview.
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

/** Extrait un shader du source du composant. */
const grabShader = (source, name) => {
  const at = source.indexOf(`const ${name} = \``)
  const start = source.indexOf('`', at) + 1
  return source.slice(start, source.indexOf('`\n', start))
}

const sourceText = (await import('node:fs')).readFileSync(
  new URL('../../src/components/VoiceVisualizer.jsx', import.meta.url),
  'utf8',
)

const VS = grabShader(sourceText, 'VERTEX_SHADER')
const FS = grabShader(sourceText, 'FRAGMENT_SHADER')

// ===========================================================================
// 1. Le défaut qui a causé la panne : un attribut déclaré et jamais utilisé
// ===========================================================================
{
  const declared = [...VS.matchAll(/^\s*attribute\s+(\w+)\s+(\w+)\s*;/gm)].map((m) => m[2])
  assert.ok(declared.length >= 2, `des attributs sont déclarés (${declared.join(', ')})`)

  const inutilises = []
  for (const name of declared) {
    // Nombre d'occurrences MOINS la déclaration elle-même.
    const uses = (VS.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length - 1
    if (uses === 0) inutilises.push(name)
  }
  assert.deepEqual(
    inutilises,
    [],
    `attribut(s) déclaré(s) mais jamais utilisé(s) — le compilateur les supprime et getAttribLocation renvoie -1 : ${inutilises.join(', ')}`,
  )
  pass(`aucun attribut inutilisé parmi ${declared.length} (${declared.join(', ')}) — la cause racine de la panne est écartée`)

  // Le bug historique précisément : aNormal déclaré sans usage.
  assert.ok(!/^\s*attribute\s+\w+\s+aNormal\s*;/m.test(VS), 'plus aucun attribut aNormal : la normale est calculée dans le shader')
  assert.ok(/normalize\s*\(\s*aPos\s*\)/.test(VS), 'la normale est dérivée de la position dans le shader')
  pass('normale calculée par normalize(aPos) : aucun attribut ne peut être supprimé')
}

// ===========================================================================
// 2. Chaque varying du vertex shader est consommé par le fragment shader
// ===========================================================================
{
  const varyings = [...VS.matchAll(/^\s*varying\s+\w+\s+(\w+)\s*;/gm)].map((m) => m[1])
  assert.ok(varyings.length > 0, 'des varyings sont transmis')
  const orphelins = varyings.filter((name) => !new RegExp(`\\bvarying\\s+\\w+\\s+${name}\\s*;`).test(FS))
  assert.deepEqual(orphelins, [], `varying(s) déclaré(s) côté vertex mais absent(s) du fragment : ${orphelins.join(', ')}`)

  // Et réciproquement : chaque varying du fragment est produit par le vertex.
  const fsVaryings = [...FS.matchAll(/^\s*varying\s+\w+\s+(\w+)\s*;/gm)].map((m) => m[1])
  const fantomes = fsVaryings.filter((name) => !varyings.includes(name))
  assert.deepEqual(fantomes, [], `varying(s) lu(s) par le fragment mais non produit(s) : ${fantomes.join(', ')}`)
  pass(`varyings cohérents dans les deux sens (${varyings.join(', ')})`)
}

// ===========================================================================
// 3. Chaque uniforme utilisé est déclaré, et l'inverse
// ===========================================================================
{
  for (const [label, code] of [['vertex', VS], ['fragment', FS]]) {
    const declares = new Set([...code.matchAll(/^\s*uniform\s+\w+\s+(\w+)\s*;/gm)].map((m) => m[1]))
    const used = new Set([...code.matchAll(/\b(u[A-Z]\w*)\b/g)].map((m) => m[1]))
    const manquants = [...used].filter((name) => !declares.has(name))
    assert.deepEqual(manquants, [], `${label} : uniforme(s) utilisé(s) sans déclaration : ${manquants.join(', ')}`)
  }
  pass('uniformes : tous utilisés sont déclarés, dans les deux shaders')
}

// ===========================================================================
// 4. Le montage réel : contexte créé, boucle qui tourne, dessins exécutés
// ===========================================================================
{
  const env = installFakeBrowser()
  const TR = require('react-test-renderer')
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    const mic = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.3 })))
    const remote = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.2 })))

    let renderer = null
    await TR.act(async () => {
      renderer = TR.create(
        React.createElement(VoiceVisualizer, { micStream: mic, remoteStream: remote, speaking: 'user', status: 'live' }),
        { createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null) },
      )
    })
    // Les images doivent être exécutées DANS `act` : le diagnostic est un état
    // React mis à jour depuis la boucle de rendu. Sans cela, l'assertion lirait
    // un état périmé et conclurait à tort que rien ne tourne.
    await TR.act(async () => {
      env.flushFrames(60)
    })

    const canvas = env.canvases[env.canvases.length - 1]
    assert.ok(canvas, 'le composant a ouvert un contexte WebGL')
    assert.equal(canvas.__glOptions?.alpha, false, 'le contexte est demandé OPAQUE (alpha: false)')
    pass('montage : contexte WebGL créé, options alpha:false respectées')

    const json = JSON.stringify(renderer.toJSON())
    assert.ok(!json.includes('vl-viz-fallback-reason'), `aucun repli : ${(json.match(/Rendu 3D indisponible — ([^"]+)/) || [])[1] || 'rien'}`)
    assert.ok(json.includes('"data-fallback":"false"'), 'le canvas se déclare en rendu 3D actif')
    assert.ok(json.includes('"data-viz-ok":"true"'), 'le diagnostic confirme que le GPU dessine')
    pass('le composant est en rendu 3D, pas en repli')

    const gl = canvas.__gl
    // ── TROIS PASSES PAR FORME ──
    const modes = gl.calls.drawArrays.map((d) => d.mode)
    assert.ok(gl.calls.drawElements.length > 0, 'la sphère PLEINE est dessinée en triangles')
    assert.ok(modes.includes(gl.LINES), 'un maillage filaire est dessiné')
    assert.ok(modes.includes(gl.POINTS), 'des particules sont dessinées')
    pass(`dessins réellement exécutés : ${gl.calls.drawElements.length} triangles, ${modes.filter((m) => m === gl.LINES).length} maillages, ${modes.filter((m) => m === gl.POINTS).length} nuages`)

    // Une sphère pleine, pas un nuage : le nombre de triangles doit être élevé.
    const triangles = gl.calls.drawElements[0]?.count ?? 0
    assert.ok(triangles > 1000, `la surface est un vrai maillage de triangles (${triangles} indices)`)
    pass(`sphère pleine : ${Math.round(triangles / 3)} triangles par forme`)

    // ── LE CANVAS A UNE TAILLE RÉELLE ──
    assert.ok(canvas.width > 0 && canvas.height > 0, `le canvas a des dimensions non nulles (${canvas.width}×${canvas.height})`)
    pass(`canvas dimensionné : ${canvas.width}×${canvas.height} pixels physiques`)

    // ── LE DIAGNOSTIC EXPOSE L'ÉTAT RÉEL ──
    const tree = renderer.toJSON()
    const canvasNode = tree.children.find((child) => child.type === 'canvas')
    assert.ok(canvasNode, 'le canvas est présent dans l’arbre rendu')
    const attrs = canvasNode.props
    assert.equal(attrs['data-viz-ok'], 'true', 'le diagnostic confirme que le rendu tourne')
    assert.ok(Number(attrs['data-viz-size'].split('x')[0]) > 0, `taille réelle non nulle (${attrs['data-viz-size']})`)
    const frames = Number(attrs['data-viz-frames'])
    assert.ok(frames > 0, `des images ont été rendues (${frames})`)
    pass(`diagnostic vivant : ${frames} images, ${attrs['data-viz-fps'] ?? 0} img/s, niveaux ${attrs['data-viz-levels']}`)

    // ── LES NIVEAUX ATTEIGNENT LE SHADER ──
    const levels = gl.calls.drawElements.map((d) => d.level).filter((v) => typeof v === 'number')
    assert.ok(levels.length > 0, 'des niveaux sont transmis au shader')
    const maxLevel = Math.max(...levels)
    const minLevel = Math.min(...levels)
    assert.ok(maxLevel > 0.05, `au moins une forme réagit au volume réel (${maxLevel.toFixed(3)})`)
    assert.ok(maxLevel > minLevel, `les deux formes reçoivent des niveaux distincts (${minLevel.toFixed(3)} … ${maxLevel.toFixed(3)})`)
    pass(`niveaux audio au shader : ${minLevel.toFixed(3)} … ${maxLevel.toFixed(3)}`)

    await TR.act(async () => renderer.unmount())
    pass('démontage : contexte libéré sans erreur')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 5. Le faux contexte refuse ce que le vrai compilateur supprime
// ===========================================================================
{
  const env = installFakeBrowser()
  try {
    const canvas = env.document.createElement('canvas')
    const gl = canvas.getContext('webgl')
    const program = gl.createProgram()

    // Simule un shader où aNormal n'est jamais utilisé : le compilateur le
    // supprime, donc l'emplacement doit être -1 après liaison.
    globalThis.__fakeGlUnusedAttributes = ['aNormal']
    try {
      gl.linkProgram(program)
      const loc = gl.getAttribLocation(program, 'aNormal')
      assert.equal(loc, -1, 'un attribut absent du programme renvoie -1, jamais un index valide')
      const good = gl.getAttribLocation(program, 'aPos')
      assert.ok(good >= 0, 'un attribut réellement utilisé reçoit un index valide')
    } finally {
      globalThis.__fakeGlUnusedAttributes = []
    }
    pass('le harnais rejette un attribut supprimé par le compilateur (défaut du tour 34)')
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 6. Au repos, la forme existe encore : elle respire, elle ne disparaît pas
// ===========================================================================
{
  const env = installFakeBrowser()
  const TR = require('react-test-renderer')
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    let renderer = null
    await TR.act(async () => {
      renderer = TR.create(React.createElement(VoiceVisualizer, { speaking: 'idle', status: 'live' }), {
        createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null),
      })
    })
    env.flushFrames(70)

    const gl = env.canvases[env.canvases.length - 1].__gl
    const derniers = gl.calls.drawElements.slice(-2)
    assert.ok(derniers.length >= 2, 'les deux formes continuent d’être dessinées')

    // Sans aucun flux, la forme reste dessinée et son opacité reste pleine :
    // c'est l'exigence « la sphère ne disparaît jamais ».
    for (const draw of derniers) {
      assert.ok(draw.count > 0, 'la sphère a des triangles à dessiner')
      assert.ok(typeof draw.opacity === 'number' && draw.opacity > 0.5, `opacité jamais faible (${draw.opacity})`)
    }
    pass('au repos : les deux sphères restent pleines et visibles')

    // Et elle bouge : la respiration change l'échelle d'une image à l'autre.
    const scales = gl.calls.uniform1f.filter(([name]) => name === 'uScale').map(([, v]) => v)
    const distinctes = new Set(scales.map((v) => v.toFixed(4)))
    assert.ok(distinctes.size > 1, `la respiration fait varier l'échelle (${distinctes.size} valeurs distinctes)`)
    pass(`respiration : ${distinctes.size} échelles distinctes sur ${scales.length} images rendues`)

    await TR.act(async () => renderer.unmount())
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 7. Un échec de WebGL affiche une raison technique, jamais un cadre muet
// ===========================================================================
{
  const env = installFakeBrowser()
  const TR = require('react-test-renderer')
  const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')
  try {
    const original = env.window.HTMLCanvasElement.prototype.getContext
    env.window.HTMLCanvasElement.prototype.getContext = () => null
    const erreurs = []
    const originalError = console.error
    console.error = (...args) => erreurs.push(args.join(' '))

    let renderer = null
    await TR.act(async () => {
      renderer = TR.create(React.createElement(VoiceVisualizer, { speaking: 'idle', status: 'live' }), {
        createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null),
      })
    })
    console.error = originalError
    env.window.HTMLCanvasElement.prototype.getContext = original

    const json = JSON.stringify(renderer.toJSON())
    assert.ok(json.includes('vl-viz-fallback-reason'), 'la raison du repli est affichée à l’écran')
    assert.ok(/WebGL indisponible/.test(json), `la raison est technique et explicite : ${(json.match(/Rendu 3D indisponible — ([^"\\]+)/) || [])[1]}`)
    assert.ok(erreurs.some((e) => /VoiceVisualizer/.test(e)), 'la panne est aussi écrite dans la console')
    pass('échec WebGL : raison technique affichée ET journalisée, jamais un cadre muet')

    await TR.act(async () => renderer.unmount())
  } finally {
    env.restore()
  }
}

// ===========================================================================
// 8. La géométrie : sphère unitaire, maillage, particules en orbite
// ===========================================================================
{
  globalThis.React = React
  const { __visualizerMeta } = await import('../../src/components/VoiceVisualizer.jsx')
  const { buildGeometry, PALETTES } = __visualizerMeta

  const g = buildGeometry(48, 32, 0.2)
  assert.equal(g.vertexCount, 48 * 32, 'un sommet par (anneau, segment)')
  assert.equal(g.triangles, (32 - 1) * 48 * 2, 'deux triangles par quadrilatère')

  // Surface : tous les sommets sont à rayon 1.
  let maxErr = 0
  for (let i = 0; i < g.vertexCount; i += 1) {
    const r = Math.hypot(g.positions[i * 3], g.positions[i * 3 + 1], g.positions[i * 3 + 2])
    maxErr = Math.max(maxErr, Math.abs(r - 1))
  }
  assert.ok(maxErr < 1e-6, `sphère unitaire exacte (écart ${maxErr.toExponential(2)})`)
  pass(`géométrie : ${g.vertexCount} sommets, ${g.triangles} triangles, rayon unitaire`)

  // Le maillage relie des voisins : pas d'arête traversante.
  assert.equal(g.wireCount % 2, 0, 'les arêtes vont par paires')
  let maxEdge = 0
  for (let i = 0; i < g.wireCount; i += 2) {
    const a = i * 3
    const b = (i + 1) * 3
    const len = Math.hypot(
      g.wire[a] - g.wire[b],
      g.wire[a + 1] - g.wire[b + 1],
      g.wire[a + 2] - g.wire[b + 2],
    )
    maxEdge = Math.max(maxEdge, len)
  }
  assert.ok(maxEdge < 0.35, `aucune arête traversante (max ${maxEdge.toFixed(3)} pour un rayon de 1)`)
  pass(`maillage : ${g.wireCount / 2} segments, plus long ${maxEdge.toFixed(3)}`)

  // Particules : en orbite, donc À L'EXTÉRIEUR de la surface.
  let minR = Infinity
  for (let i = 0; i < g.particleCount; i += 1) {
    minR = Math.min(minR, Math.hypot(g.particles[i * 3], g.particles[i * 3 + 1], g.particles[i * 3 + 2]))
  }
  assert.ok(minR >= 1.0, `les particules sont en orbite, pas sur la surface (min ${minR.toFixed(3)})`)
  pass(`particules : ${g.particleCount} en orbite, rayon minimum ${minR.toFixed(3)}`)

  // Les deux palettes restent distinctes.
  assert.notDeepEqual(PALETTES.user.core, PALETTES.assistant.core, 'couleurs de cœur distinctes')
  assert.ok(PALETTES.assistant.core[0] > PALETTES.assistant.core[1] + 0.3, 'VEYVRO est franchement rouge')
  assert.ok(Math.sign(PALETTES.user.spin) !== Math.sign(PALETTES.assistant.spin), 'rotations de sens opposés')
  assert.ok(PALETTES.assistant.particleRatio > PALETTES.user.particleRatio, 'VEYVRO a plus de particules')
  pass('palettes : or et braise distincts par couleur, rotation et densité')
}

console.log(`\n${checks} contrôles du montage 3D passés.`)
console.log('Rappel : aucun navigateur n’est disponible ici. Ces contrôles ne remplacent pas une capture d’écran.')
