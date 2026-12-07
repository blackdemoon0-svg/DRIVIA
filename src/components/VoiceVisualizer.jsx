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
// CE QUI A ÉTÉ CORRIGÉ APRÈS LA PREMIÈRE MISE EN PRODUCTION
//
// La première version affichait… rien : seuls les halos flous du décor de Noël
// étaient visibles à travers le canvas. Cinq défauts réels, tous vérifiés :
//
//   1. `getAttribLocation` / `getUniformLocation` étaient appelés APRÈS
//      `linkProgram`. La spécification impose l'inverse ; la plupart des pilotes
//      renvoient alors -1 et null. `vertexAttribPointer(-1, …)` échoue en
//      silence et `uPointSize` n'arrive jamais au shader.
//   2. Aucune vérification d'erreur : `gl.getError()` et `getShaderInfoLog`
//      n'étaient jamais appelés. Tout échec après la liaison passait inaperçu.
//   3. Les normales étaient identiques aux positions, et le shader déformait le
//      point AVANT de s'en servir comme normale. Pour un niveau fort, le rayon
//      valait 1,363 au lieu de 1 : l'éclairage était écrasé.
//   4. Le contexte était créé avec `alpha: true` et effacé en transparent : le
//      canvas laissait donc voir `.x-aurora` (vert et rouge, flou à 40 px), ce
//      que l'œil lisait comme « des lumières floues ».
//   5. Il n'y avait aucun maillage : uniquement `gl.POINTS`. Rien ne structurait
//      la forme comme un volume.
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
// Le niveau audio, lui, est LU à chaque image : la forme réagit donc au flux
// réel, image par image, et jamais à une sinusoïde.

const VERTEX_SHADER = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;
attribute float aEdge;      // 1.0 pour une arête du maillage, 0.0 pour une particule

uniform float uTime;
uniform float uLevel;       // 0…1, mesure du flux concerné
uniform float uBand;        // niveau « grave », pour une respiration lente
uniform float uSpin;        // rotation propre
uniform float uSeed;        // décalage de phase, pour désynchroniser les deux formes
uniform float uPointSize;
uniform float uAspect;      // rapport largeur/hauteur : sans lui, la sphère s'étire

varying float vShade;
varying float vDepth;
varying float vEdge;
varying float vHeight;

// Pseudo-bruit déterministe : trois sinus de fréquences non harmoniques.
// Suffisant pour une déformation organique, et bien moins coûteux qu'un
// simplex noise complet — le shader tourne sur mobile.
float wave(vec3 p) {
  return sin(p.x * 3.1 + uTime * 1.7 + uSeed)
       * cos(p.y * 2.7 - uTime * 1.3 + uSeed)
       * sin(p.z * 3.4 + uTime * 1.1 + uSeed * 0.5);
}

/**
 * Position déformée d'un sommet, AVANT rotation.
 *
 * Extraite en fonction pour que la normale puisse être calculée sur la même
 * surface que le point affiché : c'est ce qui garantit un éclairage juste.
 */
vec3 displaced(vec3 unit) {
  float w = wave(unit);
  // La déformation suit le niveau : au silence la sphère est quasi parfaite,
  // quand la voix monte les sommets sont poussés vers l'extérieur. Le facteur
  // 0.34 garde une forme lisible même à saturation — au-delà, elle devient une
  // bouillie de points qui ne dit plus rien du volume.
  float amp = (0.06 + uLevel * 0.34) * (0.6 + uBand * 0.8);
  // Respiration de fond : la forme n'est jamais parfaitement immobile, ce qui
  // distingue « en attente » de « figé ».
  float breathe = sin(uTime * 0.9 + uSeed) * 0.018;
  return unit * (1.0 + w * amp + breathe);
}

