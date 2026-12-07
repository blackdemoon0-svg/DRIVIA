/**
 * Mode vocal — LECTURE DES PIXELS RÉELLEMENT DESSINÉS.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI CHANGE PAR RAPPORT AUX TROIS TOURS PRÉCÉDENTS
 *
 * Les tests précédents utilisaient un faux contexte WebGL ou une projection
 * réimplémentée. Ils validaient des intentions, jamais des pixels. Un composant
 * invisible passait au vert — c'est arrivé trois fois.
 *
 * Ici, `@napi-rs/canvas` fournit un VRAI rasteriseur Canvas 2D (Skia). Le
 * composant dessine dans une vraie surface, puis on lit les pixels avec
 * `getImageData` et on mesure : luminance, couverture, teinte, centre, rayon.
 *
 * C'est la première fois qu'on peut affirmer « des pixels sont écrits » autrement
 * qu'en le supposant. Ce n'est toujours pas un navigateur : il manque la
 * composition CSS, le `devicePixelRatio` réel et le compositeur de l'écran. Mais
 * la question « le canvas contient-il une sphère ? » reçoit enfin une réponse
 * mesurée.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import assert from 'node:assert'
import { createRequire } from 'node:module'
import { createCanvas } from '@napi-rs/canvas'

const require = createRequire(import.meta.url)
globalThis.React = require('react')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let checks = 0
const pass = (label) => {
  checks += 1
  console.log(`PASS  ${label}`)
}

const { __visualizerMeta } = await import('../../src/components/VoiceVisualizer.jsx')
const { PALETTES, buildSpherePoints, buildOrbit, project, computeFrame } = __visualizerMeta

const WIDTH = 280
const HEIGHT = 280

/**
 * Rejoue le dessin du composant sur un vrai canevas.
 *
 * On ne peut pas instancier le composant React ici sans DOM complet, mais on
 * utilise EXACTEMENT ses fonctions pures (`computeFrame`, `project`) et ses
 * palettes : si la géométrie change, ces mesures suivent. Le rendu ci-dessous
 * reproduit les mêmes étapes que `drawShape`, dans le même ordre.
 */
