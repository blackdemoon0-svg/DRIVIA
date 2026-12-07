/**
 * Harnais de test TEMPORAIRE : un faux navigateur complet (DOM + Web Audio),
 * qui ne ment pas sur ce qu'il mesure.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CE FICHIER EXISTE
 *
 * Le mode vocal 3D doit réagir au volume RÉEL de deux flux (micro et audio du
 * fournisseur). Il fallait donc tester deux choses distinctes :
 *
 *   1. la justesse de la mesure — prouvée séparément sur des signaux calculés
 *      (RMS exact d'une sinusoïde) ;
 *   2. l'INTÉGRATION : est-ce bien le flux du micro qui alimente l'onde « vous »
 *      et le flux distant celle de VEYVRO, et pas l'inverse ?
 *
 * Le second point est celui qu'un test naïf rate : deux flux, deux analyseurs,
 * et rien n'empêche de les croiser par erreur. Ici, chaque flux porte un signal
 * DIFFÉRENT et reconnaissable (le micro est fort, le flux distant faible), et
 * l'on vérifie que chaque analyseur retrouve le bon.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE CE FAUX AudioContext FAIT, ET NE FAIT PAS
 *
 * Il ne prétend pas faire du traitement du signal : il LIT les échantillons
 * réels de la piste source (`getAudioSamples()`) et calcule un RMS. C'est
 * exactement ce que ferait un AnalyserNode sur ces mêmes échantillons.
 *
 * L'`AudioWorklet` est délibérément ABSENT (pas de `audioWorklet`), ce qui force
 * le module à emprunter son chemin de repli `AnalyserNode` — celui qui doit
 * fonctionner sur les navigateurs sans Worklet. Le chemin Worklet, lui, est
 * vérifié par ailleurs (présence, protocole de messages, arrêt propre).
 */

import { JSDOM } from 'jsdom'
import { createRequire } from 'node:module'

const requireFromHere = createRequire(import.meta.url)

/** Une piste audio synthétique, avec de vrais échantillons. */
export class FakeTrack {
  constructor(samples, { sampleRate = 48000 } = {}) {
    this.kind = 'audio'
    this.readyState = 'live'
    this.enabled = true
    this.muted = false
    this.samples = samples
    this.sampleRate = sampleRate
    this.label = 'fake-track'
  }
  getAudioSamples() {
    return this.samples
  }
  stop() {
    this.readyState = 'ended'
  }
  addEventListener() {}
  removeEventListener() {}
}

export class FakeMediaStream {
  constructor(track) {
    this._track = track
    this.id = `fake-stream-${Math.random().toString(36).slice(2)}`
  }
  getAudioTracks() {
    return this._track ? [this._track] : []
  }
  getTracks() {
    return this.getAudioTracks()
  }
}

/**
 * Un flottant source : porte une piste et calcule les mesures comme le ferait un
 * AnalyserNode, sur les échantillons RÉELS de cette piste.
 */
class FakeMediaStreamSource {
  constructor(stream, context) {
    this.stream = stream
    this.context = context
    this.outputs = []
  }
  connect(node) {
    this.outputs.push(node)
    if (node && typeof node.__setInput === 'function') {
      node.__setInput(this.stream.getAudioTracks()[0])
    }
    return node
  }
  disconnect() {
    this.outputs = []
  }
}

class FakeAnalyser {
  constructor(context) {
    this.context = context
    this.fftSize = 2048
    this.smoothingTimeConstant = 0.8
    this.inputTrack = null
    this.reads = 0
  }
  __setInput(track) {
    this.inputTrack = track
  }
  connect() {}
  disconnect() {}
  /**
   * Remplit `array` avec les échantillons réels de la piste d'entrée.
   *
   * C'est le point qui rend ce harnais honnête : aucune valeur inventée, la
   * mesure portera sur les échantillons du flux branché — et si les deux flux
   * étaient croisés, le test le verrait immédiatement.
   */
  getFloatTimeDomainData(array) {
    this.reads += 1
    const track = this.inputTrack
    const src = track?.getAudioSamples?.() ?? new Float32Array(array.length)
    // On relit la piste à un déplacement croissant, pour simuler le flux continu
    // d'un vrai signal plutôt qu'un tampon figé.
    const offset = ((this.reads - 1) * 256) % Math.max(1, src.length - array.length)
    for (let i = 0; i < array.length; i += 1) {
      array[i] = src[(offset + i) % src.length] ?? 0
    }
  }
}