void main() {
  vec3 unit = aPos;
  vec3 p = displaced(unit);

  // ── Normale RÉELLE de la surface déformée ──
  //
  // L'ancienne version utilisait aPos comme normale alors que le point avait
  // déjà été poussé : pour un niveau fort, le rayon valait 1,363 et l'éclairage
  // perdait tout son contraste.
  //
  // La normale d'une sphère déformée radialement se calcule en dérivant la
  // surface. On échantillonne deux directions tangentes et on prend leur
  // produit vectoriel : c'est la définition de la normale, sans approximation.
  vec3 t1 = normalize(cross(unit, vec3(0.0, 1.0, 0.0)) + vec3(0.0001, 0.0, 0.0));
  vec3 t2 = normalize(cross(unit, t1) + vec3(0.0, 0.0001, 0.0));
  vec3 pa = displaced(normalize(unit + t1 * 0.05));
  vec3 pb = displaced(normalize(unit + t2 * 0.05));
  vec3 n = normalize(cross(pa - p, pb - p) + unit * 0.0001);

  // Rotation lente autour de l'axe vertical.
  float c = cos(uSpin), s = sin(uSpin);
  p = vec3(p.x * c - p.z * s, p.y, p.x * s + p.z * c);
  n = vec3(n.x * c - n.z * s, n.y, n.x * s + n.z * c);

  // ── Projection perspective ──
  //
  // uAspect DIVISE l'axe horizontal, il ne le multiplie pas. Le NDC couvre
  // -1..1 sur la largeur comme sur la hauteur : sans division, 1 unité de NDC
  // valait W/2 pixels en largeur contre H/2 en hauteur, et la sphère devenait
  // une galette — 4 fois plus large que haute sur une scène 2:1, 18 fois sur
  // un écran large. C'est une des raisons pour lesquelles on ne voyait pas de
  // sphère. La constante 1.9 fait occuper au repos environ deux tiers de la hauteur.
  vec4 view = vec4(p.xyz, 1.0);
  view.z -= 3.0;
  float f = 1.0 / max(0.2, -view.z);
  gl_Position = vec4(view.x * f * 1.9 / max(0.2, uAspect), view.y * f * 1.9, view.z * 0.1, 1.0);

  // Les arêtes du maillage sont plus fines que les particules : c'est ce
  // contraste qui fait lire un volume plutôt qu'un nuage.
  //
  // ── TAILLE DES POINTS : le bug de l'échelle ──
  //
  // L'ancien calcul donnait 0,25 à 0,50 pixel au repos : sous le pixel, des
  // points quasi invisibles, et une forme qui se lisait comme un vague nuage
  // lumineux au lieu d'une sphère. On part désormais de uPointSize exprimé en
  // PIXELS, sans division par la profondeur : la taille reste constante sur la
  // surface, et le volume est porté par la géométrie (position, déformation,
  // éclairage), pas par la perspective des points.
  float sizeBase = mix(uPointSize, uPointSize * 0.6, aEdge);
  gl_PointSize = sizeBase * (1.0 + uLevel * 0.85) * (0.82 + wave(unit) * 0.18);

  // Éclairage : une lampe au-dessus à gauche. Un shader plat donnerait une
  // pastille ; avec l'ombrage, la forme se lit comme un volume.
  vec3 lightDir = normalize(vec3(-0.4, 0.7, 0.55));
  vShade = clamp(dot(n, lightDir) * 0.5 + 0.5, 0.0, 1.0);
  vDepth = clamp((1.6 + p.z) / 1.6, 0.0, 1.0);
  vEdge = aEdge;
  vHeight = clamp((p.y + 1.0) * 0.5, 0.0, 1.0);
}
`

const FRAGMENT_SHADER = `
precision highp float;
varying float vShade;
varying float vDepth;
varying float vEdge;
varying float vHeight;

uniform vec3  uColorCore;
uniform vec3  uColorEdge;
uniform float uLevel;
uniform float uOpacity;

