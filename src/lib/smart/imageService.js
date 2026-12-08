// Service de génération d'images — appel du backend VEYVRO, OpenAI uniquement.
//
// ─────────────────────────────────────────────────────────────────────────────
//  CE QUI A CHANGÉ, ET POURQUOI
// ─────────────────────────────────────────────────────────────────────────────
// Ce module appelait auparavant un fournisseur d'images externe en direct, avec
// une file d'attente et un repli automatique. Ce fournisseur a été retiré
// entièrement : aucun repli, aucun proxy, aucune reprise. Le fournisseur
// retenu est unique, et il est appelé par le serveur — jamais par le navigateur.
//
// Conséquence assumée : un échec est un échec. Le job est clos côté serveur,
// le crédit rendu, et l'interface propose « Réessayer ». Rien ne se rabat.
//
// Le champ `seed` reste accepté et persisté : d'anciennes conversations le
// contiennent, et les rendre illisibles serait une régression. Il n'est
// simplement plus transmis au fournisseur, qui n'en a pas l'usage.
//
// Aucune clé n'est exposée ici : le navigateur n'envoie que son jeton de
// session, et le serveur détient la clé du projet d'images.

import { nextSeed } from './imageIntent'

export class ImageServiceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ImageServiceError'
    this.code = code
  }
}

const MAX_PROMPT = 500

/** Durée au-delà de laquelle on suggère à l'utilisateur que c'est normal. */
const SLOW_NOTICE_MS = 20000

/** Cadence d'interrogation de l'état du job. */
const POLL_INTERVAL_MS = 2500

/** Au-delà, on cesse d'attendre et on rend la main à l'interface. */
const POLL_DEADLINE_MS = 290000

export function validateImageRequest(request) {
  const prompt = String(request?.prompt ?? '').trim()
  if (!prompt) throw new ImageServiceError('INVALID_PROMPT', "Le prompt de l'image est vide.")
  if (prompt.length > MAX_PROMPT) throw new ImageServiceError('INVALID_PROMPT', 'Le prompt est trop long (500 caractères maximum).')
  const width = Number(request?.width) || 1024
  const height = Number(request?.height) || 1024
  if (width < 256 || width > 2048 || height < 256 || height > 2048) {
    throw new ImageServiceError('INVALID_PROMPT', 'Les dimensions demandées ne sont pas prises en charge.')
  }
  return {
    prompt: prompt.replace(/[\u0000-\u001f\u007f]/g, ' '),
    width,
    height,
    // Conservé pour la persistance et la compatibilité des anciens blocs.
    seed: Number.isFinite(Number(request?.seed)) ? Math.abs(Math.trunc(Number(request.seed))) % 1000000 : nextSeed(),
  }
}

/** Identifiant stable pour une demande : c'est lui qui rend un double-clic inoffensif. */
function requestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // Repli local : un identifiant qui reste un UUID v4 valide, sans dépendance.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function authHeaders(getToken) {
  const headers = { 'Content-Type': 'application/json' }
  const token = typeof getToken === 'function' ? getToken() : null
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

/** Traduit un refus HTTP en message utilisable. */
async function failure(response) {
  const data = await response.json().catch(() => null)
  const code = data?.error ?? null

  if (response.status === 404) {
    throw new ImageServiceError('NOT_CONFIGURED', "La génération d'images n'est pas encore activée.")
  }
  if (response.status === 401) {
    throw new ImageServiceError('AUTH_REQUIRED', 'Connectez-vous pour générer une image.')
  }
  if (response.status === 403) {
    throw new ImageServiceError('PLAN_REQUIRED', "La génération d'images n'est pas incluse dans votre formule.")
  }
  if (response.status === 410) {
    throw new ImageServiceError('IMAGE_EXPIRED', data?.message ?? 'Cette image a été supprimée après 90 jours de conservation.')
  }
  if (response.status === 429) {
    const err = new ImageServiceError('RATE_LIMITED', data?.message ?? 'Quota atteint. Réessayez plus tard.')
    err.quota = data?.quota ?? null
    throw err
  }
  if (response.status === 503) {
    throw new ImageServiceError(
      code === 'platform_budget' ? 'BUDGET_REACHED' : 'UNAVAILABLE',
      data?.message ?? 'Le service de génération est momentanément indisponible.',
    )
  }
  throw new ImageServiceError('PROVIDER_ERROR', data?.message ?? `Le service a répondu ${response.status}.`)
}