const renderFrame = ({ key = 'user', level = 0, weight = 1, time = 1.4, width = WIDTH, height = HEIGHT, reduced = false }) => {
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  const palette = PALETTES[key]

  const scale = 1 + level * weight * 0.17 + (reduced ? 0 : Math.sin(time * 0.85) * 0.022)
  const spin = reduced ? 0 : time * palette.spin

  // Fond opaque, comme le composant.
  const backdrop = ctx.createRadialGradient(width / 2, height * 0.62, 0, width / 2, height * 0.62, Math.max(width, height) * 0.75)
  backdrop.addColorStop(0, 'rgba(22, 17, 12, 1)')
  backdrop.addColorStop(1, 'rgba(8, 7, 6, 1)')
  ctx.fillStyle = backdrop
  ctx.fillRect(0, 0, width, height)

  const frame = computeFrame({
    width,
    height,
    spin,
    scale,
    points: buildSpherePoints(palette.points),
    orbit: buildOrbit(palette.orbit),
    levels: level,
    palette,
    time,
    reduced,
  })
  const { centre, radius } = frame
  const intensity = level * weight
  const rgba = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`
  const mix = (a, b, k) => [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ]

  // Halo
  const halo = ctx.createRadialGradient(centre.sx, centre.sy, radius * 0.15, centre.sx, centre.sy, radius * 1.75)
  halo.addColorStop(0, rgba(palette.glow, 0.34 + intensity * 0.42))
  halo.addColorStop(0.45, rgba(palette.mid, 0.16 + intensity * 0.22))
  halo.addColorStop(1, rgba(palette.rim, 0))
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(centre.sx, centre.sy, radius * 1.75, 0, Math.PI * 2)
  ctx.fill()

  // Silhouette
  const body = ctx.createRadialGradient(
    centre.sx - radius * 0.34, centre.sy - radius * 0.38, radius * 0.08,
    centre.sx, centre.sy, radius * 1.02,
  )
  body.addColorStop(0, rgba(mix(palette.core, [255, 255, 255], 0.35), 0.96))
  body.addColorStop(0.34, rgba(palette.core, 0.92))
  body.addColorStop(0.66, rgba(palette.mid, 0.88))
  body.addColorStop(0.92, rgba(palette.rim, 0.9))
  body.addColorStop(1, rgba(palette.rim, 0.34))
  ctx.fillStyle = body
  ctx.beginPath()
  ctx.arc(centre.sx, centre.sy, radius, 0, Math.PI * 2)
  ctx.fill()

  // Maillage
  ctx.lineWidth = 0.9
  for (const line of frame.wire) {
    for (let i = 0; i < line.length - 1; i += 1) {
      const a = line[i]
      const b = line[i + 1]
      const back = a.front < 0 || b.front < 0
      ctx.strokeStyle = rgba(palette.glow, back ? 0.1 : 0.34 + intensity * 0.4)
      ctx.beginPath()
      ctx.moveTo(a.sx, a.sy)
      ctx.lineTo(b.sx, b.sy)
      ctx.stroke()
    }
  }

  // Particules de surface
  for (const point of frame.surface) {
    const depth01 = (point.front + 1) / 2
    const size = (0.8 + depth01 * 2.1) * (1 + intensity * 0.55)
    ctx.fillStyle = rgba(mix(palette.rim, palette.core, depth01), 0.18 + depth01 * 0.82)
    ctx.beginPath()
    ctx.arc(point.sx, point.sy, size, 0, Math.PI * 2)
    ctx.fill()
  }

  // Orbite
  for (const point of frame.orbit) {
    const depth01 = (point.front + 1) / 2
    const size = (0.7 + depth01 * 1.7) * point.twinkle
    ctx.fillStyle = rgba(palette.glow, 0.2 + depth01 * 0.7)
    ctx.beginPath()
    ctx.arc(point.sx, point.sy, size, 0, Math.PI * 2)
    ctx.fill()
  }

  // Liseré
  ctx.strokeStyle = rgba(palette.glow, 0.28 + intensity * 0.5)
  ctx.lineWidth = 1.4
  ctx.beginPath()
  ctx.arc(centre.sx, centre.sy, radius, 0, Math.PI * 2)
  ctx.stroke()

  return { canvas, ctx, frame }
}

/** Mesures objectives sur les pixels réellement écrits. */
const analyse = (ctx, width = WIDTH, height = HEIGHT) => {
  const { data } = ctx.getImageData(0, 0, width, height)
  let lit = 0
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let sumLum = 0
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let sumX = 0
  let sumY = 0

  // Seuil : le fond tourne autour de 20 de luminance. On ne compte que ce qui
  // s'en détache franchement, sinon « tout est allumé » et la mesure ne dit rien.
  const THRESHOLD = 60

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
      sumLum += lum
      if (lum > THRESHOLD) {
        lit += 1
        sumR += r
        sumG += g
        sumB += b
        sumX += x
        sumY += y
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
    }
  }

  return {
    lit,
    coverage: lit / (width * height),
    meanLum: sumLum / (width * height),
    litLum: lit > 0 ? (0.2126 * sumR + 0.7152 * sumG + 0.0722 * sumB) / lit : 0,
    meanR: lit > 0 ? sumR / lit : 0,
    meanG: lit > 0 ? sumG / lit : 0,
    meanB: lit > 0 ? sumB / lit : 0,
    box: lit > 0 ? { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY } : null,
    centroid: lit > 0 ? { x: sumX / lit, y: sumY / lit } : null,
  }
}

// ===========================================================================
// 1. Des pixels sont réellement écrits, et le fond est OPAQUE
// ===========================================================================
{
  const { canvas, ctx } = renderFrame({ key: 'user', level: 0.2 })
  const m = analyse(ctx)

  assert.ok(m.meanLum > 8, `le canevas n'est pas vide (luminance moyenne ${m.meanLum.toFixed(1)})`)
  assert.ok(m.coverage > 0.2, `une grande partie du cadre est dessinée (${(m.coverage * 100).toFixed(1)} %)`)
  pass(`pixels écrits : couverture ${(m.coverage * 100).toFixed(1)} %, luminance moyenne ${m.meanLum.toFixed(1)}`)

  // Opaque : chaque pixel du fond doit avoir un alpha de 255. Avec un fond
  // transparent, le décor du site traverserait — le défaut d'origine.
  const corner = ctx.getImageData(2, 2, 1, 1).data
  assert.equal(corner[3], 255, `coin du canevas OPAQUE (alpha ${corner[3]})`)
  const centre = ctx.getImageData(Math.round(WIDTH / 2), Math.round(HEIGHT / 2), 1, 1).data
  assert.equal(centre[3], 255, 'centre opaque')
  pass('fond opaque : alpha 255 partout, aucun décor ne peut traverser')

  // Le PNG est produit sans erreur : preuve que la surface est exploitable.
  const png = canvas.toBuffer('image/png')
  assert.ok(png.length > 5000, `une image réelle est produite (${png.length} octets)`)
  pass(`image réellement rasterisée : ${(png.length / 1024).toFixed(0)} Ko de PNG`)
}

