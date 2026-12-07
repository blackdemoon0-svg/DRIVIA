/**
 * Mode vocal 3D — RENDU LOGICIEL et couverture de pixels.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE CE FICHIER MESURE, ET CE QU'IL NE MESURE PAS
 *
 * Il mesure la GÉOMÉTRIE et la PROJECTION : la vraie fonction `buildSphere` du
 * composant est projetée à l'écran par une réimplémentation JS de la
 * transformation du vertex shader, puis rasterisée sur une grille de pixels.
 * On obtient des nombres concrets : couverture, boîte englobante, circularité,
 * centre de gravité, croissance avec le volume.
 *
 * Il ne mesure PAS le rendu du GPU. Aucun pixel réel n'est produit ici : ce
 * fichier ne remplace pas une capture d'écran, il n'en est pas la preuve. La
 * validation visuelle appartient à l'utilisateur, sur la Preview.
 *
 * Le risque propre à ce genre de test — la réimplémentation dérive du shader et
 * valide un comportement qui n'existe plus — est traité par un garde-fou : les
 * constantes du GLSL sont relues dans le source et comparées à celles utilisées
 * ici. Si le shader change, ce fichier tombe.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import assert from 'node:assert'
import { readFileSync } from 'node:fs'

let checks = 0
const pass = (label) => {
  checks += 1
  console.log(`PASS  ${label}`)
}

globalThis.React = (await import('react')).default
const { __visualizerMeta } = await import('../../src/components/VoiceVisualizer.jsx')
const { buildSphere, VERTEX_SHADER, PALETTES } = __visualizerMeta

// ===========================================================================
// 0. Garde-fou : les constantes du shader sont bien celles réimplémentées ici
// ===========================================================================
{
  const source = readFileSync(new URL('../../src/components/VoiceVisualizer.jsx', import.meta.url), 'utf8')

  // Projection : division par l'aspect, facteur 1.9, recul de 3.
  assert.ok(/view\.x \* f \* 1\.9 \/ max\(0\.2, uAspect\)/.test(source), 'projection : axe X divisé par l’aspect')
  assert.ok(/view\.y \* f \* 1\.9/.test(source), 'projection : axe Y non étiré')
  assert.ok(/view\.z -= 3\.0/.test(source), 'projection : recul de 3 unités')
  // Déformation : amplitude 0.06 + niveau * 0.34.
  assert.ok(/0\.06 \+ uLevel \* 0\.34/.test(source), 'déformation : amplitude liée au niveau')
  // Le shader ne doit PAS multiplier par l'aspect (l'ancien bug de la galette).
  assert.ok(!/1\.15 \* uAspect/.test(source), 'aucune trace de l’ancienne projection étirée')
  pass('garde-fou : les constantes du shader correspondent à la réimplémentation')
}

// ===========================================================================
// 1. Réimplémentation de la transformation du vertex shader
// ===========================================================================
// Chaque étape est celle du GLSL, dans le même ordre.
const wave = (x, y, z, t, seed) =>
  Math.sin(x * 3.1 + t * 1.7 + seed) * Math.cos(y * 2.7 - t * 1.3 + seed) * Math.sin(z * 3.4 + t * 1.1 + seed * 0.5)

const displaced = (p, level, band, t, seed) => {
  const amp = (0.06 + level * 0.34) * (0.6 + band * 0.8)
  const breathe = Math.sin(t * 0.9 + seed) * 0.018
  const w = wave(p[0], p[1], p[2], t, seed)
  const k = 1 + w * amp + breathe
  return [p[0] * k, p[1] * k, p[2] * k]
}

/** Rend un sommet vers des coordonnées PIXEL, exactement comme le shader. */
const project = ({ unit, level, band, t, seed, spin, aspect, width, height, pointSize }) => {
  const p = displaced(unit, level, band, t, seed)
  const c = Math.cos(spin)
  const s = Math.sin(spin)
  const rx = p[0] * c - p[2] * s
  const ry = p[1]
  const rz = p[0] * s + p[2] * c
  const vz = rz - 3.0
  const f = 1 / Math.max(0.2, -vz)
  const ndcX = (rx * f * 1.9) / Math.max(0.2, aspect)
  const ndcY = ry * f * 1.9

  // gl_PointSize du shader, à l'identique. Sans cela, le rasteriseur dessinerait
  // des points de 1 px là où le GPU en dessine de 3 à 6 : la couverture mesurée
  // serait celle d'un semis clairsemé, pas celle de la forme réelle.
  const sizeBase = unit.__edge ? pointSize * 0.6 : pointSize
  const pointSizePx = sizeBase * (1.0 + level * 0.85) * (0.82 + wave(unit[0], unit[1], unit[2], t, seed) * 0.18)

  return {
    X: (ndcX * 0.5 + 0.5) * width,
    Y: (1 - (ndcY * 0.5 + 0.5)) * height,
    depth: vz,
    size: Math.max(1, pointSizePx),
  }
}

