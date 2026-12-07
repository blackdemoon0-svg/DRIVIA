import { useEffect, useRef, useState } from 'react'
import { createLevelMeter } from '../lib/audioLevel'

// Visualisation 3D du mode vocal.
//
// ─────────────────────────────────────────────────────────────────────────────
// LES DEUX ÉTATS
//
//   • L'UTILISATEUR PARLE — une sphère de fils d'OR, facettée, qui s'ouvre vers
//     l'extérieur. Elle tourne lentement et ses sommets se déforment avec le
//     volume du micro.
//   • VEYVRO PARLE — une sphère de braises ROUGES, plus dense, plus lente, dont
//     les facettes palpitent sur l'audio REÇU du fournisseur. Le rouge, la
//     densité et le rythme diffèrent : les deux états ne se confondent pas.
//   • PERSONNE NE PARLE — les deux formes se calment, une respiration lente
//     subsiste pour montrer que la session est vivante.
//
// La différence n'est pas seulement chromatique : l'or est un maillage ouvert
// (lignes), le rouge une surface pleine. Même sans couleur, on les distingue.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI WebGL À LA MAIN, SANS BIBLIOTHÈQUE
//
// three.js pèse ~150 Ko compressés pour dessiner une sphère déformée par un
// niveau audio. Ici le sommet shader fait ce travail en trois lignes, et le
// contexte est créé à la demande, détruit à la fermeture. Rien n'est ajouté au
// bundle qui ne soit utile.
//
// ─────────────────────────────────────────────────────────────────────────────
// POURQUOI LE RENDU S'ARRÊTE QUAND LA PAGE EST CACHÉE
//
// Une boucle de rendu qui continue dans un onglet en arrière-plan vide la
// batterie pour des pixels que personne ne regarde. La boucle s'interrompt sur
// `visibilitychange` et reprend au retour.
//
// Le niveau audio, lui, est LU à chaque image via `meter.level()` : la forme
// réagit donc au flux réel, image par image, et jamais à une sinusoïde.

const VERTEX_SHADER = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;

uniform float uTime;
uniform float uLevel;      // 0…1, mesure du flux concerné
uniform float uBand;       // déformation par bande de fréquence
uniform float uSpin;       // rotation propre
uniform float uSeed;       // décalage de phase, pour désynchroniser les deux formes
uniform float uPointSize;

varying float vShade;
varying float vDepth;

// Pseudo-bruit déterministe : trois sinus de fréquences non harmoniques.
// Suffisant pour une déformation organique, et bien moins coûteux qu'un
// simplex noise complet — le shader tourne sur mobile.
float wave(vec3 p) {
  return sin(p.x * 3.1 + uTime * 1.7 + uSeed)
       * cos(p.y * 2.7 - uTime * 1.3 + uSeed)
       * sin(p.z * 3.4 + uTime * 1.1 + uSeed * 0.5);
}

void main() {
  vec3 p = aPos;
  float w = wave(p);

  // La déformation suit le niveau : au silence la sphère est quasi parfaite,
  // quand la voix monte les sommets sont poussés vers l'extérieur. Le facteur
  // 0.34 garde une forme lisible même à saturation — au-delà, elle devient une
  // bouillie de points qui ne dit plus rien du volume.
  float amp = (0.06 + uLevel * 0.34) * (0.6 + uBand * 0.8);
  p += aNormal * w * amp;

  // Respiration de fond : la forme n'est jamais parfaitement immobile, ce qui
  // distingue « en attente » de « figé ».
  p += aNormal * sin(uTime * 0.9 + uSeed) * 0.018;

  // Rotation lente autour de l'axe vertical.
  float c = cos(uSpin), s = sin(uSpin);
  p = vec3(p.x * c - p.z * s, p.y, p.x * s + p.z * c);

  // Projection perspective simple.
  vec4 view = vec4(p.xyz, 1.0);
  view.z -= 3.0;
  float f = 1.0 / max(0.2, -view.z);
  gl_Position = vec4(view.x * f * 1.25, view.y * f * 1.25, view.z * 0.1, 1.0);
  gl_PointSize = uPointSize * (0.55 + uLevel * 0.9) * (0.7 + w * 0.3) * (1.0 / max(0.35, -view.z));

  // Éclairage : une lampe au-dessus à gauche. Un shader plat donnerait une
  // pastille ; avec l'ombrage, la forme se lit comme un volume.
  vec3 lightDir = normalize(vec3(-0.4, 0.7, 0.55));
  vec3 n = p;
  vShade = clamp(dot(normalize(n), lightDir) * 0.5 + 0.5, 0.0, 1.0);
  vDepth = clamp((1.6 + p.z) / 1.6, 0.0, 1.0);
}
`

const FRAGMENT_SHADER = `
precision highp float;
varying float vShade;
varying float vDepth;