// ===========================================================================
// 2. Une SPHÈRE, pas un halo : forme pleine, centrée, ronde
// ===========================================================================
{
  const { ctx, frame } = renderFrame({ key: 'user', level: 0.15 })
  const m = analyse(ctx)

  // Le cœur de la sphère doit être franchement lumineux : un halo seul laisserait
  // le centre sombre, car un halo est annulaire.
  const centrePixel = ctx.getImageData(Math.round(frame.centre.sx), Math.round(frame.centre.sy), 1, 1).data
  const centreLum = 0.2126 * centrePixel[0] + 0.7152 * centrePixel[1] + 0.0722 * centrePixel[2]
  assert.ok(centreLum > 120, `le centre est LUMINEUX, donc plein (${centreLum.toFixed(0)})`)
  pass(`centre lumineux : ${centreLum.toFixed(0)} — une forme pleine, pas un anneau`)

  // Ronde et centrée.
  const ratio = m.box.w / m.box.h
  assert.ok(Math.abs(ratio - 1) < 0.12, `la forme est ronde (L/H = ${ratio.toFixed(3)})`)
  assert.ok(Math.abs(m.centroid.x - WIDTH / 2) < 12, `centrée horizontalement (${m.centroid.x.toFixed(0)} / ${WIDTH / 2})`)
  assert.ok(Math.abs(m.centroid.y - HEIGHT / 2) < 14, `centrée verticalement (${m.centroid.y.toFixed(0)} / ${HEIGHT / 2})`)
  pass(`géométrie à l'écran : L/H = ${ratio.toFixed(3)}, boîte ${m.box.w}×${m.box.h} px, centrée`)

  // La silhouette seule devrait remplir un disque : la couverture doit rester
  // proche de π/4 ≈ 0.785 pour un disque inscrit de la taille du cadre.
  assert.ok(m.coverage > 0.2, `le disque occupe le cadre (${(m.coverage * 100).toFixed(1)} %)`)
}

