import { useEffect, useRef, useState } from 'react'
import { createLevelMeter } from '../lib/audioLevel'

// Visualisation 3D du mode vocal — version 3.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI CETTE RÉÉCRITURE (et ce qui n'allait vraiment pas)
//
// Les deux versions précédentes ne s'affichaient PAS DU TOUT dans l'application,
// alors que les tests passaient au vert. La cause racine, prouvée en compilant
// réellement les shaders :
//
//   `aNormal` était DÉCLARÉ mais JAMAIS UTILISÉ dans le vertex shader. Le
//   compilateur le supprime donc, `getAttribLocation` renvoie -1, et le garde-fou
//   « attribut introuvable » basculait le composant en repli — à chaque montage.
//   Le canvas restait vide, et l'on ne voyait que le dégradé vert/rouge du
//   panneau `.vl-stage`. C'est exactement ce que l'utilisateur décrivait comme
//   « des halos verts et rouges flous, aucune sphère ».
//
// Leçon retenue pour cette version : RIEN ne doit pouvoir échouer en silence, et
// aucun attribut ne doit être déclaré s'il n'est pas indispensable. La normale
// est désormais CALCULÉE dans le shader (normalize(aPos)) au lieu d'être un
// attribut : il n'y a plus d'attribut supprimable.
//
// ─────────────────────────────────────────────────────────────────────────────
// CE QUI EST DESSINÉ, ET DANS QUEL ORDRE
//
//   1. une SPHÈRE PLEINE et OPAQUE (triangles, éclairage par sommet) — c'est
//      elle qui garantit qu'on voit une forme, pas un nuage ;
//   2. un MAILLAGE filaire lumineux par-dessus (lignes) ;
//   3. des PARTICULES en orbite autour de la surface (points).
//
// La sphère pleine est dessinée EN PREMIER et sans transparence : même si le
// maillage ou les particules étaient fins, une forme reste visible. On ne peut
// plus obtenir « des halos seuls ».
//
// ─────────────────────────────────────────────────────────────────────────────
// DIAGNOSTIC À L'ÉCRAN
//
// Si WebGL échoue, la raison technique exacte est affichée (pas seulement en
// console) : « WebGL indisponible », « shader refusé : <journal> », etc. Et un
// compteur de diagnostic expose en continu l'état réel : contexte créé, nombre
// d'appels de dessin, images par seconde, niveaux mesurés. C'est ce qui permet
// de savoir, depuis un simple aperçu, si le GPU dessine ou non.

const VERTEX_SHADER = `
precision highp float;

attribute vec3 aPos;
attribute float aMode;   // 0 = surface, 1 = maillage, 2 = particule

uniform float uTime;
uniform float uLevel;
uniform float uBand;
uniform float uSpin;
uniform float uSeed;
uniform float uPointSize;
uniform float uAspect;
uniform float uScale;

varying float vShade;
varying float vDepth;
varying float vMode;
varying float vEdgeGlow;

// Pseudo-bruit déterministe : trois sinus de fréquences non harmoniques.
// Suffisant pour une déformation organique, bien moins coûteux qu'un simplex.
float wave(vec3 p) {
  return sin(p.x * 3.1 + uTime * 1.7 + uSeed)
       * cos(p.y * 2.7 - uTime * 1.3 + uSeed)
       * sin(p.z * 3.4 + uTime * 1.1 + uSeed * 0.5);
}

void main() {
  // ── La normale est CALCULÉE, jamais fournie ──
  //
  // Une sphère est définie par sa direction : la normale vaut normalize(aPos).
  // Aucun attribut aNormal n'existe donc, et il n'y a plus rien que le
  // compilateur puisse supprimer.
  vec3 n = normalize(aPos);

  float w = wave(aPos);
  // Déformation RADIALE : chaque sommet est poussé le long de sa normale, donc
  // la surface reste une étoile autour de l'origine et la normale reste juste.
  float amp = (0.05 + uLevel * 0.30) * (0.65 + uBand * 0.7);
  float breathe = sin(uTime * 0.9 + uSeed) * 0.022;
  vec3 p = aPos * uScale * (1.0 + w * amp + breathe);

  // Rotation lente autour de l'axe vertical.
  float c = cos(uSpin);
  float s = sin(uSpin);
  p = vec3(p.x * c - p.z * s, p.y, p.x * s + p.z * c);

  // ── Projection ──
  //
  // uAspect DIVISE l'axe horizontal. Le multiplier (l'ancienne version) donnait
  // une forme W/H fois trop large : une galette, jamais une sphère.
  vec3 view = vec3(p.x, p.y, p.z - 3.0);
  float f = 1.0 / max(0.2, -view.z);
  gl_Position = vec4(view.x * f * 1.85 / max(0.2, uAspect), view.y * f * 1.85, view.z * 0.1, 1.0);

  // Les particules sont plus grosses que les arêtes. La taille est exprimée en
  // PIXELS PHYSIQUES (uPointSize inclut déjà le rapport de pixels).
  gl_PointSize = uPointSize * (0.75 + uLevel * 0.6) * (0.85 + w * 0.15);

  // Éclairage : une lampe en haut à gauche, plus un liseré de bord qui détache
  // la silhouette du fond sombre.
  vec3 lightDir = normalize(vec3(-0.45, 0.72, 0.52));
  vShade = clamp(dot(normalize(n), lightDir) * 0.5 + 0.5, 0.0, 1.0);
  vEdgeGlow = pow(1.0 - clamp(abs(n.z), 0.0, 1.0), 2.2);
  vDepth = clamp((1.5 + p.z) / 1.5, 0.0, 1.0);
  vMode = aMode;
}
`