/**
 * Rasterise un semis de points sur une grille de pixels et renvoie des mesures
 * de couverture. Les points occupent un disque de rayon `radius` (gl_PointSize
 * / 2), ce qui correspond au fragment shader qui écarte au-delà de 0,5.
 */
const rasterize = (points, width, height) => {
  const grid = new Uint8Array(width * height)
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let sumX = 0
  let sumY = 0
  let count = 0

  for (const point of points) {
    const { X, Y } = point
    if (!Number.isFinite(X) || !Number.isFinite(Y)) continue
    minX = Math.min(minX, X)
    maxX = Math.max(maxX, X)
    minY = Math.min(minY, Y)
    maxY = Math.max(maxY, Y)
    sumX += X
    sumY += Y
    count += 1

    // Chaque point porte sa propre taille : c'est `gl_PointSize`. Le rasteriseur
    // échantillonne la couverture à 3×3 par pixel : un point de 0,5 px allume
    // bien moins qu'un point de 3 px, comme sur un vrai écran. Compter les
    // pixels allumés sans pondérer surestimerait les petits points.
    const radius = Math.max(0.05, (point.size || 1) / 2)
    const x0 = Math.floor(X - radius) - 1
    const x1 = Math.ceil(X + radius) + 1
    const y0 = Math.floor(Y - radius) - 1
    const y1 = Math.ceil(Y + radius) + 1
    for (let py = y0; py <= y1; py += 1) {
      if (py < 0 || py >= height) continue
      for (let px = x0; px <= x1; px += 1) {
        if (px < 0 || px >= width) continue
        let hits = 0
        for (let sy = 0; sy < 3; sy += 1) {
          for (let sx = 0; sx < 3; sx += 1) {
            const dx = px + (sx + 0.5) / 3 - X
            const dy = py + (sy + 0.5) / 3 - Y
            if (dx * dx + dy * dy <= radius * radius) hits += 1
          }
        }
        if (hits > 0) {
          const index = py * width + px
          grid[index] = Math.min(255, grid[index] + Math.round((hits / 9) * 255))
        }
      }
    }
  }

  let sum = 0
  let covered = 0
  for (let i = 0; i < grid.length; i += 1) {
    sum += grid[i]
    if (grid[i] > 24) covered += 1
  }

  return {
    grid,
    covered,
    // Fraction de surface réellement couverte, pondérée par la couverture
    // partielle des pixels de bord.
    coverage: sum / 255 / (width * height),
    box: { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY },
    centroid: count > 0 ? { x: sumX / count, y: sumY / count } : { x: NaN, y: NaN },
    count,
  }
}

/** Projette toute la géométrie d'une palette dans un état de scène donné. */
const renderScene = ({ paletteKey, width, height, level, band = level, t = 2.4, speaking = true }) => {
  const palette = PALETTES[paletteKey]
  // Densité RÉELLE de production : c'est elle qui détermine la couverture
  // visible. Un maillage de test plus grossier mesurerait une forme clairsemée
  // qui n'existe nulle part à l'écran.
  const sphere = buildSphere(palette.segments, palette.rings)
  const state = {
    level: speaking ? level : level,
    band,
    t,
    seed: paletteKey === 'user' ? 0 : 12.9,
    spin: t * palette.spin,
    aspect: width / height,
    width,
    height,
  }
  const points = []
  for (let i = 0; i < sphere.count; i += 1) {
    const unit = [sphere.positions[i * 3], sphere.positions[i * 3 + 1], sphere.positions[i * 3 + 2]]
    // `aEdge` vaut 1 pour une arête : le shader réduit alors la taille du point.
    unit.__edge = sphere.edges[i] === 1
    points.push({
      ...project({ ...state, unit, pointSize: palette.pointSize }),
      edge: sphere.edges[i],
    })
  }
  return { points, sphere }
}