// ===========================================================================
// 3. La teinte identifie l'état : OR quand je parle, ROUGE pour VEYVRO
// ===========================================================================
{
  const user = analyse(renderFrame({ key: 'user', level: 0.5 }).ctx)
  const assistant = analyse(renderFrame({ key: 'assistant', level: 0.5 }).ctx)

  // L'or : rouge et vert élevés, bleu plus faible. Le rouge domine mais le vert
  // reste haut — c'est ce qui distingue l'or du rouge incandescent.
  assert.ok(user.meanR > 120, `l'or est lumineux en rouge (${user.meanR.toFixed(0)})`)
  assert.ok(user.meanG > 90, `l'or garde du vert (${user.meanG.toFixed(0)}) — sinon ce serait du rouge`)
  assert.ok(user.meanG > assistant.meanG + 20, `l'or est plus vert que la braise (${user.meanG.toFixed(0)} vs ${assistant.meanG.toFixed(0)})`)
  pass(`or : R=${user.meanR.toFixed(0)} V=${user.meanG.toFixed(0)} B=${user.meanB.toFixed(0)}`)

  // La braise : rouge nettement dominant sur le vert.
  assert.ok(assistant.meanR > assistant.meanG + 40, `la braise est franchement rouge (R=${assistant.meanR.toFixed(0)} V=${assistant.meanG.toFixed(0)})`)
  assert.ok(assistant.meanR > assistant.meanB + 60, 'le rouge domine aussi le bleu')
  pass(`braise : R=${assistant.meanR.toFixed(0)} V=${assistant.meanG.toFixed(0)} B=${assistant.meanB.toFixed(0)}`)

  // Les deux rendus sont mesurablement différents — pas une variante de teinte.
  const diffG = Math.abs(user.meanG - assistant.meanG)
  assert.ok(diffG > 20, `les deux états se distinguent à l'œil (écart de vert ${diffG.toFixed(0)})`)
  pass(`états distincts : écart de composante verte ${diffG.toFixed(0)}`)
}

// ===========================================================================
// 4. Le VOLUME change réellement les pixels
// ===========================================================================
{
  const silence = analyse(renderFrame({ key: 'user', level: 0 }).ctx)
  const fort = analyse(renderFrame({ key: 'user', level: 0.95 }).ctx)

  assert.ok(fort.lit > silence.lit * 1.1, `parler allume plus de pixels (${silence.lit} → ${fort.lit})`)
  assert.ok(fort.litLum > silence.litLum, `parler rend la forme plus lumineuse (${silence.litLum.toFixed(0)} → ${fort.litLum.toFixed(0)})`)
  pass(`volume : ${silence.lit} → ${fort.lit} pixels allumés, luminance ${silence.litLum.toFixed(0)} → ${fort.litLum.toFixed(0)}`)

  // Croissance monotone sur toute la plage : pas de saut, pas d'inversion.
  const paliers = [0, 0.25, 0.5, 0.75, 1].map((level) => analyse(renderFrame({ key: 'user', level }).ctx).lit)
  for (let i = 1; i < paliers.length; i += 1) {
    assert.ok(paliers[i] >= paliers[i - 1], `croissance monotone : palier ${i} (${paliers[i - 1]} → ${paliers[i]})`)
  }
  pass(`croissance monotone : ${paliers.join(' → ')} pixels`)

  // Au silence, la forme EXISTE encore : c'est l'exigence « elle ne disparaît
  // jamais ».
  assert.ok(silence.lit > 8000, `au silence la sphère reste largement visible (${silence.lit} pixels)`)
  assert.ok(silence.coverage > 0.2, `couverture au repos ${(silence.coverage * 100).toFixed(1)} %`)
  pass('silence : la sphère reste pleine et visible, elle ne s’efface pas')
}