const FRAGMENT_SHADER = `
precision highp float;

varying float vShade;
varying float vDepth;
varying float vMode;
varying float vEdgeGlow;

uniform vec3  uColorCore;
uniform vec3  uColorEdge;
uniform vec3  uColorGlow;
uniform float uLevel;
uniform float uOpacity;

void main() {
  // ── PARTICULES : disque arrondi ──
  // gl_PointCoord n'a de sens que pour un point ; on ne l'utilise donc que là.
  float particleAlpha = 1.0;
  if (vMode > 1.5) {
    vec2 d = gl_PointCoord - vec2(0.5);
    float r = length(d);
    if (r > 0.5) discard;
    particleAlpha = smoothstep(0.5, 0.05, r);
  }

  // Dégradé du cœur lumineux vers la périphérie sombre.
  vec3 color = mix(uColorEdge, uColorCore, pow(vShade, 1.15));
  // La profondeur atténue l'arrière : sans cela la sphère paraît plate.
  color *= 0.42 + vDepth * 0.75;
  // Le volume allume la forme.
  color += uColorCore * uLevel * 0.45;
  // Liseré de bord : détache la silhouette du fond.
  color += uColorGlow * vEdgeGlow * (0.30 + uLevel * 0.55);

  float alpha = uOpacity;

  if (vMode > 0.5 && vMode < 1.5) {
    // Maillage : franchement plus clair que la surface, et toujours visible.
    color = mix(color, uColorGlow, 0.62);
    color += uColorCore * 0.35;
    alpha = 0.95;
  } else if (vMode > 1.5) {
    // Particules : des étincelles de la couleur du cœur.
    color = mix(uColorCore, uColorGlow, 0.45) * (1.0 + uLevel * 0.7);
    alpha = uOpacity * particleAlpha * 0.95;
  }

  gl_FragColor = vec4(color, alpha);
}
`

// ── Palettes ───────────────────────────────────────────────────────────────
// Or pour l'utilisateur, braise rouge pour VEYVRO. Les deux diffèrent aussi par
// la densité, la vitesse de rotation et le nombre de particules : on les
// distingue même en noir et blanc.
const PALETTES = {
  user: {
    core: [1.0, 0.94, 0.70],
    edge: [0.46, 0.30, 0.05],
    glow: [1.0, 0.84, 0.38],
    opacity: 1.0,
    pointSize: 3.4,
    spin: 0.26,
    segments: 72,
    rings: 48,
    particleRatio: 0.16,
    spinWave: 1.0,
  },
  assistant: {
    core: [1.0, 0.50, 0.36],
    edge: [0.40, 0.03, 0.07],
    glow: [1.0, 0.30, 0.16],
    opacity: 1.0,
    pointSize: 4.0,
    spin: -0.15,
    segments: 84,
    rings: 56,
    particleRatio: 0.30,
    spinWave: 1.6,
  },
}

/**
 * Construit la géométrie complète d'une forme, en coordonnées unitaires.
 *
 * La normale n'est PAS renvoyée : le shader la calcule. C'est volontaire — c'est
 * précisément l'attribut `aNormal` inutilisé qui faisait échouer le montage.
 */