/**
 * Crée le job, puis suit son état jusqu'à ce qu'il soit prêt ou en échec.
 *
 * Deux temps parce qu'une génération dure 30 à 120 secondes : garder une
 * requête ouverte jusque-là exposerait à tous les timeouts de proxy. Le job
 * survit à la fermeture de l'onglet, et le suivi n'est qu'une lecture.
 */
async function createAndFollow(request, { signal, getToken, onSlow } = {}) {
  const headers = authHeaders(getToken)

  let response
  try {
    response = await fetch('/api/image', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        prompt: request.prompt,
        width: request.width,
        height: request.height,
        requestId: request.requestId,
        // Une régénération réutilise l'identifiant d'origine : la génération
        // a bien lieu et le budget plateforme est engagé, mais le quota de
        // l'utilisateur n'est pas imputé deux fois.
        regenerate: Boolean(request.regenerate),
      }),
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new ImageServiceError('NETWORK', "Impossible de joindre VEYVRO. Vérifiez votre connexion.")
  }

  if (!response.ok) await failure(response)

  const created = await response.json().catch(() => null)
  const jobId = created?.jobId
  if (!jobId) throw new ImageServiceError('PROVIDER_ERROR', "Le serveur n'a pas renvoyé de tâche.")

  const slowTimer = setTimeout(() => onSlow?.(), SLOW_NOTICE_MS)
  const deadline = Date.now() + POLL_DEADLINE_MS

  try {
    // Exécution. Elle peut rendre la main en 202 (bail déjà pris) ou 200.
    const run = await fetch('/api/image-run', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({ jobId }),
    })
    if (!run.ok) await failure(run)
    const first = await run.json().catch(() => null)
    if (first?.status === 'ready' && first.url) return finish(first)
    if (first?.status === 'failed') throw stepFailure(first)

    // Suivi : tant que le job n'est pas tranché, on interroge l'état.
    while (Date.now() < deadline) {
      await wait(POLL_INTERVAL_MS, signal)
      const poll = await fetch(`/api/image-status?job=${encodeURIComponent(jobId)}`, {
        headers: { Authorization: headers.Authorization ?? '' },
        signal,
      })
      if (poll.ok) {
        const state = await poll.json().catch(() => null)
        if (state?.status === 'ready' && state.url) return finish(state)
        if (state?.status === 'failed') throw stepFailure(state)
        continue
      }
      if (poll.status !== 202 && poll.status !== 429) await failure(poll)
    }

    throw new ImageServiceError('TIMEOUT', "La génération prend plus de temps que prévu. L'image apparaîtra dans la conversation dès qu'elle sera prête.")
  } finally {
    clearTimeout(slowTimer)
  }

  function finish(state) {
    return {
      url: state.url,
      remoteUrl: state.url,
      jobId,
      requestId: request.requestId,
      prompt: request.prompt,
      seed: request.seed,
      width: request.width,
      height: request.height,
      model: state.model ?? null,
      quality: state.quality ?? null,
      provider: 'openai',
    }
  }

  function stepFailure(state) {
    const code = state.code ?? 'failed'
    const messages = {
      moderation_blocked: 'Cette demande a été refusée par les règles de contenu. Reformulez-la.',
      image_budget_exhausted: 'Le budget de génération est atteint. Réessayez plus tard.',
      organization_budget_exhausted: 'Le service de génération est suspendu. Réessayez plus tard.',
      rate_limited: 'Trop de demandes. Réessayez dans quelques secondes.',
      model_unavailable: "Le modèle d'image n'est pas disponible.",
      provider_unreachable: 'Le service de génération est injoignable. Réessayez.',
      storage_upload_failed: "L'image a été générée mais n'a pas pu être conservée.",
    }
    return new ImageServiceError(
      code === 'moderation_blocked' ? 'CONTENT_REJECTED' : 'GENERATION_FAILED',
      state.message ?? messages[code] ?? 'La génération a échoué.',
    )
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener?.(
      'abort',
      () => {
        clearTimeout(timer)
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      },
      { once: true },
    )
  })
}