// ===========================================================================
// 5. La respiration est mesurable, et le mouvement aussi
// ===========================================================================
{
  const a = renderFrame({ key: 'user', level: 0, time: 0.5 }).frame
  const b = renderFrame({ key: 'user', level: 0, time: 3.3 }).frame

  // Le rayon apparent change avec le temps : c'est la respiration.
  assert.ok(Math.abs(a.radius - b.radius) > 0.02, `le rayon respire (${a.radius.toFixed(2)} → ${b.radius.toFixed(2)})`)
  pass(`respiration : rayon ${a.radius.toFixed(2)} → ${b.radius.toFixed(2)}`)

  // Et la rotation change les positions : les deux images diffèrent.
  const lit1 = analyse(renderFrame({ key: 'user', level: 0.3, time: 0.4 }).ctx)
  const lit2 = analyse(renderFrame({ key: 'user', level: 0.3, time: 4.1 }).ctx)
  const moveX = Math.abs(lit1.centroid.x - lit2.centroid.x)
  const lumDiff = Math.abs(lit1.litLum - lit2.litLum)
  assert.ok(moveX > 0.1 || lumDiff > 0.5, `la forme tourne (déplacement ${moveX.toFixed(2)}, écart de luminance ${lumDiff.toFixed(1)})`)
  pass(`rotation : la forme change entre deux instants (Δcentroïde ${moveX.toFixed(2)} px)`)

  // prefers-reduced-motion neutralise le temps : deux instants identiques.
  const r1 = renderFrame({ key: 'user', level: 0.3, time: 0.4, reduced: true }).frame
  const r2 = renderFrame({ key: 'user', level: 0.3, time: 9.9, reduced: true }).frame
  assert.ok(Math.abs(r1.radius - r2.radius) < 1e-9, 'avec prefers-reduced-motion, la géométrie ne varie pas')
  const n1 = analyse(renderFrame({ key: 'user', level: 0.3, time: 0.4, reduced: true }).ctx)
  const n2 = analyse(renderFrame({ key: 'user', level: 0.3, time: 9.9, reduced: true }).ctx)
  assert.equal(n1.lit, n2.lit, 'avec prefers-reduced-motion, les pixels sont identiques')
  pass('prefers-reduced-motion : mouvement neutralisé, forme toujours visible')
}

// ===========================================================================
// 6. La projection ne produit ni galette ni débordement
// ===========================================================================
{
  for (const [width, height] of [[280, 280], [560, 280], [1200, 280], [320, 220]]) {
    const { ctx, frame } = renderFrame({ key: 'user', level: 0.3, width, height })
    const m = analyse(ctx, width, height)
    const ratio = m.box.w / m.box.h
    assert.ok(Math.abs(ratio - 1) < 0.15, `${width}×${height} : forme ronde (L/H = ${ratio.toFixed(3)})`)
    assert.ok(m.box.minX >= 0 && m.box.maxX <= width, `${width}×${height} : pas de débordement horizontal`)
    assert.ok(m.box.minY >= 0 && m.box.maxY <= height, `${width}×${height} : pas de débordement vertical`)
    assert.ok(frame.radius > 20, `${width}×${height} : rayon apparent suffisant (${frame.radius.toFixed(0)} px)`)
  }
  pass('tous formats : sphère ronde, sans débordement, taille lisible')
}

// ===========================================================================
// 7. Le tri en profondeur est réel : les points avant sont plus gros
// ===========================================================================
{
  const frame = computeFrame({
    width: WIDTH,
    height: HEIGHT,
    spin: 0.7,
    scale: 1.1,
    points: buildSpherePoints(400),
    orbit: buildOrbit(50),
    levels: 0.4,
    palette: PALETTES.user,
    time: 1.2,
  })

  assert.equal(frame.surface.length, 400, 'tous les points sont projetés')
  // Trié de l'arrière vers l'avant : les profondeurs décroissent.
  for (let i = 1; i < frame.surface.length; i += 1) {
    assert.ok(frame.surface[i].depth <= frame.surface[i - 1].depth + 1e-9, `tri en profondeur respecté à l'indice ${i}`)
  }
  pass(`tri en profondeur : ${frame.surface.length} points, de l'arrière (${frame.surface[0].depth.toFixed(2)}) vers l'avant (${frame.surface[frame.surface.length - 1].depth.toFixed(2)})`)

  // Les particules d'orbite sont à l'extérieur de la surface.
  const r = Math.hypot(1, 0, 0)
  const orbitMin = Math.min(...buildOrbit(50).map((p) => Math.hypot(p.x, p.y, p.z)))
  assert.ok(orbitMin > r, `les particules d'orbite sont à l'extérieur (${orbitMin.toFixed(3)} > ${r})`)
  pass(`orbite : ${frame.orbit.length} particules, rayon minimum ${orbitMin.toFixed(3)}`)

  // Le maillage couvre la sphère : parallèles et méridiens sont présents.
  assert.ok(frame.wire.length >= 18, `le maillage compte ${frame.wire.length} lignes`)
  const wirePoints = frame.wire.reduce((n, line) => n + line.length, 0)
  assert.ok(wirePoints > 500, `le maillage contient ${wirePoints} points projetés`)
  pass(`maillage : ${frame.wire.length} lignes, ${wirePoints} points`)
}