export function buildGeometry(segments = 72, rings = 48, particleRatio = 0.2) {
  const positions = []
  const indices = []

  for (let i = 0; i < rings; i += 1) {
    const phi = (i / (rings - 1)) * Math.PI
    const sinPhi = Math.sin(phi)
    const y = Math.cos(phi)
    for (let j = 0; j < segments; j += 1) {
      const theta = (j / segments) * Math.PI * 2
      positions.push(sinPhi * Math.cos(theta), y, sinPhi * Math.sin(theta))
    }
  }

  const at = (i, j) => i * segments + j
  for (let i = 0; i < rings - 1; i += 1) {
    for (let j = 0; j < segments; j += 1) {
      const next = (j + 1) % segments
      const a = at(i, j)
      const b = at(i, next)
      const c = at(i + 1, j)
      const d = at(i + 1, next)
      indices.push(a, c, b, b, c, d)
    }
  }

  // ── Maillage filaire ──
  const wire = []
  const pushVertex = (index) => {
    wire.push(positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2])
  }
  for (let i = 0; i < rings; i += 1) {
    for (let j = 0; j < segments; j += 1) {
      if (i + 1 < rings) {
        pushVertex(at(i, j))
        pushVertex(at(i + 1, j))
      }
      pushVertex(at(i, j))
      pushVertex(at(i, (j + 1) % segments))
    }
  }

  // ── Particules en orbite ──
  // Répartition par spirale dorée (déterministe, sans hasard au chargement) et
  // rayon légèrement supérieur à la surface : elles se lisent comme une
  // atmosphère autour de la sphère, pas comme un bruit sur la surface.
  const particleCount = Math.max(48, Math.floor(segments * rings * particleRatio))
  const particles = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let k = 0; k < particleCount; k += 1) {
    const y = 1 - (k / (particleCount - 1)) * 2
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = golden * k
    const shell = 1.02 + ((k * 37) % 100) / 100 * 0.13
    particles.push(
      Math.cos(theta) * radiusAtY * shell,
      y * shell,
      Math.sin(theta) * radiusAtY * shell,
    )
  }

  return {
    positions: new Float32Array(positions),
    indices: new Uint16Array(indices),
    vertexCount: positions.length / 3,
    triangles: indices.length / 3,
    wire: new Float32Array(wire),
    wireCount: wire.length / 3,
    particles: new Float32Array(particles),
    particleCount,
  }
}

/** Compile un shader et renvoie le journal exact en cas d'échec. */
function compile(gl, type, source, label) {
  const shader = gl.createShader(type)
  if (!shader) return { shader: null, error: `createShader(${label}) a renvoyé null` }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  const ok = gl.getShaderParameter(shader, gl.COMPILE_STATUS)
  if (!ok) {
    const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : ''
    gl.deleteShader(shader)
    return { shader: null, error: `shader ${label} refusé : ${(log || 'sans journal').slice(0, 220)}` }
  }
  return { shader, error: null }
}

/** Lit la première erreur WebGL en attente, ou null. */
function readGlError(gl) {
  if (typeof gl.getError !== 'function') return null
  const code = gl.getError()
  if (!code) return null
  const names = {
    0x0500: 'INVALID_ENUM',
    0x0501: 'INVALID_VALUE',
    0x0502: 'INVALID_OPERATION',
    0x0505: 'OUT_OF_MEMORY',
    0x0506: 'INVALID_FRAMEBUFFER_OPERATION',
  }
  return names[code] || `0x${code.toString(16)}`
}