// Générations en cours, dédupliquées par demande (StrictMode, re-rendus…).
// Le second appel réutilise le premier job : sans cela, un re-rendu créerait
// une génération de plus — et une dépense de plus.
const inflight = new Map()

export async function generateImage(rawRequest, options = {}) {
  const request = {
    ...validateImageRequest(rawRequest),
    // Fourni par l'appelant pour une régénération, neuf sinon.
    requestId: typeof options.requestId === 'string' && options.requestId ? options.requestId : requestId(),
    regenerate: options.regenerate === true,
  }
  const key = `${request.prompt}|${request.width}x${request.height}|${request.seed}|${request.requestId}`
  if (inflight.has(key)) return inflight.get(key)

  const task = createAndFollow(request, options)
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

// --- Format de persistance : bloc ```veyvro-image dans le contenu. ---------
export function imageFence({ status, prompt, seed, width, height, model, url, message, jobId, requestId }) {
  const data = { status, prompt, seed, width, height, model }
  if (url) data.url = url
  if (message) data.message = message
  if (jobId) data.jobId = jobId
  if (requestId) data.requestId = requestId
  return `\`\`\`veyvro-image\n${JSON.stringify(data)}\n\`\`\``
}

// Validation stricte d'un bloc image (utilisée par le parser).
export function validateImageBlock(raw) {
  let data = raw
  if (typeof raw === 'string') {
    if (raw.length > 4000) return null
    try { data = JSON.parse(raw) } catch { return null }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (!['pending', 'ready', 'error'].includes(data.status)) return null
  const prompt = typeof data.prompt === 'string' ? data.prompt.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_PROMPT) : ''
  if (!prompt) return null
  const seed = Number.isFinite(Number(data.seed)) ? Math.abs(Math.trunc(Number(data.seed))) % 1000000 : 0
  const width = [576, 1024].includes(Number(data.width)) ? Number(data.width) : 1024
  const height = [576, 1024].includes(Number(data.height)) ? Number(data.height) : 1024
  const model = typeof data.model === 'string' ? data.model.slice(0, 40) : ''
  const out = { status: data.status, prompt, seed, width, height, model }
  if (typeof data.jobId === 'string' && /^[0-9a-f-]{36}$/i.test(data.jobId)) out.jobId = data.jobId
  if (typeof data.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(data.requestId)) out.requestId = data.requestId
  if (data.status === 'ready') {
    // Une seule forme acceptée : https absolu. Les anciens blocs portaient un
    // chemin /img-gen/… ; `/api/image-file` les remplace, et un chemin relatif
    // n'est plus produit.
    const url = data.url
    const validHttps = typeof url === 'string' && /^https:\/\//.test(url) && url.length <= 2000
    const validApi = typeof url === 'string' && /^\/api\/image-file\?job=[0-9a-f-]{36}$/i.test(url)
    if (!validHttps && !validApi) return null
    out.url = url
  }
  if (data.status === 'error') {
    out.message = typeof data.message === 'string' ? data.message.slice(0, 300) : 'La génération a échoué.'
  }
  return out
}

/**
 * Une URL d'image de l'ancien système : elle ne répondra plus. L'interface
 * doit le dire clairement plutôt que d'afficher une image cassée.
 */
export function isLegacyImageUrl(url) {
  if (typeof url !== 'string') return false
  // Les images de l'ancien système passaient par le proxy same-origin
  // `/img-gen/…`. Ce préfixe suffit à les reconnaître : les nouvelles URL sont
  // soit absolues vers le stockage, soit `/api/image-file`. Aucun nom de
  // fournisseur n'est donc nécessaire ici — et le bundle n'en contient plus.
  return /^\/img-gen\//.test(url)
}

// Nettoie l'historique envoyé au modèle : les blocs image deviennent une
// mention textuelle, pour ne pas polluer le contexte de conversation.
export function sanitizeHistoryForApi(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map((m) => {
    if (m?.role !== 'assistant' || typeof m.content !== 'string' || !m.content.includes('veyvro-image')) return m
    const content = m.content.replace(/```veyvro-image\n[\s\S]*?```/g, (block) => {
      try {
        const data = JSON.parse(block.replace(/```veyvro-image\n|```/g, ''))
        return `[Image générée : ${data.prompt ?? 'image'}]`
      } catch {
        return '[Image générée]'
      }
    })
    return { ...m, content }
  })
}