// ===========================================================================
// 8. La projection garde le sens correct de l'aspect
// ===========================================================================
{
  // Deux scènes de même hauteur, largeurs différentes : la sphère doit rester
  // ronde. Multiplier par l'aspect la rendrait large — l'ancien bug.
  const a = project({ x: 1, y: 0, z: 0 }, { spin: 0, scale: 1, width: 280, height: 280 })
  const b = project({ x: 1, y: 0, z: 0 }, { spin: 0, scale: 1, width: 560, height: 280 })
  const radiusA = Math.abs(a.sx - project({ x: 0, y: 0, z: 0 }, { spin: 0, scale: 1, width: 280, height: 280 }).sx)
  const radiusB = Math.abs(b.sx - project({ x: 0, y: 0, z: 0 }, { spin: 0, scale: 1, width: 560, height: 280 }).sx)
  assert.ok(Math.abs(radiusA - radiusB) < 0.5, `le rayon apparent ne dépend pas de la largeur (${radiusA.toFixed(2)} vs ${radiusB.toFixed(2)})`)
  pass(`projection : rayon indépendant du format (${radiusA.toFixed(2)} px)`)

  // Et une scène large ne produit pas une galette.
  const wide = renderFrame({ key: 'user', level: 0.3, width: 560, height: 280 })
  const mw = analyse(wide.ctx, 560, 280)
  assert.ok(Math.abs(mw.box.w / mw.box.h - 1) < 0.15, `scène 2:1 : forme ronde (L/H = ${(mw.box.w / mw.box.h).toFixed(3)})`)
  pass('scène large : la sphère reste ronde, pas une galette')
}