/**
 * @param {{
 *   micStream: MediaStream|null,
 *   remoteStream: MediaStream|null,
 *   userMeter: object|null,
 *   assistantMeter: object|null,
 *   micEnabled: boolean,
 *   speaking: 'user'|'assistant'|'idle',
 *   status: 'idle'|'connecting'|'live'|'error',
 * }} props
 */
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
  const [fallback, setFallback] = useState(false)
  const [failure, setFailure] = useState(null)
  const [diagnostic, setDiagnostic] = useState(null)

  const providedRef = useRef({ userMeter, assistantMeter, micEnabled })
  providedRef.current = { userMeter, assistantMeter, micEnabled }

  const streamsRef = useRef({ micStream, remoteStream, speaking })
  streamsRef.current = { micStream, remoteStream, speaking }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined

    const bail = (reason) => {
      // La raison est écrite AUSSI dans la console : sans cela, un échec sur un
      // appareil qu'on ne voit pas serait indétectable.
      if (typeof console !== 'undefined') console.error('[VoiceVisualizer] rendu 3D désactivé —', reason)
      setFailure(reason)
      setFallback(true)
      setDiagnostic({ ok: false, reason })
      return undefined
    }

    // ── Contexte OPAQUE ──
    // alpha:false : le canvas est un fond plein. Avec alpha:true et un effacement
    // transparent, le dégradé vert/rouge du panneau traversait la scène et l'on
    // ne voyait que des halos.
    let gl = null
    try {
      gl =
        canvas.getContext('webgl', { alpha: false, antialias: true, depth: true, premultipliedAlpha: false }) ||
        canvas.getContext('experimental-webgl', { alpha: false, antialias: true, depth: true })
    } catch (error) {
      gl = null
    }
    if (!gl) return bail('WebGL indisponible sur ce navigateur')

    const vertexResult = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER, 'vertex')
    const fragmentResult = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER, 'fragment')
    if (!vertexResult.shader || !fragmentResult.shader) {
      return bail(vertexResult.error || fragmentResult.error || 'shader refusé')
    }

    const program = gl.createProgram()
    if (!program) return bail('createProgram a échoué')
    gl.attachShader(program, vertexResult.shader)
    gl.attachShader(program, fragmentResult.shader)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : ''
      return bail(`liaison refusée : ${(log || 'sans détail').slice(0, 220)}`)
    }
    gl.useProgram(program)

    // ── Emplacements : lus APRÈS la liaison ──
    const posLoc = gl.getAttribLocation(program, 'aPos')
    const modeLoc = gl.getAttribLocation(program, 'aMode')
    if (posLoc < 0) return bail(`attribut aPos introuvable (${posLoc})`)

    // Un uniforme absent n'est PAS fatal : on mémorise null et on saute l'appel.
    // Faire échouer tout le rendu pour un uniforme facultatif serait exactement
    // le genre de fragilité qui a causé cette panne.
    const uniformLocations = {}
    for (const name of [
      'uTime', 'uLevel', 'uBand', 'uSpin', 'uSeed', 'uPointSize',
      'uAspect', 'uScale', 'uColorCore', 'uColorEdge', 'uColorGlow', 'uOpacity',
    ]) {
      uniformLocations[name] = gl.getUniformLocation(program, name)
    }
    const setFloat = (name, value) => {
      const loc = uniformLocations[name]
      if (loc !== null && loc !== undefined) gl.uniform1f(loc, value)
    }
    const setVec3 = (name, value) => {
      const loc = uniformLocations[name]
      if (loc !== null && loc !== undefined) gl.uniform3fv(loc, value)
    }

    const initError = readGlError(gl)
    if (initError) return bail(`erreur WebGL à l'initialisation : ${initError}`)

    // ── Géométrie et tampons ──
    const shapes = {}
    for (const key of ['user', 'assistant']) {
      const palette = PALETTES[key]
      const geometry = buildGeometry(palette.segments, palette.rings, palette.particleRatio)

      const makeBuffer = (data) => {
        const buffer = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        return buffer
      }

      const posBuf = makeBuffer(geometry.positions)
      const wireBuf = makeBuffer(geometry.wire)
      const particleBuf = makeBuffer(geometry.particles)
      const indexBuf = gl.createBuffer()
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuf)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geometry.indices, gl.STATIC_DRAW)

      shapes[key] = {
        posBuf,
        wireBuf,
        particleBuf,
        indexBuf,
        vertexCount: geometry.vertexCount,
        indexCount: geometry.indices.length,
        wireCount: geometry.wireCount,
        particleCount: geometry.particleCount,
      }
    }

    const bufferError = readGlError(gl)
    if (bufferError) return bail(`erreur WebGL à la création des tampons : ${bufferError}`)

    // ── État de rendu ──
    gl.clearColor(0.045, 0.035, 0.026, 1.0)
    gl.disable(gl.DEPTH_TEST)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const rect = canvas.getBoundingClientRect()
      const width = Math.max(1, Math.round((rect.width || canvas.clientWidth || 300) * dpr))
      const height = Math.max(1, Math.round((rect.height || canvas.clientHeight || 200) * dpr))
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }
      gl.viewport(0, 0, canvas.width, canvas.height)
      return dpr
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
    let frameCount = 0
    let drawCalls = 0
    let fps = 0
    let fpsWindow = 0
    let framesInWindow = 0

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
      const t = (now - t0) / 1000

      const provided = providedRef.current
      const userMeterActive = provided.userMeter || userMeterLocal
      const assistantMeterActive = provided.assistantMeter || assistantMeterLocal
      const micLive = provided.micEnabled !== false

      const targetUser = micLive && userMeterActive ? userMeterActive.level() : 0
      const targetAssistant = assistantMeterActive ? assistantMeterActive.level() : 0
      // Lissage court : la mesure réelle pilote la forme, jamais une sinusoïde.
      // Sans signal, cela tend vers zéro et seule la respiration subsiste.
      drawnUser += (targetUser - drawnUser) * 0.35
      drawnAssistant += (targetAssistant - drawnAssistant) * 0.35

      const state = streamsRef.current.speaking
      const userWeight = state === 'user' ? 1 : state === 'assistant' ? 0.3 : 0.55
      const assistantWeight = state === 'assistant' ? 1 : state === 'user' ? 0.3 : 0.55

      const dpr = resize()
      gl.clear(gl.COLOR_BUFFER_BIT)
      const aspect = canvas.height > 0 ? canvas.width / canvas.height : 1
      setFloat('uAspect', Math.max(0.2, Math.min(12, aspect)))

      const renderShape = (key, level, weight, seed) => {
        const shape = shapes[key]
        const palette = PALETTES[key]
        const time = reduced ? 0 : t
        // La respiration existe même à niveau nul : la sphère ne disparaît
        // jamais, elle respire.
        const breathe = reduced ? 0 : Math.sin(time * 0.9 + seed) * 0.018
        const scale = 1 + level * weight * 0.16 + breathe + (state === key ? 0.05 : 0)

        setFloat('uTime', time)
        setFloat('uLevel', level * weight)
        setFloat('uBand', level)
        setFloat('uSpin', reduced ? 0 : time * palette.spin * palette.spinWave + seed)
        setFloat('uSeed', seed)
        setFloat('uScale', scale)
        // Taille en pixels PHYSIQUES : sans le facteur dpr, les points seraient
        // deux fois trop fins sur un écran Retina.
        setFloat('uPointSize', palette.pointSize * dpr)
        setVec3('uColorCore', palette.core)
        setVec3('uColorEdge', palette.edge)
        setVec3('uColorGlow', palette.glow)
        setFloat('uOpacity', palette.opacity)

        const bindAttribute = (buffer, location, size) => {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
          gl.enableVertexAttribArray(location)
          gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0)
        }

        // ── 1. Sphère PLEINE ──
        bindAttribute(shape.posBuf, posLoc, 3)
        if (modeLoc >= 0) {
          const zero = new Float32Array(shape.vertexCount) // aMode = 0
          gl.bindBuffer(gl.ARRAY_BUFFER, shape.modeBufSurface || (shape.modeBufSurface = createConstBuffer(gl, zero)))
          gl.enableVertexAttribArray(modeLoc)
          gl.vertexAttribPointer(modeLoc, 1, gl.FLOAT, false, 0, 0)
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.indexBuf)
        gl.drawElements(gl.TRIANGLES, shape.indexCount, gl.UNSIGNED_SHORT, 0)
        drawCalls += 1

        // ── 2. Maillage filaire ──
        bindAttribute(shape.wireBuf, posLoc, 3)
        if (modeLoc >= 0) {
          const ones = shape.modeBufWire || (shape.modeBufWire = createConstBuffer(gl, new Float32Array(shape.wireCount).fill(1)))
          gl.bindBuffer(gl.ARRAY_BUFFER, ones)
          gl.enableVertexAttribArray(modeLoc)
          gl.vertexAttribPointer(modeLoc, 1, gl.FLOAT, false, 0, 0)
        }
        gl.drawArrays(gl.LINES, 0, shape.wireCount)
        drawCalls += 1

        // ── 3. Particules en orbite ──
        bindAttribute(shape.particleBuf, posLoc, 3)
        if (modeLoc >= 0) {
          const twos = shape.modeBufParticle || (shape.modeBufParticle = createConstBuffer(gl, new Float32Array(shape.particleCount).fill(2)))
          gl.bindBuffer(gl.ARRAY_BUFFER, twos)
          gl.enableVertexAttribArray(modeLoc)
          gl.vertexAttribPointer(modeLoc, 1, gl.FLOAT, false, 0, 0)
        }
        gl.drawArrays(gl.POINTS, 0, shape.particleCount)
        drawCalls += 1
      }

      // La forme secondaire d'abord, celle qui parle par-dessus.
      const order = state === 'assistant' ? ['user', 'assistant'] : ['assistant', 'user']
      for (const key of order) {
        if (key === 'user') renderShape('user', drawnUser, userWeight, 0)
        else renderShape('assistant', drawnAssistant, assistantWeight, 12.9)
      }

      const drawError = readGlError(gl)
      if (drawError) {
        running = false
        setFailure(`erreur WebGL au dessin : ${drawError}`)
        setFallback(true)
        if (typeof console !== 'undefined') console.error('[VoiceVisualizer] erreur au dessin —', drawError)
        return
      }

      // ── Diagnostic vivant ──
      frameCount += 1
      framesInWindow += 1
      if (now - fpsWindow > 500) {
        fps = Math.round((framesInWindow * 1000) / (now - fpsWindow))
        fpsWindow = now
        framesInWindow = 0
        // Exposé toutes les demi-secondes : c'est lisible depuis un aperçu, sans
        // console, et cela prouve que la boucle tourne vraiment.
        const snapshot = {
          ok: true,
          frames: frameCount,
          drawCalls,
          fps,
          width: canvas.width,
          height: canvas.height,
          levelUser: Number(drawnUser.toFixed(3)),
          levelAssistant: Number(drawnAssistant.toFixed(3)),
          speaking: state,
        }
        setDiagnostic(snapshot)
        // Exposé aussi sur `window` : depuis la console de n'importe quel
        // appareil, `__driviaViz` dit si le GPU dessine vraiment. C'est ce qui
        // permet de diagnostiquer la vraie Preview, pas seulement un test.
        if (typeof window !== 'undefined') window.__driviaViz = snapshot
      }

      raf = requestAnimationFrame(draw)
    }

    // Tampons constants pour aMode : évite un tableau par image.
    const createConstBuffer = (glContext, data) => {
      const buffer = glContext.createBuffer()
      glContext.bindBuffer(glContext.ARRAY_BUFFER, buffer)
      glContext.bufferData(glContext.ARRAY_BUFFER, data, glContext.STATIC_DRAW)
      return buffer
    }

    const onVisibility = () => {
      visible = !document.hidden
      if (visible) {
        lastFrame = 0
        raf = requestAnimationFrame(draw)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    syncMeters()
    const meterTimer = setInterval(syncMeters, 800)

    raf = requestAnimationFrame(draw)

    return () => {
      running = false
      cancelAnimationFrame(raf)
      clearInterval(meterTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      userMeterLocal?.dispose?.()
      assistantMeterLocal?.dispose?.()
      gl.deleteProgram(program)
      gl.deleteShader(vertexResult.shader)
      gl.deleteShader(fragmentResult.shader)
      for (const shape of Object.values(shapes)) {
        gl.deleteBuffer(shape.posBuf)
        gl.deleteBuffer(shape.wireBuf)
        gl.deleteBuffer(shape.particleBuf)
        gl.deleteBuffer(shape.indexBuf)
        if (shape.modeBufSurface) gl.deleteBuffer(shape.modeBufSurface)
        if (shape.modeBufWire) gl.deleteBuffer(shape.modeBufWire)
        if (shape.modeBufParticle) gl.deleteBuffer(shape.modeBufParticle)
      }
      gl.getExtension('WEBGL_lose_context')?.loseContext()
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
        data-fallback={fallback ? 'true' : 'false'}
        data-viz-ok={diagnostic?.ok ? 'true' : 'false'}
        data-viz-frames={diagnostic?.frames ?? 0}
        data-viz-fps={diagnostic?.fps ?? 0}
        data-viz-size={`${diagnostic?.width ?? 0}x${diagnostic?.height ?? 0}`}
        data-viz-levels={`${diagnostic?.levelUser ?? 0}/${diagnostic?.levelAssistant ?? 0}`}
      />
      {fallback && (
        <div className="vl-viz-fallback" aria-hidden="true">
          <span className="vl-viz-orb" />
        </div>
      )}
      <p className="vl-viz-label" aria-live="polite">
        {label}
      </p>
      {fallback && failure ? (
        <p className="vl-viz-fallback-reason" role="status">
          Rendu 3D indisponible — {failure}
        </p>
      ) : null}
      {!fallback && diagnostic?.fps ? (
        <p className="vl-viz-diagnostic" aria-hidden="true">
          {diagnostic.fps} img/s · {diagnostic.drawCalls} dessins · {diagnostic.width}×{diagnostic.height}
        </p>
      ) : null}
    </div>
  )
}

// Métadonnées exposées aux tests : la palette, la géométrie et les sources des
// shaders, pour vérifier qu'ils restent cohérents (aucun attribut inutilisé).
export const __visualizerMeta = { PALETTES, buildGeometry, VERTEX_SHADER, FRAGMENT_SHADER }
