import { useEffect, useRef, useState } from 'react'
import { createLevelMeter } from '../lib/audioLevel'

// Visualisation du mode vocal — Canvas 2D, sans WebGL.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI CANVAS 2D ET PLUS WEBGL
//
// Trois tentatives WebGL n'ont rien affiché dans l'application, malgré des
// tests au vert. La leçon est simple : une chaîne graphique qui dépend d'un
// pilote, d'un compilateur de shaders et d'emplacements d'attributs peut échouer
// sur un appareil qu'on ne voit pas, et échouer SILENCIEUSEMENT.
//
// `CanvasRenderingContext2D` n'a aucune de ces fragilités :
//
//   • aucun shader à compiler — donc aucun attribut que le compilateur puisse
//     supprimer, et aucune `getAttribLocation` qui renvoie -1 ;
//   • aucune allocation de tampon GPU à échouer ;
//   • aucune limite de contextes WebGL par onglet (les navigateurs n'en
//     autorisent qu'une poignée ; au-delà, tous les canvases cessent de rendre —
//     un piège redoutable après plusieurs ouvertures du panneau) ;
//   • `fillRect` et `arc` ne peuvent pas échouer en silence : si le contexte
//     existe, les pixels sont écrits.
//
// Le rendu est plus qu'acceptable : on projette une vraie sphère 3D par
// perspective, on trie les sommets par profondeur, on module leur taille et leur
// luminosité. Il ne s'agit pas d'un halo flou — c'est une grappe de points
// lumineux qui décrit une surface.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUI EST DESSINÉ
//
//   1. un halo de profondeur derrière la sphère (disque radial) ;
//   2. la SILHOUETTE de la sphère, remplie d'un dégradé radial — c'est ce qui
//      garantit qu'on voit une forme pleine même si les points étaient fins ;
//   3. le MAILLAGE : parallèles et méridiens tracés en lignes fines, projetés ;
//   4. les PARTICULES : les sommets de la sphère, triés de l'arrière vers
//      l'avant, dont la taille et l'éclat dépendent de la profondeur ;
//   5. les particules en orbite, à l'extérieur de la surface.
//
// Tout est modulé par les niveaux audio MESURÉS. Aucune oscillation inventée :
// sans signal, seule la respiration — une sinusoïde lente d'amplitude 2 % —
// subsiste, ce qui distingue « en attente » de « figé ».
//
// ─────────────────────────────────────────────────────────────────────────────
// DIAGNOSTIC
//
// Le rendu est vérifiable sans console : un compteur discret affiche les images
// par seconde, les dessins effectués et les niveaux mesurés, et le même objet
// est publié sur `window.__driviaViz`. Si un jour rien ne s'affiche, il suffit
// de lire cette valeur pour savoir si la boucle tourne.

const PALETTES = {
  user: {
    // Or chaud.
    core: [255, 240, 178],
    mid: [226, 176, 62],
    rim: [138, 92, 12],
    glow: [255, 214, 110],
    spin: 0.24,
    points: 900,
    orbit: 130,
    wire: 14,
  },
  assistant: {
    // Braise rouge.
    core: [255, 198, 172],
    mid: [214, 46, 48],
    rim: [104, 10, 20],
    glow: [255, 92, 74],
    spin: -0.17,
    points: 1100,
    orbit: 210,
    wire: 18,
  },
}