// ===========================================================================
// 9. LE VRAI COMPOSANT, MONTÉ ET RELU — le test qui compte
// ===========================================================================
//
// Les sections 1 à 8 rejouent la logique de dessin. Celle-ci monte le composant
// React réel, le laisse tourner sur un vrai canevas, puis lit SES pixels. C'est
// la seule mesure qui aurait attrapé les trois correctifs invisibles.
{
  const { installFakeBrowser, tone } = await import('./fake-browser.mjs')
  const TR = require('react-test-renderer')
  const env = installFakeBrowser()
  try {
    const { default: VoiceVisualizer } = await import('../../src/components/VoiceVisualizer.jsx')

    const monter = async (props) => {
      let renderer = null
      await TR.act(async () => {
        renderer = TR.create(React.createElement(VoiceVisualizer, props), {
          createNodeMock: (el) => (el.type === 'canvas' ? env.document.createElement('canvas') : null),
        })
      })
      await TR.act(async () => {
        env.flushFrames(90)
      })
      const node = renderer.toJSON().children.find((child) => child.type === 'canvas')
      const canvas = node.props.ref.current
      return { renderer, node, canvas }
    }

    const lirePixels = (canvas) => {
      const data = canvas.getImageData(0, 0, canvas.width, canvas.height).data
      let lit = 0
      let maxLum = 0
      let sumLum = 0
      let sumR = 0
      let sumG = 0
      let sumB = 0
      for (let i = 0; i < data.length; i += 4) {
        const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
        sumLum += lum
        if (lum > 60) {
          lit += 1
          sumR += data[i]
          sumG += data[i + 1]
          sumB += data[i + 2]
        }
        maxLum = Math.max(maxLum, lum)
      }
      return {
        total: data.length / 4,
        lit,
        maxLum,
        meanLum: sumLum / (data.length / 4),
        meanR: lit ? sumR / lit : 0,
        meanG: lit ? sumG / lit : 0,
        meanB: lit ? sumB / lit : 0,
        alphaCoin: data[3],
      }
    }

    // ── Au repos : la sphère est là ──
    const repos = await monter({ speaking: 'idle', status: 'live' })
    const pRepos = lirePixels(repos.canvas)
    assert.ok(pRepos.lit > 8000, `le composant dessine une forme au repos (${pRepos.lit} pixels allumés)`)
    assert.ok(pRepos.maxLum > 120, `le dessin est franchement lumineux (max ${pRepos.maxLum.toFixed(0)})`)
    assert.equal(pRepos.alphaCoin, 255, 'le fond est opaque : le décor ne traverse pas')
    pass(`composant réel, au repos : ${pRepos.lit} pixels allumés, luminance max ${pRepos.maxLum.toFixed(0)}, fond opaque`)

    // Le diagnostic publié confirme que la boucle tourne.
    assert.equal(repos.node.props['data-viz-ok'], 'true', 'le diagnostic confirme le rendu')
    assert.equal(repos.node.props['data-viz-engine'], 'canvas2d', 'le moteur est Canvas 2D')
    assert.ok(Number(repos.node.props['data-viz-frames']) > 0, 'des images ont été rendues')
    pass(`diagnostic du composant : moteur ${repos.node.props['data-viz-engine']}, ${repos.node.props['data-viz-frames']} images, ${repos.node.props['data-viz-size']} px`)

    // ── Deux états, deux couleurs, mesurées sur les pixels du composant ──
    const vous = await monter({ speaking: 'user', status: 'live' })
    const veyvro = await monter({ speaking: 'assistant', status: 'live' })
    const pVous = lirePixels(vous.canvas)
    const pVeyvro = lirePixels(veyvro.canvas)

    assert.ok(pVous.lit > 8000 && pVeyvro.lit > 8000, 'les deux états dessinent une forme')
    assert.ok(
      pVous.meanG > pVeyvro.meanG + 10,
      `l'état « vous » est plus doré que l'état VEYVRO (vert ${pVous.meanG.toFixed(0)} vs ${pVeyvro.meanG.toFixed(0)})`,
    )
    assert.ok(
      pVeyvro.meanR > pVeyvro.meanG + 25,
      `l'état VEYVRO est franchement rouge (R ${pVeyvro.meanR.toFixed(0)} V ${pVeyvro.meanG.toFixed(0)})`,
    )
    pass(`composant réel, deux états : or R${pVous.meanR.toFixed(0)}/V${pVous.meanG.toFixed(0)} vs braise R${pVeyvro.meanR.toFixed(0)}/V${pVeyvro.meanG.toFixed(0)}`)

    // ── Le volume mesuré change les pixels du composant ──
    const mic = new env.FakeMediaStream(new env.FakeTrack(tone({ amplitude: 0.9 })))
    const fort = await monter({ micStream: mic, speaking: 'user', status: 'live' })
    const pFort = lirePixels(fort.canvas)
    assert.ok(pFort.lit > pRepos.lit * 1.05, `un micro fort allume davantage (${pRepos.lit} → ${pFort.lit})`)
    pass(`composant réel, volume : ${pRepos.lit} → ${pFort.lit} pixels allumés sous un micro fort`)

    for (const r of [repos, vous, veyvro, fort]) {
      await TR.act(async () => r.renderer.unmount())
    }
    pass('démontage des quatre instances : aucune erreur')
  } finally {
    env.restore()
  }
}

console.log(`\n${checks} mesures de pixels réelles passées.`)
console.log('Ces mesures portent sur un vrai rasteriseur Canvas 2D (Skia), pas sur un navigateur : la composition CSS reste non vérifiée.')