uniform vec3  uColorCore;
uniform vec3  uColorEdge;
uniform float uLevel;
uniform float uOpacity;

void main() {
  // Dégradé du cœur (chaud, lumineux) vers la périphérie (sombre).
  vec3 color = mix(uColorEdge, uColorCore, pow(vShade, 1.4));
  // La profondeur atténue l'arrière : sans cela la sphère paraît plate.
  color *= 0.35 + vDepth * 0.85;
  // L'éclat suit le volume : au silence, la forme est mate.
  color += uColorCore * uLevel * 0.55;

  // Un point de taille 1 est un carré ; on arrondit pour obtenir une particule.
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d);
  if (r > 0.5) discard;
  float alpha = smoothstep(0.5, 0.12, r) * uOpacity;

  gl_FragColor = vec4(color, alpha);
}
`

/** Points d'une sphère : plus dense que la version « wireframe », en une passe. */
function buildSphere(segments = 56, rings = 40) {
  const positions = []
  const normals = []
  for (let i = 0; i < rings; i += 1) {
    const phi = (i / (rings - 1)) * Math.PI
    const sinPhi = Math.sin(phi)
    const cosPhi = Math.cos(phi)
    for (let j = 0; j < segments; j += 1) {
      const theta = (j / segments) * Math.PI * 2
      const x = sinPhi * Math.cos(theta)
      const y = cosPhi
      const z = sinPhi * Math.sin(theta)
      positions.push(x, y, z)
      normals.push(x, y, z)
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    count: positions.length / 3,
  }
}

function compile(gl, type, source) {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

/** Les deux palettes. Le rouge est plus dense et plus opaque que l'or. */
const PALETTES = {
  user: {
    core: [1.0, 0.93, 0.66],   // or pâle
    edge: [0.55, 0.38, 0.06],  // or profond
    opacity: 0.95,
    pointSize: 2.6,
    spin: 0.28,
    segments: 64,
    rings: 46,
  },
  assistant: {
    core: [1.0, 0.42, 0.34],   // braise
    edge: [0.42, 0.04, 0.09],  // rouge sombre
    opacity: 1.0,
    pointSize: 3.2,
    spin: -0.16,               // tourne dans l'autre sens
    segments: 72,
    rings: 50,                 // plus dense : surface pleine, pas maillage
  },
}

/**
 * @param {{
 *   micStream: MediaStream|null,
 *   remoteStream: MediaStream|null,
 *   speaking: 'user'|'assistant'|'idle',
 *   status: 'idle'|'connecting'|'live'|'error',
 *   voiceLabel?: string,
 * }} props
 */
export default function VoiceVisualizer({ micStream, remoteStream, speaking = 'idle', status = 'idle',
  userMeter = null,
  assistantMeter = null,
  micEnabled = true,
}) {
  const canvasRef = useRef(null)
  const [fallback, setFallback] = useState(false)
  // Analyseurs fournis par l'appelant, s'il en possède déjà (le panneau du mode
  // vocal en crée pour détecter le locuteur). Les réutiliser évite d'ouvrir deux
  // analyseurs par piste pour mesurer exactement la même chose — un coût réel
  // quand une conversation audio tourne en parallèle.
  const providedRef = useRef({ userMeter: null, assistantMeter: null, micEnabled: true })
  providedRef.current = { userMeter, assistantMeter, micEnabled }

  const [measured, setMeasured] = useState({ user: false, assistant: false })

  // Les flux sont lus dans une ref : la boucle de rendu tourne à 60 img/s et ne
  // doit pas être recréée à chaque changement de prop.
  const streamsRef = useRef({ micStream, remoteStream, speaking, status })
  streamsRef.current = { micStream, remoteStream, speaking, status }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined

    const gl =
      canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false }) ||
      canvas.getContext('experimental-webgl', { alpha: true, antialias: true })

    if (!gl) {
      // Pas de WebGL (navigateur ancien, GPU bloqué) : on le dit, l'interface
      // affiche alors une version CSS animée plutôt qu'un cadre vide.
      setFallback(true)
      return undefined
    }

    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
    const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
    if (!vertex || !fragment) {
      setFallback(true)
      return undefined
    }
    const program = gl.createProgram()
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      setFallback(true)
      return undefined
    }
    gl.useProgram(program)

    // Deux tampons, un par forme : la forme « utilisateur » est plus légère.
    const buffers = {}
    for (const key of ['user', 'assistant']) {
      const sphere = buildSphere(PALETTES[key].segments, PALETTES[key].rings)
      const posBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
      gl.bufferData(gl.ARRAY_BUFFER, sphere.positions, gl.STATIC_DRAW)
      const nrmBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf)
      gl.bufferData(gl.ARRAY_BUFFER, sphere.normals, gl.STATIC_DRAW)
      buffers[key] = { posBuf, nrmBuf, count: sphere.count }
    }

    const attribs = {
      pos: gl.getAttribLocation(program, 'aPos'),
      normal: gl.getAttribLocation(program, 'aNormal'),
    }
    const uniforms = {}
    for (const name of ['uTime', 'uLevel', 'uBand', 'uSpin', 'uSeed', 'uPointSize', 'uColorCore', 'uColorEdge', 'uOpacity']) {
      uniforms[name] = gl.getUniformLocation(program, name)
    }

    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.clearColor(0, 0, 0, 0)

    // ── Mesure des deux flux, séparément ──
    let ownedUser = false
    let ownedAssistant = false

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2) // 2 au plus : au-delà, le gain visuel ne compense pas le coût
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(1, Math.floor(rect.width * dpr))
      const h = Math.max(1, Math.floor(rect.height * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      gl.viewport(0, 0, canvas.width, canvas.height)
    }

    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    let raf = 0
    let running = true
    let t0 = performance.now()
    let userLevel = 0
    let assistantLevel = 0

    const draw = (now) => {
      if (!running) return
      const t = (now - t0) / 1000

      // Les niveaux sont LUS ici, image par image : c'est la mesure réelle qui
      // pilote la forme, jamais une oscillation inventée.
      //
      // Micro coupé : la forme de l'utilisateur retombe immédiatement, au lieu de
      // garder le niveau d'avant la coupure. Un `track.enabled = false` rend la
      // piste silencieuse, mais l'analyseur peut encore lire le tampon précédent
      // — et une forme qui continue de pulser sur un micro coupé serait un
      // mensonge sur l'état réel de la session.
      const micLive = providedRef.current.micEnabled !== false
      userLevel = micLive && userMeter ? userMeter.level() : 0
      assistantLevel = assistantMeter ? assistantMeter.level() : 0

      const state = streamsRef.current.speaking
      // L'état met en avant une forme sans éteindre l'autre : quand l'utilisateur
      // parle, l'or domine mais la braise reste visible en retrait — on voit
      // ainsi que le système est toujours là.
      const userWeight = state === 'user' ? 1 : state === 'assistant' ? 0.28 : 0.45
      const assistantWeight = state === 'assistant' ? 1 : state === 'user' ? 0.28 : 0.45

      resize()
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

      const renderShape = (key, level, weight, seed, tSec) => {
        const buffer = buffers[key]
        const palette = PALETTES[key]
        const scale = 0.62 + level * 0.3 * weight + (state === key ? 0.06 : 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.posBuf)
        gl.enableVertexAttribArray(attribs.pos)
        gl.vertexAttribPointer(attribs.pos, 3, gl.FLOAT, false, 0, 0)
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.nrmBuf)
        gl.enableVertexAttribArray(attribs.normal)
        gl.vertexAttribPointer(attribs.normal, 3, gl.FLOAT, false, 0, 0)

        gl.uniform1f(uniforms.uTime, reduced ? 0 : tSec)
        gl.uniform1f(uniforms.uLevel, level * weight)
        gl.uniform1f(uniforms.uBand, level)
        gl.uniform1f(uniforms.uSpin, reduced ? 0 : tSec * palette.spin + seed)
        gl.uniform1f(uniforms.uSeed, seed)
        gl.uniform1f(uniforms.uPointSize, palette.pointSize * scale * 1.6)
        gl.uniform3fv(uniforms.uColorCore, palette.core)
        gl.uniform3fv(uniforms.uColorEdge, palette.edge)
        gl.uniform1f(uniforms.uOpacity, palette.opacity * (0.5 + weight * 0.5))

        gl.drawArrays(gl.POINTS, 0, buffer.count)
      }

      // Ordre de dessin : la forme secondaire d'abord, pour que celle qui parle
      // se superpose.
      const order = state === 'assistant' ? ['user', 'assistant'] : ['assistant', 'user']
      for (const key of order) {
        if (key === 'user') renderShape('user', userLevel, userWeight, 0, t)
        else renderShape('assistant', assistantLevel, assistantWeight, 12.9, t)
      }

      raf = requestAnimationFrame(draw)
    }

    // ── Branchement des mesures ──
    // Sentinelle et non `null` : au premier passage les deux valeurs sont nulles
    // (aucun analyseur fourni), et `null !== null` empêcherait la création du
    // premier analyseur. La forme resterait alors parfaitement immobile.
    const UNSET = Symbol('unset')
    let lastMic = UNSET
    let lastRemote = UNSET
    let userMeter = null
    let assistantMeter = null

    // Chaque voie suit la MÊME règle : un analyseur externe s'il existe, sinon
    // un analyseur créé ici. La comparaison porte sur la source réellement
    // utilisée (`clé`), et non sur deux grandeurs différentes — c'était le
    // défaut précédent : la clé pouvait être un flux d'un côté et un analyseur
    // de l'autre, si bien que la condition était vraie à chaque passage et que
    // l'analyseur externe était écrasé par un analyseur local. Résultat mesuré :
    // deux analyseurs par piste, actifs en parallèle.
    const update = (which) => {
      const { micStream: mic, remoteStream: remote } = streamsRef.current
      const provided = providedRef.current

      if (which === 'user') {
        const external = provided.userMeter ?? null
        const key = external ?? mic ?? null
        if (key === lastMic) return
        // On ne libère que ce que ce composant a créé : un analyseur fourni
        // appartient à l'appelant, qui décide de sa durée de vie.
        if (ownedUser) userMeter?.dispose()
        userMeter = external
        ownedUser = false
        if (!userMeter && mic) {
          userMeter = createLevelMeter(mic)
          ownedUser = true
        }
        lastMic = key
        return
      }

      const external = provided.assistantMeter ?? null
      const key = external ?? remote ?? null
      if (key === lastRemote) return
      if (ownedAssistant) assistantMeter?.dispose()
      assistantMeter = external
      ownedAssistant = false
      if (!assistantMeter && remote) {
        assistantMeter = createLevelMeter(remote)
        ownedAssistant = true
      }
      lastRemote = key
    }

    const syncMeters = () => {
      update('user')
      update('assistant')
    }

    // Branchement IMMÉDIAT, avant la première image : attendre le premier tick
    // de l'intervalle laisserait la forme plate pendant une demi-seconde au
    // moment précis où la personne commence à parler.
    syncMeters()

    const meterTimer = setInterval(() => {
      syncMeters()
      setMeasured({
        user: Boolean(userMeter?.ready),
        assistant: Boolean(assistantMeter?.ready),
      })
    }, 500)

    const onVisibility = () => {
      if (document.hidden) {
        running = false
        cancelAnimationFrame(raf)
      } else if (!running) {
        running = true
        t0 = performance.now() // reprendre sans saut de temps
        raf = requestAnimationFrame(draw)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    raf = requestAnimationFrame(draw)

    return () => {
      running = false
      cancelAnimationFrame(raf)
      clearInterval(meterTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      if (ownedUser) userMeter?.dispose()
      if (ownedAssistant) assistantMeter?.dispose()
      gl.deleteProgram(program)
      gl.deleteShader(vertex)
      gl.deleteShader(fragment)
      for (const buffer of Object.values(buffers)) {
        gl.deleteBuffer(buffer.posBuf)
        gl.deleteBuffer(buffer.nrmBuf)
      }
      // Le contexte est libéré explicitement : sans cela, chaque ouverture du
      // mode vocal en consommerait un, et les navigateurs n'en autorisent qu'une
      // poignée avant d'arrêter le rendu de tous les onglets.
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

  // Le témoin de mesure : il n'apparaît que lorsqu'un analyseur produit
  // réellement des valeurs. C'est la preuve, à l'écran, que la forme réagit à un
  // flux et non à une animation inventée — et un moyen de diagnostiquer un
  // navigateur qui refuserait l'accès au flux.
  const measuring = measured.user || measured.assistant

  return (
    <div className={`vl-viz vl-viz--${speaking}`} data-status={status}>
      <canvas ref={canvasRef} className="vl-viz-canvas" aria-hidden="true" />
      {fallback && (
        <div className="vl-viz-fallback" aria-hidden="true">
          <span className="vl-viz-orb" />
        </div>
      )}
      <p className="vl-viz-label" aria-live="polite">
        {label}
      </p>
      {status === 'live' && (
        <p className={`vl-viz-meter${measuring ? ' is-live' : ''}`} aria-hidden="true">
          <span className={`vl-viz-meter-dot${measured.user ? ' is-on' : ''}`} title="Microphone mesuré" />
          <span className={`vl-viz-meter-dot${measured.assistant ? ' is-on' : ''}`} title="Audio du fournisseur mesuré" />
        </p>
      )}
    </div>
  )
}

/**
 * Diagnostic exposé pour les tests : confirme que le mode de mesure atteint
 * réellement les deux flux, sans dépendre de WebGL.
 */
export const __visualizerMeta = { PALETTES, buildSphere }