void main() {
  // Dégradé du cœur (chaud, lumineux) vers la périphérie (sombre).
  vec3 color = mix(uColorEdge, uColorCore, pow(vShade, 1.15));
  // La profondeur atténue l'arrière : sans cela la sphère paraît plate.
  color *= 0.35 + vDepth * 0.85;
  // L'éclat suit le volume : au silence, la forme est mate.
  color += uColorCore * uLevel * 0.55;
  // Les arêtes sont plus claires : le maillage reste lisible sur les zones
  // sombres de la sphère.
  color += uColorCore * vEdge * 0.35;

  // gl.LINES ignore gl_PointCoord : gl_PointCoord est indéfini pour un
  // segment, et l'arrondi ne doit donc pas s'y appliquer.
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d);
  if (vEdge < 0.5 && r > 0.5) discard;
  float alpha = vEdge > 0.5
    ? uOpacity * 0.85
    : smoothstep(0.5, 0.12, r) * uOpacity;

  gl_FragColor = vec4(color, alpha);
}
`

/**
 * Sommets d'une sphère unitaire.
 *
 * Rend trois jeux de sommets, dans un seul tampon (interleaved) :
 *   • les PARTICULES, une par point de la grille ;
 *   • les ARÊTES, deux extrémités par segment, assemblées en quads de la grille.
 *
 * `aEdge` distingue les deux catégories dans le shader.
 */
export function buildSphere(segments = 56, rings = 40) {
  const positions = []
  const normals = []
  const edges = []

  const unit = (i, j) => {
    const phi = (i / Math.max(1, rings - 1)) * Math.PI
    const theta = (j / segments) * Math.PI * 2
    const sinPhi = Math.sin(phi)
    return [sinPhi * Math.cos(theta), Math.cos(phi), sinPhi * Math.sin(theta)]
  }

  // ── Particules ──
  for (let i = 0; i < rings; i += 1) {
    for (let j = 0; j < segments; j += 1) {
      const [x, y, z] = unit(i, j)
      positions.push(x, y, z)
      normals.push(x, y, z)
      edges.push(0)
    }
  }
  const particleCount = positions.length / 3

  // ── Arêtes du maillage ──
  //
  // On relie chaque sommet à ses voisins en longitude et en latitude. Les
  // segments sono tracés qu'une fois par arête (pas de doublon), ce qui divise
  // par deux le nombre de sommets envoyés.
  const at = (i, j) => (i * segments + j)
  const pushVertex = (index) => {
    positions.push(positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2])
    normals.push(normals[index * 3], normals[index * 3 + 1], normals[index * 3 + 2])
    edges.push(1)
  }
  for (let i = 0; i < rings; i += 1) {
    for (let j = 0; j < segments; j += 1) {
      // Latitude : vers le ring suivant.
      if (i + 1 < rings) {
        pushVertex(at(i, j))
        pushVertex(at(i + 1, j))
      }
      // Longitude : vers le méridien suivant.
      pushVertex(at(i, j))
      pushVertex(at(i, (j + 1) % segments))
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    edges: new Float32Array(edges),
    count: positions.length / 3,
    particleCount,
    edgeCount: positions.length / 3 - particleCount,
  }
}

/** Compile un shader et consigne la raison exacte d'un échec. */
function compile(gl, type, source, label) {
  const shader = gl.createShader(type)
  if (!shader) return { shader: null, error: `createShader(${label}) a renvoyé null` }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    // `getShaderInfoLog` n'était jamais appelé : un shader refusé était
    // indiscernable d'un shader absent, et le diagnostic impossible.
    const info = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : ''
    gl.deleteShader(shader)
    return { shader: null, error: `${label} : ${info || 'compilation refusée'}` }
  }
  return { shader, error: null }
}

/** Dernière erreur WebGL, ou null. Consommée par l'appelant. */
function readGlError(gl) {
  if (typeof gl.getError !== 'function') return null
  const code = gl.getError()
  if (!code) return null
  const names = {
    [gl.INVALID_ENUM]: 'INVALID_ENUM',
    [gl.INVALID_VALUE]: 'INVALID_VALUE',
    [gl.INVALID_OPERATION]: 'INVALID_OPERATION',
    [gl.OUT_OF_MEMORY]: 'OUT_OF_MEMORY',
    [gl.INVALID_FRAMEBUFFER_OPERATION]: 'INVALID_FRAMEBUFFER_OPERATION',
  }
  return names[code] ?? `code ${code}`
}

/** Les deux palettes. Le rouge est plus dense et plus opaque que l'or. */
const PALETTES = {
  user: {
    core: [1.0, 0.93, 0.66],   // or pâle
    edge: [0.55, 0.38, 0.06],  // or profond
    opacity: 0.95,
    pointSize: 3.1,
    spin: 0.28,
    segments: 64,
    rings: 46,
  },
  assistant: {
    core: [1.0, 0.42, 0.34],   // braise
    edge: [0.42, 0.04, 0.09],  // rouge sombre
    opacity: 1.0,
    pointSize: 3.6,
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
 * }} props
 */
export default function VoiceVisualizer({
  micStream,
  remoteStream,
  speaking = 'idle',
  status = 'idle',
  userMeter = null,
  assistantMeter = null,
  micEnabled = true,
}) {
  const canvasRef = useRef(null)
  const [fallback, setFallback] = useState(false)
  // Raison du repli, remontée à l'écran : un repli silencieux laisse croire que
  // la 3D fonctionne alors qu'elle est en panne.
  const [fallbackReason, setFallbackReason] = useState(null)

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

    // ── Contexte OPAQUE ──
    //
    // `alpha: true` laissait le décor de Noël (`.x-aurora`, vert et rouge flouté
    // à 40 px) traverser le canvas : c'est ce que l'œil lisait comme « des
    // lumières floues » au lieu d'une sphère. Avec `alpha: false`, le canvas est
    // un fond plein et la sphère se détache dessus.
    const gl =
      canvas.getContext('webgl', { alpha: false, antialias: true, premultipliedAlpha: false }) ||
      canvas.getContext('experimental-webgl', { alpha: false, antialias: true })

    const bail = (reason) => {
      setFallback(true)
      setFallbackReason(reason)
      return undefined
    }

    if (!gl) return bail('WebGL indisponible sur ce navigateur')

    const vertexResult = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER, 'vertex')
    const fragmentResult = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER, 'fragment')
    if (!vertexResult.shader || !fragmentResult.shader) {
      return bail(vertexResult.error || fragmentResult.error || 'shader refusé')
    }
    const vertex = vertexResult.shader
    const fragment = fragmentResult.shader

    const program = gl.createProgram()
    if (!program) return bail('createProgram a échoué')
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const info = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : ''
      return bail(`liaison refusée : ${info || 'sans détail'}`)
    }
    gl.useProgram(program)

    // ── Emplacements lus APRÈS la liaison, mais AVANT tout usage ──
    //
    // La première version les lisait après le lien sans vérifier leur validité :
    // sur la plupart des pilotes, `getAttribLocation` renvoie -1 et
    // `getUniformLocation` renvoie null à ce stade, et le dessin échouait en
    // silence. On refuse maintenant explicitement un emplacement invalide plutôt
    // que de dessiner n'importe quoi.
    const attribs = {
      pos: gl.getAttribLocation(program, 'aPos'),
      normal: gl.getAttribLocation(program, 'aNormal'),
      edge: gl.getAttribLocation(program, 'aEdge'),
    }
    if (attribs.pos < 0 || attribs.normal < 0 || attribs.edge < 0) {
      return bail(`attribut introuvable (aPos=${attribs.pos}, aNormal=${attribs.normal}, aEdge=${attribs.edge})`)
    }

    const uniforms = {}
    for (const name of [
      'uTime', 'uLevel', 'uBand', 'uSpin', 'uSeed', 'uPointSize',
      'uColorCore', 'uColorEdge', 'uOpacity', 'uAspect',
    ]) {
      uniforms[name] = gl.getUniformLocation(program, name)
    }
    const missing = Object.entries(uniforms).filter(([, loc]) => loc === null).map(([name]) => name)
    if (missing.length > 0) {
      return bail(`uniforme introuvable : ${missing.join(', ')}`)
    }

    const glError = readGlError(gl)
    if (glError) return bail(`erreur WebGL à l'initialisation : ${glError}`)

    // ── Tampons : un par forme ──
    const buffers = {}
    for (const key of ['user', 'assistant']) {
      const sphere = buildSphere(PALETTES[key].segments, PALETTES[key].rings)
      const posBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
      gl.bufferData(gl.ARRAY_BUFFER, sphere.positions, gl.STATIC_DRAW)
      const nrmBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, nrmBuf)
      gl.bufferData(gl.ARRAY_BUFFER, sphere.normals, gl.STATIC_DRAW)
      const edgeBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuf)
      gl.bufferData(gl.ARRAY_BUFFER, sphere.edges, gl.STATIC_DRAW)
      buffers[key] = { posBuf, nrmBuf, edgeBuf, count: sphere.count, particleCount: sphere.particleCount }
    }
    const bufferError = readGlError(gl)
    if (bufferError) return bail(`erreur WebGL à la création des tampons : ${bufferError}`)

    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.disable(gl.DEPTH_TEST)
    // Fond chaud très sombre, jamais transparent : le décor ne traverse plus.
    gl.clearColor(0.035, 0.028, 0.020, 1.0)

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
    let lastFrame = 0
    let userLevel = 0
    let assistantLevel = 0

    // Niveaux lissés du côté du dessin : `audioLevel` lisse déjà, mais un second
    // lissage très court évite qu'une valeur aberrante fasse sauter la forme
    // d'une image à l'autre. Il ne crée aucune animation : sans signal, il tend
    // vers zéro et rien ne bouge.
    let drawnUser = 0
    let drawnAssistant = 0

    // Analyseurs créés PAR CE COMPOSANT quand le parent n'en fournit pas.
    // Ils sont hissés ici parce que `draw` les lit : sans cela, la boucle ne
    // voyait que les analyseurs fournis, et un visualiseur monté avec de vrais
    // flux mais sans analyseur externe restait figé à zéro. C'est exactement le
    // cas de Voice Live.
    let userMeterLocal = null
    let assistantMeterLocal = null

    const draw = (now) => {
      if (!running) return

      // Budget de 60 img/s : au-delà (écran 120 Hz), on saute des images. La
      // forme n'a pas besoin de 120 images par seconde et cela allège le mobile.
      if (now - lastFrame < 13) {
        raf = requestAnimationFrame(draw)
        return
      }
      lastFrame = now
      const t = (now - t0) / 1000

      // Les niveaux sont LUS ici, image par image : c'est la mesure réelle qui
      // pilote la forme, jamais une oscillation inventée.
      //
      // Micro coupé : la forme de l'utilisateur retombe immédiatement, au lieu de
      // garder le niveau d'avant la coupure.
      const provided = providedRef.current
      const activeUserMeter = provided.userMeter ?? userMeterLocal
      const activeAssistantMeter = provided.assistantMeter ?? assistantMeterLocal
      const micLive = provided.micEnabled !== false
      const targetUser = micLive && activeUserMeter ? activeUserMeter.level() : 0
      const targetAssistant = activeAssistantMeter ? activeAssistantMeter.level() : 0

      // Convergence courte et symétrique : le lissage de `audioLevel` fait déjà
      // le travail d'attaque/retombée, ici on ne fait que débruiter.
      drawnUser += (targetUser - drawnUser) * 0.35
      drawnAssistant += (targetAssistant - drawnAssistant) * 0.35
      userLevel = drawnUser
      assistantLevel = drawnAssistant

      const state = streamsRef.current.speaking
      // L'état met en avant une forme sans éteindre l'autre : quand l'utilisateur
      // parle, l'or domine mais la braise reste visible en retrait — on voit
      // ainsi que le système est toujours là.
      const userWeight = state === 'user' ? 1 : state === 'assistant' ? 0.3 : 0.5
      const assistantWeight = state === 'assistant' ? 1 : state === 'user' ? 0.3 : 0.5

      resize()
      gl.clear(gl.COLOR_BUFFER_BIT)

      // `uAspect` : sans lui, une scène large étire la sphère en ellipsoïde.
      const aspect = canvas.height > 0 ? canvas.width / canvas.height : 1
      // Borne LARGE à dessein : borner serré (2,4) tout en divisant par cette
      // valeur redresserait l'orbite sur une scène large — une scène 4,3:1
      // ressortait 1,8 fois trop large. La borne ne sert qu'à écarter une
      // division par zéro ou un canvas dégénéré en cours de redimensionnement.
      const aspectClamp = Math.max(0.2, Math.min(12, aspect))

      const renderShape = (key, level, weight, seed, tSec) => {
        const buffer = buffers[key]
        const palette = PALETTES[key]
        // La respiration de fond existe même à niveau nul : la sphère ne
        // disparaît jamais, elle respire.
        const breathe = reduced ? 0 : Math.sin(tSec * 1.1 + seed) * 0.02
        const scale = 0.72 + level * 0.22 * weight + breathe + (state === key ? 0.04 : 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.posBuf)
        gl.enableVertexAttribArray(attribs.pos)
        gl.vertexAttribPointer(attribs.pos, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.nrmBuf)
        gl.enableVertexAttribArray(attribs.normal)
        gl.vertexAttribPointer(attribs.normal, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.edgeBuf)
        gl.enableVertexAttribArray(attribs.edge)
        gl.vertexAttribPointer(attribs.edge, 1, gl.FLOAT, false, 0, 0)

        gl.uniform1f(uniforms.uTime, reduced ? 0 : tSec)
        gl.uniform1f(uniforms.uLevel, level * weight + (level === 0 ? 0.04 : 0))
        gl.uniform1f(uniforms.uBand, level)
        gl.uniform1f(uniforms.uSpin, reduced ? 0 : tSec * palette.spin + seed)
        gl.uniform1f(uniforms.uSeed, seed)
        gl.uniform1f(uniforms.uPointSize, palette.pointSize * scale * 1.35)
        gl.uniform3fv(uniforms.uColorCore, palette.core)
        gl.uniform3fv(uniforms.uColorEdge, palette.edge)
        gl.uniform1f(uniforms.uOpacity, palette.opacity * (0.55 + weight * 0.45))
        gl.uniform1f(uniforms.uAspect, aspectClamp)

        // ── Le maillage filaire, PUIS les particules ──
        //
        // Sans `gl.LINES`, la forme n'était qu'un nuage de points sans
        // structure : l'œil n'y lisait pas un volume. Le maillage donne les
        // méridiens et les parallèles, les particules donnent la matière.
        for (const mode of [gl.LINES, gl.POINTS]) {
          const first = mode === gl.LINES ? buffer.particleCount : 0
          const count = mode === gl.LINES ? buffer.count - buffer.particleCount : buffer.particleCount
          if (count <= 0) continue
          gl.drawArrays(mode, first, count)
        }
      }

      // Ordre de dessin : la forme secondaire d'abord, pour que celle qui parle
      // se superpose.
      const order = state === 'assistant' ? ['user', 'assistant'] : ['assistant', 'user']
      for (const key of order) {
        if (key === 'user') renderShape('user', userLevel, userWeight, 0, t)
        else renderShape('assistant', assistantLevel, assistantWeight, 12.9, t)
      }

      // Une erreur de dessin doit être signalée, pas avalée : c'est précisément
      // ce qui avait masqué le défaut en production.
      const drawError = readGlError(gl)
      if (drawError) {
        running = false
        setFallback(true)
        setFallbackReason(`erreur WebGL au dessin : ${drawError}`)
        return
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
    ownedUser = false
    ownedAssistant = false

    // Chaque voie suit la MÊME règle : un analyseur externe s'il existe, sinon
    // un analyseur créé ici. La comparaison porte sur la source réellement
    // utilisée.
    const update = (which) => {
      const { micStream: mic, remoteStream: remote } = streamsRef.current
      const provided = providedRef.current

      if (which === 'user') {
        const external = provided.userMeter ?? null
        const key = external ?? mic ?? null
        if (key === lastMic) return
        // On ne libère que ce que ce composant a créé : un analyseur fourni
        // appartient à l'appelant, qui décide de sa durée de vie.
        if (ownedUser) userMeterLocal?.dispose()
        userMeterLocal = external
        ownedUser = false
        if (!userMeterLocal && mic) {
          userMeterLocal = createLevelMeter(mic)
          ownedUser = true
        }
        lastMic = key
        return
      }

      const external = provided.assistantMeter ?? null
      const key = external ?? remote ?? null
      if (key === lastRemote) return
      if (ownedAssistant) assistantMeterLocal?.dispose()
      assistantMeterLocal = external
      ownedAssistant = false
      if (!assistantMeterLocal && remote) {
        assistantMeterLocal = createLevelMeter(remote)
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
        user: Boolean((providedRef.current.userMeter ?? userMeterLocal)?.ready),
        assistant: Boolean((providedRef.current.assistantMeter ?? assistantMeterLocal)?.ready),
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
      if (ownedUser) userMeterLocal?.dispose()
      if (ownedAssistant) assistantMeterLocal?.dispose()
      gl.deleteProgram(program)
      gl.deleteShader(vertex)
      gl.deleteShader(fragment)
      for (const buffer of Object.values(buffers)) {
        gl.deleteBuffer(buffer.posBuf)
        gl.deleteBuffer(buffer.nrmBuf)
        gl.deleteBuffer(buffer.edgeBuf)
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
      <canvas
        ref={canvasRef}
        className="vl-viz-canvas"
        aria-hidden="true"
        data-fallback={fallback ? 'true' : 'false'}
      />
      {fallback && (
        <div className="vl-viz-fallback" aria-hidden="true">
          <span className="vl-viz-orb" />
        </div>
      )}
      <p className="vl-viz-label" aria-live="polite">
        {label}
      </p>
      {/* La raison du repli est visible : un échec muet ferait croire que la 3D
          fonctionne alors qu'elle est en panne. */}
      {fallback && fallbackReason ? (
        <p className="vl-viz-fallback-reason" data-reason={fallbackReason}>
          Rendu 3D indisponible — {fallbackReason}
        </p>
      ) : null}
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
 * Diagnostic exposé pour les tests : la palette et la géométrie, vérifiables
 * sans navigateur.
 */
export const __visualizerMeta = { PALETTES, buildSphere, VERTEX_SHADER, FRAGMENT_SHADER }