const rgba = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`

const mixColor = (a, b, k) => [
  Math.round(a[0] + (b[0] - a[0]) * k),
  Math.round(a[1] + (b[1] - a[1]) * k),
  Math.round(a[2] + (b[2] - a[2]) * k),
]

/** Répartition des points sur la sphère, par spirale dorée. Déterministe. */
export function buildSpherePoints(count) {
  const points = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i += 1) {
    const y = 1 - (i / Math.max(1, count - 1)) * 2
    const radius = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = golden * i
    points.push({
      x: Math.cos(theta) * radius,
      y,
      z: Math.sin(theta) * radius,
    })
  }
  return points
}

/** Particules en orbite, à l'extérieur de la surface. */
export function buildOrbit(count) {
  const points = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i += 1) {
    const y = 1 - (i / Math.max(1, count - 1)) * 2
    const radius = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = golden * i * 1.7
    const shell = 1.06 + ((i * 37) % 100) / 100 * 0.22
    points.push({
      x: Math.cos(theta) * radius * shell,
      y: y * shell,
      z: Math.sin(theta) * radius * shell,
    })
  }
  return points
}

/**
 * Projette un point de la sphère unitaire vers l'écran.
 *
 * Perspective simple, identique à ce que ferait un shader : recul de 3 unités,
 * division par la profondeur. `aspect` DIVISE l'axe horizontal — le multiplier
 * étirerait la sphère en galette sur une scène large.
 */
export function project(point, { spin, scale, width, height, dist = 3 }) {
  const cos = Math.cos(spin)
  const sin = Math.sin(spin)
  // Rotation autour de l'axe vertical.
  const x = point.x * cos - point.z * sin
  const z = point.x * sin + point.z * cos
  const y = point.y

  const px = x * scale
  const py = y * scale
  const pz = z * scale

  const depth = dist - pz // > 0 devant la caméra
  const f = 1 / Math.max(0.35, depth)
  const aspect = width / Math.max(1, height)
  const ndcX = (px * f * 1.95) / Math.max(0.2, aspect)
  const ndcY = py * f * 1.95

  return {
    sx: (ndcX * 0.5 + 0.5) * width,
    sy: (1 - (ndcY * 0.5 + 0.5)) * height,
    depth,
    // -1 (arrière) … +1 (avant)
    front: (depth - dist) / Math.max(0.001, scale),
  }
}

/**
 * Calcule la géométrie d'une image. Fonction PURE, exportée pour être testée
 * sans navigateur : on peut vérifier la projection, le tri et la réaction au
 * volume sans dessiner un seul pixel.
 */
export function computeFrame({
  width,
  height,
  spin,
  scale,
  points,
  orbit,
  levels,
  palette,
  time,
  reduced = false,
}) {
  const surface = []
  for (const point of points) {
    surface.push(project(point, { spin, scale, width, height }))
  }
  // Tri de l'arrière (profondeur grande) vers l'avant (profondeur petite) :
  // sans cela, les points de l'arrière seraient dessinés par-dessus ceux de
  // l'avant et la sphère perdrait toute lecture du volume.
  surface.sort((a, b) => b.depth - a.depth)

  const ring = []
  for (const point of orbit) {
    const projected = project(point, { spin: spin * 1.35, scale, width, height })
    // Les particules d'orbite scintillent lentement, sans hasard: la phase est
    // fixée par l'indice.
    const twinkle = reduced ? 1 : 0.65 + 0.35 * Math.sin(time * 2.4 + point.y * 7)
    ring.push({ ...projected, twinkle })
  }

  // Le maillage : parallèles et méridiens, projetés puis triés avec la surface.
  const wire = []
  const segments = 8 // parallèles
  const meridians = 12 // méridiens
  for (let i = 1; i < segments; i += 1) {
    const phi = (i / segments) * Math.PI
    const y = Math.cos(phi)
    const radius = Math.sin(phi)
    const line = []
    for (let j = 0; j <= 64; j += 1) {
      const theta = (j / 64) * Math.PI * 2
      line.push(project(
        { x: Math.cos(theta) * radius, y, z: Math.sin(theta) * radius },
        { spin, scale, width, height },
      ))
    }
    wire.push(line)
  }
  for (let m = 0; m < meridians; m += 1) {
    const theta = (m / meridians) * Math.PI * 2
    const line = []
    for (let j = 0; j <= 48; j += 1) {
      const phi = (j / 48) * Math.PI
      const radius = Math.sin(phi)
      line.push(project(
        { x: Math.cos(theta) * radius, y: Math.cos(phi), z: Math.sin(theta) * radius },
        { spin, scale, width, height },
      ))
    }
    wire.push(line)
  }

  // Rayon apparent de la sphère, pour la silhouette et le halo.
  const edge = project({ x: 1, y: 0, z: 0 }, { spin: 0, scale, width, height })
  const centre = project({ x: 0, y: 0, z: 0 }, { spin: 0, scale, width, height })
  const radius = Math.abs(edge.sx - centre.sx)

  return {
    centre,
    radius,
    surface,
    orbit: ring,
    wire,
    glowStrength: levels,
    palette,
  }
}

export default function VoiceVisualizer({
  micStream = null,
  remoteStream = null,
  userMeter = null,
  assistantMeter = null,
  micEnabled = true,
  speaking = 'idle',
  status = 'idle',
}) {
  const canvasRef = useRef(null)
  const [failure, setFailure] = useState(null)
  const [diagnostic, setDiagnostic] = useState(null)

  const providedRef = useRef({ userMeter, assistantMeter, micEnabled })
  providedRef.current = { userMeter, assistantMeter, micEnabled }
  const streamsRef = useRef({ micStream, remoteStream, speaking })
  streamsRef.current = { micStream, remoteStream, speaking }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined

    let ctx = null
    try {
      ctx = canvas.getContext('2d')
    } catch (error) {
      ctx = null
    }
    if (!ctx) {
      const reason = 'contexte Canvas 2D indisponible sur ce navigateur'
      if (typeof console !== 'undefined') console.error('[VoiceVisualizer]', reason)
      setFailure(reason)
      return undefined
    }

    const paletteFor = (key) => PALETTES[key]
    const geometry = {
      user: {
        points: buildSpherePoints(paletteFor('user').points),
        orbit: buildOrbit(paletteFor('user').orbit),
      },
      assistant: {
        points: buildSpherePoints(paletteFor('assistant').points),
        orbit: buildOrbit(paletteFor('assistant').orbit),
      },
    }

    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    let raf = 0
    let running = true
    let visible = true
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let lastFrame = 0
    let drawnUser = 0
    let drawnAssistant = 0
    let frames = 0
    let draws = 0
    let fps = 0
    let fpsWindow = 0
    let framesInWindow = 0
    let dpr = 1

    let userMeterLocal = null
    let assistantMeterLocal = null
    let lastMic = Symbol('init')
    let lastRemote = Symbol('init')

    const syncMeters = () => {
      const provided = providedRef.current
      const { micStream: mic, remoteStream: remote } = streamsRef.current

      if (provided.userMeter !== lastMic) {
        lastMic = provided.userMeter
        if (userMeterLocal && userMeterLocal !== provided.userMeter) userMeterLocal.dispose?.()
        userMeterLocal = provided.userMeter || null
        if (!userMeterLocal && mic) userMeterLocal = createLevelMeter(mic)
      }
      if (provided.assistantMeter !== lastRemote) {
        lastRemote = provided.assistantMeter
        if (assistantMeterLocal && assistantMeterLocal !== provided.assistantMeter) assistantMeterLocal.dispose?.()
        assistantMeterLocal = provided.assistantMeter || null
        if (!assistantMeterLocal && remote) assistantMeterLocal = createLevelMeter(remote)
      }
    }
    syncMeters()

    const resize = () => {
      dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2)
      const rect = canvas.getBoundingClientRect()
      const cssWidth = Math.max(1, Math.round(rect.width || canvas.clientWidth || 320))
      const cssHeight = Math.max(1, Math.round(rect.height || canvas.clientHeight || 280))
      const width = Math.max(1, Math.round(cssWidth * dpr))
      const height = Math.max(1, Math.round(cssHeight * dpr))
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      return { width, height }
    }

    /**
     * Dessine une forme. Tout est en coordonnées de PIXELS PHYSIQUES, et l'on
     * remet le repère à l'échelle pour pouvoir raisonner en pixels CSS : sur un
     * écran Retina, un rayon de 60 « pixels » doit rester 60 pixels visuels.
     */
    const drawShape = (ctx2d, key, level, weight, width, height, time) => {
      const palette = paletteFor(key)
      const scale = 1 + level * weight * 0.17 + (reduced ? 0 : Math.sin(time * 0.85) * 0.022)
      const spin = reduced ? 0 : time * palette.spin

      ctx2d.save()
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0)
      const cssWidth = width / dpr
      const cssHeight = height / dpr

      const frame = computeFrame({
        width: cssWidth,
        height: cssHeight,
        spin,
        scale,
        points: geometry[key].points,
        orbit: geometry[key].orbit,
        levels: level,
        palette,
        time,
        reduced,
      })

      const { centre, radius } = frame
      const intensity = level * weight

      // ── 1. Halo de profondeur ──
      const halo = ctx2d.createRadialGradient(
        centre.sx, centre.sy, radius * 0.15,
        centre.sx, centre.sy, radius * 1.75,
      )
      halo.addColorStop(0, rgba(palette.glow, 0.34 + intensity * 0.42))
      halo.addColorStop(0.45, rgba(palette.mid, 0.16 + intensity * 0.22))
      halo.addColorStop(1, rgba(palette.rim, 0))
      ctx2d.fillStyle = halo
      ctx2d.beginPath()
      ctx2d.arc(centre.sx, centre.sy, radius * 1.75, 0, Math.PI * 2)
      ctx2d.fill()
      draws += 1

      // ── 2. Silhouette pleine ──
      // C'est la garantie « on voit une sphère » : même si tout le reste était
      // invisible, ce disque dégradé resterait. Jamais un simple halo.
      const body = ctx2d.createRadialGradient(
        centre.sx - radius * 0.34, centre.sy - radius * 0.38, radius * 0.08,
        centre.sx, centre.sy, radius * 1.02,
      )
      body.addColorStop(0, rgba(mixColor(palette.core, [255, 255, 255], 0.35), 0.96))
      body.addColorStop(0.34, rgba(palette.core, 0.92))
      body.addColorStop(0.66, rgba(palette.mid, 0.88))
      body.addColorStop(0.92, rgba(palette.rim, 0.9))
      body.addColorStop(1, rgba(palette.rim, 0.34))
      ctx2d.fillStyle = body
      ctx2d.beginPath()
      ctx2d.arc(centre.sx, centre.sy, radius, 0, Math.PI * 2)
      ctx2d.fill()
      draws += 1

      // ── 3. Maillage filaire ──
      // Les lignes de l'hémisphère arrière sont atténuées : c'est ce qui donne
      // la sensation de volume plutôt qu'une grille plate.
      // Deux passes : l'hémisphère arrière très atténué, l'avant franc. C'est ce
      // contraste avant/arrière qui fait lire un volume et non une grille plate.
      ctx2d.lineWidth = 1.1
      for (const back of [true, false]) {
        ctx2d.strokeStyle = back
          ? rgba(palette.rim, 0.34)
          : rgba(mixColor(palette.glow, [255, 255, 255], 0.45), 0.62 + intensity * 0.3)
        ctx2d.beginPath()
        for (const line of frame.wire) {
          for (let i = 0; i < line.length - 1; i += 1) {
            const a = line[i]
            const b = line[i + 1]
            const isBack = a.front < 0 || b.front < 0
            if (isBack !== back) continue
            ctx2d.moveTo(a.sx, a.sy)
            ctx2d.lineTo(b.sx, b.sy)
          }
        }
        // Un seul `stroke` par passe : bien moins coûteux que 1 000 appels.
        ctx2d.stroke()
      }
      draws += 2

      // ── 4. Particules de surface ──
      for (const point of frame.surface) {
        // `front` vaut -1 à l'arrière, +1 à l'avant.
        const depth01 = (point.front + 1) / 2
        const size = (0.8 + depth01 * 2.1) * (1 + intensity * 0.55)
        const alpha = 0.18 + depth01 * 0.82
        const color = mixColor(palette.rim, palette.core, depth01)
        ctx2d.fillStyle = rgba(color, alpha)
        ctx2d.beginPath()
        ctx2d.arc(point.sx, point.sy, size, 0, Math.PI * 2)
        ctx2d.fill()
      }
      draws += frame.surface.length

      // ── 5. Particules en orbite ──
      for (const point of frame.orbit) {
        const depth01 = (point.front + 1) / 2
        const size = (0.7 + depth01 * 1.7) * point.twinkle
        ctx2d.fillStyle = rgba(palette.glow, 0.2 + depth01 * 0.7)
        ctx2d.beginPath()
        ctx2d.arc(point.sx, point.sy, size, 0, Math.PI * 2)
        ctx2d.fill()
      }
      draws += frame.orbit.length

      // ── 6. Liseré : détache la silhouette du fond sombre ──
      ctx2d.strokeStyle = rgba(palette.glow, 0.28 + intensity * 0.5)
      ctx2d.lineWidth = 1.4
      ctx2d.beginPath()
      ctx2d.arc(centre.sx, centre.sy, radius, 0, Math.PI * 2)
      ctx2d.stroke()
      draws += 1

      ctx2d.restore()
    }

    const draw = (now) => {
      if (!running) return
      if (!visible) {
        raf = requestAnimationFrame(draw)
        return
      }
      if (now - lastFrame < 13) {
        raf = requestAnimationFrame(draw)
        return
      }
      lastFrame = now
      const time = (now - t0) / 1000

      const provided = providedRef.current
      const activeUser = provided.userMeter || userMeterLocal
      const activeAssistant = provided.assistantMeter || assistantMeterLocal
      const micLive = provided.micEnabled !== false

      const targetUser = micLive && activeUser ? activeUser.level() : 0
      const targetAssistant = activeAssistant ? activeAssistant.level() : 0
      // Lissage : la mesure RÉELLE pilote la forme. Sans signal, cela tend vers
      // zéro et seule la respiration subsiste.
      drawnUser += (targetUser - drawnUser) * 0.35
      drawnAssistant += (targetAssistant - drawnAssistant) * 0.35

      const state = streamsRef.current.speaking
      const userWeight = state === 'user' ? 1 : state === 'assistant' ? 0.34 : 0.6
      const assistantWeight = state === 'assistant' ? 1 : state === 'user' ? 0.34 : 0.6

      const { width, height } = resize()

      // Fond opaque : aucune transparence, donc le décor du site ne peut pas
      // traverser. C'est le défaut qui donnait « des halos verts et rouges ».
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      const backdrop = ctx.createRadialGradient(
        width / 2, height * 0.62, 0,
        width / 2, height * 0.62, Math.max(width, height) * 0.75,
      )
      backdrop.addColorStop(0, 'rgba(22, 17, 12, 1)')
      backdrop.addColorStop(1, 'rgba(8, 7, 6, 1)')
      ctx.fillStyle = backdrop
      ctx.fillRect(0, 0, width, height)

      // La forme secondaire d'abord, celle qui parle par-dessus.
      const order = state === 'assistant' ? ['user', 'assistant'] : ['assistant', 'user']
      for (const key of order) {
        if (key === 'user') drawShape(ctx, 'user', drawnUser, userWeight, width, height, time)
        else drawShape(ctx, 'assistant', drawnAssistant, assistantWeight, width, height, time)
      }

      frames += 1
      framesInWindow += 1
      if (now - fpsWindow > 500) {
        fps = Math.round((framesInWindow * 1000) / (now - fpsWindow))
        fpsWindow = now
        framesInWindow = 0
        const snapshot = {
          ok: true,
          engine: 'canvas2d',
          frames,
          draws,
          fps,
          width,
          height,
          levelUser: Number(drawnUser.toFixed(3)),
          levelAssistant: Number(drawnAssistant.toFixed(3)),
          speaking: state,
        }
        setDiagnostic(snapshot)
        // Publié aussi sur `window` : lisible depuis la console de n'importe
        // quel appareil, sans outil de développement supplémentaire.
        if (typeof window !== 'undefined') window.__driviaViz = snapshot
      }

      raf = requestAnimationFrame(draw)
    }

    const onVisibility = () => {
      visible = !document.hidden
      if (visible) {
        lastFrame = 0
        raf = requestAnimationFrame(draw)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    const meterTimer = setInterval(syncMeters, 800)
    raf = requestAnimationFrame(draw)

    return () => {
      running = false
      cancelAnimationFrame(raf)
      clearInterval(meterTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      userMeterLocal?.dispose?.()
      assistantMeterLocal?.dispose?.()
    }
  }, [])

  const label =
    status === 'connecting'
      ? 'Connexion à VEYVRO…'
      : speaking === 'user'
        ? 'Vous parlez'
        : speaking === 'assistant'
          ? 'VEYVRO parle'
          : 'En attente de parole'

  return (
    <div className={`vl-viz vl-viz--${speaking}`} data-status={status}>
      <canvas
        ref={canvasRef}
        className="vl-viz-canvas"
        aria-hidden="true"
        data-viz-ok={diagnostic?.ok ? 'true' : 'false'}
        data-viz-engine={diagnostic?.engine ?? 'pending'}
        data-viz-frames={diagnostic?.frames ?? 0}
        data-viz-fps={diagnostic?.fps ?? 0}
        data-viz-size={`${diagnostic?.width ?? 0}x${diagnostic?.height ?? 0}`}
        data-viz-levels={`${diagnostic?.levelUser ?? 0}/${diagnostic?.levelAssistant ?? 0}`}
      />
      <p className="vl-viz-label" aria-live="polite">
        {label}
      </p>
      {failure ? (
        <p className="vl-viz-fallback-reason" role="status">
          Visualisation indisponible — {failure}
        </p>
      ) : null}
      {diagnostic?.fps ? (
        <p className="vl-viz-diagnostic" aria-hidden="true">
          {diagnostic.fps} img/s · {diagnostic.draws} dessins · {diagnostic.width}×{diagnostic.height}
        </p>
      ) : null}
    </div>
  )
}

// Métadonnées exposées aux tests : palettes, géométrie et fonctions pures.
export const __visualizerMeta = { PALETTES, buildSpherePoints, buildOrbit, project, computeFrame }