class FakeGain {
  constructor() {
    this.gain = { value: 1 }
  }
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  constructor() {
    this.state = 'running'
    this.sampleRate = 48000
    this.destination = { __isDestination: true }
    // `audioWorklet` absent VOLONTAIREMENT : force le chemin de repli.
  }
  createMediaStreamSource(stream) {
    return new FakeMediaStreamSource(stream, this)
  }
  createAnalyser() {
    return new FakeAnalyser(this)
  }
  createGain() {
    return new FakeGain()
  }
  resume() {
    this.state = 'running'
    return Promise.resolve()
  }
  close() {
    this.state = 'closed'
    return Promise.resolve()
  }
}

/**
 * Installe un faux navigateur complet et rend une fonction de restauration.
 *
 * Les `requestAnimationFrame` sont pilotés MANUELLEMENT (`flushFrames`) : un
 * test ne doit pas dépendre du rythme réel de l'affichage, sinon il serait tour
 * à tour trop lent ou instable.
 */
export function installFakeBrowser({ width = 560, height = 280 } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true })
  const { window } = dom

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    performance: globalThis.performance,
    devicePixelRatio: globalThis.devicePixelRatio,
    AudioWorkletNode: globalThis.AudioWorkletNode,
  }

  const frames = []
  let nextId = 1

  // Horloge manuelle : avance de 16,7 ms par image, comme un écran à 60 Hz.
  // Indispensable car le lissage du niveau est fonction du temps réel.
  const clock = { t: 1000, step: 1000 / 60 }

  // Effets de bord observables : c'est sur EUX que porte la garantie « aucun
  // accès facturé sans compte », pas sur une intention dans un commentaire.
  const permissions = {
    getUserMedia: 0,
    fetch: [],
    peerConnections: 0,
  }
  // `fetch` (Undici) utilise `performance.markResourceTiming` : un faux objet
  // trop pauvre le fait planter. On complète donc l'API réelle au lieu de la
  // remplacer entièrement.
  const realPerf = globalThis.performance
  const fakePerformance = Object.create(
    typeof realPerf === 'object' && realPerf !== null ? realPerf : Object.prototype,
  )
  // Affectations défensives : certaines propriétés de Performance sont des
  // getters non modifiables, et une affectation directe lèverait en mode strict.
  const define = (obj, key, value) => {
    try {
      Object.defineProperty(obj, key, { value, configurable: true, writable: true })
    } catch {
      /* propriété protégée : on garde celle de la plateforme */
    }
  }
  define(fakePerformance, 'now', () => clock.t)
  define(fakePerformance, 'timeOrigin', 0)
  define(fakePerformance, 'mark', () => {})
  define(fakePerformance, 'measure', () => {})
  if (typeof realPerf?.markResourceTiming !== 'function') {
    fakePerformance.markResourceTiming = () => {}
  }
  if (typeof realPerf?.clearMarks !== 'function') fakePerformance.clearMarks = () => {}
  if (typeof realPerf?.clearMeasures !== 'function') fakePerformance.clearMeasures = () => {}

  window.AudioContext = FakeAudioContext
  window.webkitAudioContext = FakeAudioContext
  window.devicePixelRatio = 1
  window.requestAnimationFrame = (cb) => {
    const id = nextId++
    frames.push({ id, cb })
    return id
  }
  window.cancelAnimationFrame = (id) => {
    const at = frames.findIndex((f) => f.id === id)
    if (at >= 0) frames.splice(at, 1)
  }
  // `RTCPeerConnection` compté : ouvrir un pair est le premier pas d'une
  // négociation vocale. Un test peut donc affirmer qu'aucun n'a été ouvert.
  if (!window.RTCPeerConnection) {
    // Constructeur VALIDE (le navigateur le considère comme pris en charge),
    // mais qui se contente de compter : un test peut affirmer qu'aucun pair n'a
    // été ouvert sans provoquer d'erreur parasite dans les composants qui se
    // contentent de tester sa présence.
    window.RTCPeerConnection = function FakeRTCPeerConnection() {
      permissions.peerConnections += 1
      this.connectionState = 'new'
      this.onconnectionstatechange = null
      this.ontrack = null
      this.close = () => {}
      this.createDataChannel = () => ({ addEventListener() {}, send() {}, close() {} })
      this.createOffer = async () => ({ type: 'offer', sdp: '' })
      this.setLocalDescription = async () => {}
      this.setRemoteDescription = async () => {}
      this.addTrack = () => {}
      this.addEventListener = () => {}
      this.getSenders = () => []
    }
  }
  globalThis.RTCPeerConnection = window.RTCPeerConnection

  // Un microphone existe : sans cela, le bouton vocal se masque lui-même et le
  // test ne pourrait pas vérifier qu'il s'affiche. Le flux rendu n'est jamais lu
  // par un humain ici, seulement mesuré.
  if (!Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices')) {
    Object.defineProperty(window.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          // Compté : un test doit pouvoir affirmer qu'aucune demande de micro
          // n'a été faite. Sans ce compteur, « aucun appel » resterait une
          // intention plutôt qu'un fait observé.
          permissions.getUserMedia += 1
          return new FakeMediaStream(new FakeTrack(new Float32Array(4096)))
        },
        enumerateDevices: async () => [],
      },
    })
  }

  // Node 22 expose son PROPRE `navigator` global, sans `mediaDevices` : il
  // masque celui de jsdom, et tout test de capacité navigateur conclurait à tort
  // que la voix n'est pas prise en charge. On expose donc celui de jsdom.
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: window.navigator,
      configurable: true,
      writable: true,
    })
  } catch {
    /* environnement qui protège `navigator` : le test le signalera */
  }

  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })

  globalThis.window = window
  globalThis.document = window.document
  globalThis.requestAnimationFrame = window.requestAnimationFrame
  globalThis.cancelAnimationFrame = window.cancelAnimationFrame
  globalThis.devicePixelRatio = 1
  globalThis.performance = fakePerformance
  // `window.performance` est en lecture seule dans jsdom : on la redéfinit.
  try {
    Object.defineProperty(window, 'performance', {
      value: fakePerformance,
      configurable: true,
      writable: true,
    })
  } catch {
    /* si jsdom la protège, globalThis.performance suffit au module testé */
  }

  const canvasElements = []

  /**
   * Faux contexte WebGL : il n'affiche rien, mais il ENREGISTRE chaque appel
   * de dessin et chaque valeur d'uniform. C'est ce qui permet de prouver que la
   * forme a bien reçu le niveau mesuré — sans quoi on testerait seulement que du
   * code s'exécute.
   */
  /**
   * Faux contexte WebGL — version STRICTE.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * POURQUOI STRICT, ET CE QUE CELA A COÛTÉ DE NE PAS L'ÊTRE
   *
   * La première version de ce faux contexte acceptait tout : `getAttribLocation`
   * renvoyait toujours 0 ou 1, `getUniformLocation` renvoyait le nom, et
   * `getError` n'existait même pas. Les 17 contrôles du visualiseur passaient
   * donc au vert sur un composant qui n'affichait RIEN en production, parce que
   * les emplacements y étaient lus après `linkProgram`.
   *
   * Ce faux contexte reproduit maintenant la règle réelle : avant la liaison,
   * les emplacements sont inconnus (-1 et null) ; après, ils sont valides. Et il
   * journalise les erreurs comme un vrai pilote. Un test peut donc affirmer que
   * l'ordre d'initialisation est correct — ce qu'aucun test ne faisait.
   */
  const createFakeGL = ({ strict = true } = {}) => {
    const calls = {
      drawArrays: [],
      drawElements: [],
      uniform1f: [],
      uniform3fv: [],
      clear: 0,
      errors: [],
      order: [],
    }
    let linked = false
    const locationCache = { attrib: new Map(), uniform: new Map() }

    const gl = {
      calls,
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      FLOAT: 7,
      POINTS: 8,
      LINES: 9,
      BLEND: 10,
      SRC_ALPHA: 11,
      ONE_MINUS_SRC_ALPHA: 12,
      COLOR_BUFFER_BIT: 13,
      DEPTH_BUFFER_BIT: 14,
      ELEMENT_ARRAY_BUFFER: 15,
      UNSIGNED_SHORT: 16,
      TRIANGLES: 17,
      VERSION: 18,
      INVALID_ENUM: 0x0500,
      INVALID_VALUE: 0x0501,
      INVALID_OPERATION: 0x0502,
      OUT_OF_MEMORY: 0x0505,
      INVALID_FRAMEBUFFER_OPERATION: 0x0506,
      createShader: () => ({ __shader: true }),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      getShaderInfoLog: () => '',
      deleteShader() {},
      createProgram: () => ({ __program: true }),
      attachShader() {},
      linkProgram() {
        linked = true
        calls.order.push('linkProgram')
      },
      getProgramParameter: () => true,
      getProgramInfoLog: () => '',
      useProgram() {},
      deleteProgram() {},
      createBuffer: () => ({}),
      bindBuffer() {},
      bufferData(_, data) {
        calls.lastBufferSize = data.length
      },
      deleteBuffer() {},
      // ── Emplacements : invalides AVANT liaison, comme un vrai pilote ──
      getAttribLocation(_, name) {
        calls.order.push(`getAttribLocation:${name}`)
        if (strict && !linked) return -1
        // `__unusedAttributes` reproduit le comportement du vrai compilateur :
        // un attribut déclaré mais jamais utilisé est absent du programme lié,
        // et son emplacement vaut -1. C'est exactement le défaut qui a rendu le
        // visualiseur invisible dans l'application.
        if ((globalThis.__fakeGlUnusedAttributes || []).includes(name)) return -1
        if (!locationCache.attrib.has(name)) locationCache.attrib.set(name, locationCache.attrib.size)
        return locationCache.attrib.get(name)
      },
      getUniformLocation(_, name) {
        calls.order.push(`getUniformLocation:${name}`)
        if (strict && !linked) return null
        if (!locationCache.uniform.has(name)) locationCache.uniform.set(name, name)
        return locationCache.uniform.get(name)
      },
      enableVertexAttribArray(index) {
        // Un index négatif est une erreur INVALID_VALUE côté WebGL, et c'est
        // exactement ce que produisait un emplacement lu trop tôt. On la signale
        // au lieu de l'ignorer en silence.
        if (strict && (!Number.isInteger(index) || index < 0)) {
          calls.errors.push('INVALID_VALUE(enableVertexAttribArray)')
        }
      },
      vertexAttribPointer(index) {
        if (strict && (!Number.isInteger(index) || index < 0)) {
          calls.errors.push('INVALID_VALUE(vertexAttribPointer)')
        }
      },
      enable() {},
      blendFunc() {},
      disable() {},
      clearColor(r = 0, g = 0, b = 0, a = 1) {
        calls.clearColor = [r, g, b, a]
      },
      clear() {
        calls.clear += 1
        // Les mesures de l'image sont relevées ici : chaque image commence par un
        // clear, donc `calls.frame` capture l'état de l'image précédente.
        calls.frame = { uniforms: { ...calls.currentUniforms } }
      },
      viewport() {},
      uniform1f(loc, value) {
        calls.currentUniforms = calls.currentUniforms || {}
        calls.currentUniforms[loc] = value
        // Le nom est conservé : les tests peuvent ainsi vérifier un uniforme
        // précis (uScale, uLevel) et pas seulement « un nombre a été transmis ».
        calls.uniform1f.push([loc, value])
      },
      uniform3fv(loc, value) {
        calls.currentUniforms = calls.currentUniforms || {}
        calls.currentUniforms[loc] = Array.from(value)
      },
      drawArrays(mode, first, count) {
        calls.drawArrays.push({
          mode,
          first,
          count,
          level: calls.currentUniforms?.uLevel ?? null,
          spin: calls.currentUniforms?.uSpin ?? null,
          seed: calls.currentUniforms?.uSeed ?? null,
          opacity: calls.currentUniforms?.uOpacity ?? null,
          pointSize: calls.currentUniforms?.uPointSize ?? null,
        })
      },
      drawElements(mode, count, type, offset) {
        calls.drawElements.push({
          mode,
          count,
          offset,
          level: calls.currentUniforms?.uLevel ?? null,
          opacity: calls.currentUniforms?.uOpacity ?? null,
          seed: calls.currentUniforms?.uSeed ?? null,
        })
      },
      getError() {
        const next = calls.errors.shift()
        return next ? this.INVALID_VALUE : 0
      },
      getExtension: () => ({ loseContext() {} }),
      getParameter: () => 4096,
    }
    // Sans ce `return`, `getContext` renvoyait `undefined` et le composant
    // prenait son repli : deux tests tombaient en « WebGL indisponible » alors
    // que le faux contexte, lui, était bien construit.
    return gl
  }

  // ── Vrai contexte Canvas 2D quand la bibliothèque est disponible ──
  //
  // Un test ne peut pas se contenter d'un objet qui accepte tous les appels :
  // c'est ce qui a laissé passer trois correctifs invisibles. Si
  // `@napi-rs/canvas` est installé, on renvoie un VRAI rasteriseur, et les
  // pixels peuvent être relus. Sinon, on garde un objet inerte.
  // Chargé de façon SYNCHRONE : `installFakeBrowser` n'est pas `async`, et un
  // `await` ici en ferait une fonction asynchrone — le harnais renverrait une
  // promesse et tous les tests existants tomberaient.
  let napiCanvas = null
  try {
    napiCanvas = requireFromHere('@napi-rs/canvas')
  } catch {
    napiCanvas = null
  }

  const originalGetContext = window.HTMLCanvasElement.prototype.getContext
  window.HTMLCanvasElement.prototype.getContext = function getContext(type, options) {
    if (type === '2d' && napiCanvas) {
      if (!this.__ctx2d) {
        this.__ctx2d = napiCanvas.createCanvas(
          Math.max(1, this.width || 300),
          Math.max(1, this.height || 150),
        )
        this.__ctx2d.getContext('2d')
      }
      // Le contexte est synchronisé avec la taille demandée par le composant :
      // `canvas.width = …` doit agrandir la vraie surface, comme au navigateur.
      const surface = this.__ctx2d
      const host = this
      const ctx = surface.getContext('2d')
      Object.defineProperty(host, 'width', {
        configurable: true,
        get: () => surface.width,
        set: (value) => {
          surface.width = Math.max(1, value)
        },
      })
      Object.defineProperty(host, 'height', {
        configurable: true,
        get: () => surface.height,
        set: (value) => {
          surface.height = Math.max(1, value)
        },
      })
      host.getImageData = (...args) => ctx.getImageData(...args)
      host.__surface = surface
      canvasElements.push(this)
      return ctx
    }
    if (type === 'webgl' || type === 'experimental-webgl') {
      if (!this.__gl) {
        this.__gl = createFakeGL()
        // Les options d'ouverture sont conservées : c'est par elles qu'on prouve
        // que le canvas est opaque (`alpha: false`) et cesse de laisser passer
        // le décor flou qui faisait « des lumières vertes et rouges ».
        this.__glOptions = options || null
        this.__glType = type
        canvasElements.push(this)
      }
      return this.__gl
    }
    return originalGetContext ? originalGetContext.call(this, type) : null
  }

  const rect = { width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0 }
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { ...rect, toJSON: () => rect }
  }

  /** Exécute une image d'animation, en avançant l'horloge de 16,7 ms. */
  const flushFrame = () => {
    clock.t += clock.step
    const pending = frames.splice(0, frames.length)
    for (const f of pending) f.cb(clock.t)
    return pending.length
  }

  /** Avance l'horloge sans exécuter d'image (simule un temps qui passe). */
  const advance = (ms) => {
    clock.t += ms
  }

  /** Exécute N images. */
  const flushFrames = (n = 1) => {
    for (let i = 0; i < n; i += 1) flushFrame()
  }

  const restore = () => {
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.requestAnimationFrame = previous.requestAnimationFrame
    globalThis.cancelAnimationFrame = previous.cancelAnimationFrame
    globalThis.performance = previous.performance
    globalThis.devicePixelRatio = previous.devicePixelRatio
    dom.window.close()
  }

  return {
    window,
    document: window.document,
    flushFrame,
    flushFrames,
    advance,
    clock,
    permissions,
    restore,
    canvases: canvasElements,
    FakeTrack,
    FakeMediaStream,
  }
}

/** Construit un signal sinusoïdal avec un RMS connu d'avance. */
export function tone({ amplitude, frequency = 220, seconds = 1, sampleRate = 48000 }) {
  const n = Math.floor(sampleRate * seconds)
  const samples = new Float32Array(n)
  for (let i = 0; i < n; i += 1) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate)
  }
  return samples
}