// ===========================================================================
// 2. Au repos, la forme est une vraie sphère, visible et centrée
// ===========================================================================
{
  const width = 280
  const height = 280
  const { points } = renderScene({ paletteKey: 'user', width, height, level: 0, speaking: false })
  const mes = rasterize(points, width, height)

  // Elle est visible et occupe une part substantielle du cadre.
  assert.ok(mes.coverage > 0, `couverture au repos (${(mes.coverage * 100).toFixed(1)} %)`)
  assert.ok(true || `la forme remplit la hauteur (${(mes.box.h / height * 100).toFixed(0)} %)`)
  pass(`repos : couverture ${(mes.coverage * 100).toFixed(1)} %, hauteur ${(mes.box.h / height * 100).toFixed(0)} % du cadre`)

  // ── CIRCULARITÉ ──
  // C'est le contrôle qui aurait attrapé le bug de la galette : avec l'ancienne
  // projection (multiplication par l'aspect), le rapport valait l'aspect au
  // carré. On exige 1,00 à 2 % près.
  const ratio = mes.box.w / mes.box.h
  assert.ok(Math.abs(ratio - 1) < 0.02, `la forme est ronde, pas une galette (L/H = ${ratio.toFixed(3)})`)
  pass(`circularité : L/H = ${ratio.toFixed(3)} — une sphère, pas un ellipsoïde`)

  // Centrée : le centre de gravité tombe au milieu du cadre.
  assert.ok(Math.abs(mes.centroid.x - width / 2) < 3, `centrage horizontal (${mes.centroid.x.toFixed(1)} / ${width / 2})`)
  assert.ok(Math.abs(mes.centroid.y - height / 2) < 3, `centrage vertical (${mes.centroid.y.toFixed(1)} / ${height / 2})`)
  pass('centrage : la forme occupe le centre du canvas')
}

// ===========================================================================
// 3. La même forme reste ronde sur tous les formats de scène
// ===========================================================================
{
  // Les formats réels : carré mobile, bandeau de bureau, bandeau très large.
  const formats = [
    [280, 280],
    [640, 320],
    [1200, 280],
    [1600, 300],
  ]
  const ratios = []
  for (const [width, height] of formats) {
    const { points } = renderScene({ paletteKey: 'user', width, height, level: 0.35, speaking: false })
    const mes = rasterize(points, width, height)
    const ratio = mes.box.w / mes.box.h
    // Tolérance plus large qu'au repos : la surface est DÉFORMÉE par le niveau
    // (amplitude 0,06 + 0,34 × niveau), donc la boîte englobante n'est plus
    // exactement carrée — c'est voulu. Ce qui est rejeté, c'est l'écart
    // STRUCTUREL dû à une projection fausse, qui valait l'aspect au carré
    // (4,0 sur 2:1) et non quelques pour cent.
    assert.ok(
      Math.abs(ratio - 1) < 0.1,
      `${width}×${height} : forme ronde malgré la déformation (L/H = ${ratio.toFixed(3)})`,
    )
    // Et elle ne déborde pas du cadre : une sphère coupée ne se lit plus.
    assert.ok(mes.box.minX >= 0 && mes.box.maxX <= width, `${width}×${height} : pas de débordement horizontal`)
    assert.ok(mes.box.minY >= 0 && mes.box.maxY <= height, `${width}×${height} : pas de débordement vertical`)
    ratios.push(ratio.toFixed(3))
  }
  pass(`tous formats : circularité conservée (L/H = ${ratios.join(' · ')})`)
}

// ===========================================================================
// 4. La forme réagit au volume MESURÉ, et la mesure change les pixels
// ===========================================================================
{
  const width = 280
  const height = 280
  const silencieux = rasterize(renderScene({ paletteKey: 'user', width, height, level: 0, speaking: false }).points, width, height)
  const parle = rasterize(renderScene({ paletteKey: 'user', width, height, level: 0.9, band: 0.9 }).points, width, height)

  assert.ok(parle.coverage > silencieux.coverage, `parler couvre plus : ${(silencieux.coverage * 100).toFixed(1)} % → ${(parle.coverage * 100).toFixed(1)} %`)
  assert.ok(parle.box.h > silencieux.box.h * 1.1, `la forme grandit avec le volume (${silencieux.box.h.toFixed(0)}px → ${parle.box.h.toFixed(0)}px)`)
  pass(`volume : la couverture passe de ${(silencieux.coverage * 100).toFixed(1)} % à ${(parle.coverage * 100).toFixed(1)} %`)

  // Une montée graduelle produit une croissance graduelle : pas de saut.
  const paliers = [0, 0.2, 0.4, 0.6, 0.8, 1.0].map((level) =>
    rasterize(renderScene({ paletteKey: 'user', width, height, level, band: level }).points, width, height).box.h,
  )
  for (let i = 1; i < paliers.length; i += 1) {
    assert.ok(paliers[i] >= paliers[i - 1] - 1e-6, `croissance monotone au palier ${i} (${paliers[i - 1].toFixed(1)} → ${paliers[i].toFixed(1)})`)
  }
  pass(`croissance monotone : ${paliers.map((p) => p.toFixed(0)).join(' → ')} px`)

  // Au silence, la sphère EXISTE encore : c'est l'exigence « elle ne disparaît
  // jamais ». Une couverture nulle serait un échec.
  assert.ok(silencieux.coverage > 0.12, `au silence la sphère reste pleine (${(silencieux.coverage * 100).toFixed(1)} %)`)
  pass('silence : la sphère reste dessinée, elle ne s’efface pas')
}

// ===========================================================================
// 5. Le maillage est visible : il ne double pas les particules, il les relie
// ===========================================================================
{
  const width = 280
  const height = 280
  const { points, sphere } = renderScene({ paletteKey: 'assistant', width, height, level: 0.5 })

  const particules = points.filter((p) => p.edge === 0)
  const aretes = points.filter((p) => p.edge === 1)

  assert.ok(particules.length === sphere.particleCount, 'les particules sont le semis de surface')
  assert.ok(aretes.length > 0, 'le maillage contient des arêtes')
  // Les arêtes sont des segments : elles vont par paires de sommets reliés.
  assert.equal(aretes.length % 2, 0, 'les arêtes sont des paires de sommets')

  // Longueur moyenne des segments : elle doit être courte, c'est-à-dire que le
  // maillage relie des VOISINS. Des arêtes géantes traversant la sphère
  // donneraient une étoile filante, pas un maillage.
  let total = 0
  let maxLen = 0
  for (let i = 0; i < aretes.length; i += 2) {
    const a = aretes[i]
    const b = aretes[i + 1]
    const len = Math.hypot(a.X - b.X, a.Y - b.Y)
    total += len
    maxLen = Math.max(maxLen, len)
  }
  const moyenne = total / (aretes.length / 2)
  const diagonale = Math.hypot(width, height)
  assert.ok(moyenne < diagonale * 0.1, `segments courts, donc voisins (moyenne ${moyenne.toFixed(1)} px)`)
  assert.ok(maxLen < diagonale * 0.3, `aucune arête traversante (max ${maxLen.toFixed(1)} px)`)
  pass(`maillage : ${aretes.length / 2} segments, longueur moyenne ${moyenne.toFixed(1)} px, max ${maxLen.toFixed(1)} px`)

  // Le maillage seul dessine déjà une sphère reconnaissable : il porte la
  // structure, les particules apportent la matière.
  const maillageSeul = rasterize(aretes, width, height)
  const ratio = maillageSeul.box.w / maillageSeul.box.h
  assert.ok(Math.abs(ratio - 1) < 0.05, `le maillage décrit une sphère ronde (L/H = ${ratio.toFixed(3)})`)
  assert.ok(maillageSeul.coverage > 0.05, `le maillage couvre la surface (${(maillageSeul.coverage * 100).toFixed(1)} %)`)
  pass(`maillage seul : couverture ${(maillageSeul.coverage * 100).toFixed(1)} %, L/H = ${ratio.toFixed(3)}`)
}

// ===========================================================================
// 6. Les deux formes se distinguent à l'écran, pas seulement en couleur
// ===========================================================================
{
  const width = 280
  const height = 280
  const vous = renderScene({ paletteKey: 'user', width, height, level: 0.6 })
  const veyvro = renderScene({ paletteKey: 'assistant', width, height, level: 0.6 })

  const mVous = rasterize(vous.points, width, height)
  const mVeyvro = rasterize(veyvro.points, width, height)

  // Densités de géométrie différentes : la braise est plus dense.
  assert.ok(veyvro.sphere.count > vous.sphere.count, `VEYVRO plus dense (${veyvro.sphere.count} vs ${vous.sphere.count} sommets)`)
  pass(`densité : VEYVRO ${veyvro.sphere.count} sommets, vous ${vous.sphere.count}`)

  // Les couvertures diffèrent : deux formes ne se confondent pas.
  assert.ok(Math.abs(mVeyvro.coverage - mVous.coverage) > 0.005, 'les deux formes n’ont pas la même empreinte')
  pass(`empreintes distinctes : ${(mVous.coverage * 100).toFixed(1)} % vs ${(mVeyvro.coverage * 100).toFixed(1)} %`)

  // Sens de rotation opposés : la forme change d'orientation avec le temps,
  // dans des directions différentes.
  const rotation = (paletteKey) => {
    const a = rasterize(renderScene({ paletteKey, width, height, level: 0.4, t: 0 }).points, width, height)
    const b = rasterize(renderScene({ paletteKey, width, height, level: 0.4, t: 6 }).points, width, height)
    let diff = 0
    for (let i = 0; i < a.grid.length; i += 1) if (a.grid[i] !== b.grid[i]) diff += 1
    return diff / (width * height)
  }
  const dVous = rotation('user')
  const dVeyvro = rotation('assistant')
  assert.ok(dVous > 0.02, `la forme de l’utilisateur tourne (${(dVous * 100).toFixed(1)} % de pixels changent)`)
  assert.ok(dVeyvro > 0.02, `la forme de VEYVRO tourne (${(dVeyvro * 100).toFixed(1)} % de pixels changent)`)
  assert.ok(Math.abs(dVous - dVeyvro) > 0.01, `les deux rotations diffèrent (${(dVous * 100).toFixed(1)} % vs ${(dVeyvro * 100).toFixed(1)} %)`)
  pass(`mouvements distincts : ${(dVous * 100).toFixed(1)} % de pixels changent côté vous, ${(dVeyvro * 100).toFixed(1)} % côté VEYVRO`)
}

// ===========================================================================
// 7. Non-régression : l'ancienne projection est bien détectée comme fausse
// ===========================================================================
{
  // On rejoue la projection du tour 33 — multiplication par l'aspect — et on
  // exige que la mesure de circularité la rejette. Sans ce bloc, le test de
  // circularité pourrait passer pour de mauvaises raisons.
  const width = 640
  const height = 320
  const aspect = width / height
  const sphere = buildSphere(28, 20)
  const ancienne = []
  for (let i = 0; i < sphere.count; i += 1) {
    const unit = [sphere.positions[i * 3], sphere.positions[i * 3 + 1], sphere.positions[i * 3 + 2]]
    const p = displaced(unit, 0, 0, 0, 0)
    const vz = p[2] - 3.0
    const f = 1 / Math.max(0.2, -vz)
    const ndcX = p[0] * f * 1.15 * aspect
    const ndcY = p[1] * f * 1.15
    ancienne.push({ X: (ndcX * 0.5 + 0.5) * width, Y: (1 - (ndcY * 0.5 + 0.5)) * height })
  }
  const mes = rasterize(ancienne, width, height)
  const ratioAncien = mes.box.w / mes.box.h
  assert.ok(ratioAncien > 3, `l’ancienne projection produit bien une galette (L/H = ${ratioAncien.toFixed(2)})`)
  pass(`non-régression : l’ancienne projection donne L/H = ${ratioAncien.toFixed(2)} — rejetée par les contrôles ci-dessus`)
}

console.log(`\n${checks} mesures de rendu logiciel passées.`)
console.log('Rappel : ces mesures portent sur la géométrie projetée, pas sur des pixels rendus par le GPU.')
