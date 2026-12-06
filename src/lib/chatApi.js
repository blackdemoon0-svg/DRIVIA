// Contrat d'API chat identique à la production VEYVRO existante.
// POST /api/chat — SSE (text/event-stream), Authorization: Bearer <supabase token>.
// Corps : { messages, attachments?, task? }. Ne pas modifier ce contrat.

export class VeyvroApiError extends Error {
  constructor(status, message, code) {
    super(message)
    this.name = 'VeyvroApiError'
    this.status = status
    this.code = code ?? null
  }
}

// Parse un bloc SSE. Retourne true si le flux est terminé.
export function parseSseBlock(block, onDelta) {
  let event = 'message'
  const dataLines = []
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).trim()
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return false
  const data = dataLines.join('\n')
  if (data === '[DONE]') return true
  let payload
  try {
    payload = JSON.parse(data)
  } catch {
    throw new VeyvroApiError(502, 'The VEYVRO AI service returned an invalid stream.', 'provider_error')
  }
  if (event === 'error' || typeof payload.error === 'string') {
    const message =
      typeof payload.error === 'string' && payload.error.trim().length > 0
        ? payload.error
        : 'VEYVRO AI is temporarily unavailable.'
    const code = typeof payload.code === 'string' ? payload.code : 'provider_error'
    throw new VeyvroApiError(502, message, code)
  }
  const delta =
    typeof payload.delta === 'string' ? payload.delta : payload.choices?.[0]?.delta?.content
  if (typeof delta === 'string' && delta.length > 0) onDelta(delta)
  return event === 'done'
}

// Trim de l'historique comme en production : 24 derniers messages, 4000 car./message,
// 24 000 caractères au total.
export function trimHistory(messages) {
  const trimmed = messages
    .slice(-24)
    .map((m) => ({ ...m, content: m.content.trim().slice(0, 4000) }))
    .filter((m) => m.content.length > 0)
  let total = trimmed.reduce((acc, m) => acc + m.content.length, 0)
  while (trimmed.length > 1 && total > 24000) {
    total -= trimmed.shift()?.content.length ?? 0
  }
  return trimmed
}

function mapHttpError(payload, status) {
  const code = typeof payload?.code === 'string' ? payload.code : null
  const message = typeof payload?.error === 'string' ? payload.error : null
  if (code === 'auth_required' || status === 401)
    return new VeyvroApiError(401, 'Sign in to VEYVRO to use the chat.', 'auth_required')
  if (code === 'rate_day' || code === 'rate_minute' || status === 429)
    return new VeyvroApiError(
      429,
      message ?? 'Trop de requêtes en peu de temps. Patientez un instant avant de réessayer.',
      code ?? 'rate_limited'
    )
  return new VeyvroApiError(status, message ?? 'The VEYVRO AI service returned an error.', code)
}

// Stream la réponse IA. onDelta reçoit chaque fragment de texte.
export async function streamChat(messages, onDelta, options = {}) {
  const { signal, attachments, accessToken, task } = options
  const payloadMessages = trimHistory(messages)
  if (!accessToken)
    throw new VeyvroApiError(401, 'Sign in to VEYVRO to use the chat.', 'auth_required')

  let response
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messages: payloadMessages,
        ...(attachments?.length ? { attachments } : {}),
        ...(task ? { task } : {}),
      }),
      signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new VeyvroApiError(0, 'The VEYVRO AI service could not be reached.')
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw mapHttpError(payload, response.status)
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
    throw new VeyvroApiError(404, 'The /api/chat endpoint did not return a response stream.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  let received = false
  const emit = (delta) => {
    received = true
    onDelta(delta)
  }
  try {
    while (!done) {
      const { done: readerDone, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !readerDone })
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      let index = buffer.indexOf('\n\n')
      while (index !== -1) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        done = parseSseBlock(block, emit)
        if (done) break
        index = buffer.indexOf('\n\n')
      }
      if (readerDone) {
        if (!done && buffer.trim()) done = parseSseBlock(buffer, emit)
        break
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {})
    if (err instanceof VeyvroApiError || err?.name === 'AbortError') throw err
    throw new VeyvroApiError(0, 'The VEYVRO AI stream was interrupted.')
  } finally {
    reader.releaseLock()
  }
  if (!received)
    throw new VeyvroApiError(502, 'The VEYVRO AI service returned an empty response.', 'empty_response')
  if (!done)
    throw new VeyvroApiError(
      0,
      'La réponse IA a été interrompue avant la fin. / The VEYVRO AI stream ended before the response was complete.',
      'incomplete_stream'
    )
}

// Messages d'erreur utilisateur, alignés sur la production.
export function chatErrorMessage(error) {
  if (!(error instanceof VeyvroApiError)) return 'Une erreur est survenue. Réessayez dans un instant.'
  const code = error.code
  if (code === 'auth_required' || error.status === 401)
    return 'Connectez-vous à VEYVRO pour utiliser le chat.'
  if (code === 'rate_day')
    return "Vous avez atteint votre limite de messages pour aujourd'hui. Elle revient demain à minuit (UTC)."
  if (code === 'rate_minute' || error.status === 429)
    return 'Trop de requêtes en peu de temps. Patientez un instant avant de réessayer.'
  if (code === 'not_configured')
    // Panne serveur certaine : réessayer ne changera rien, le message ne doit pas
    // laisser croire à un incident passager ni au fait que l'utilisateur a mal agi.
    return "Le chat VEYVRO n'est pas encore activé sur le serveur (configuration incomplète). Aucune action de votre part n'est nécessaire : le reste du site reste utilisable."
  if (code === 'identity_unavailable')
    return 'Le service de compte VEYVRO est momentanément indisponible. Réessayez dans un instant.'
  if (code === 'provider_error' || error.status >= 500)
    return 'Le service IA est momentanément indisponible. Réessayez dans un instant.'
  return error.message || 'Une erreur est survenue. Réessayez dans un instant.'
}

// ---------------------------------------------------------------------------
// Voix Live (GPT-Live + WebRTC)
// ---------------------------------------------------------------------------
// La clé OpenAI ne quitte jamais le serveur : le navigateur envoie une offre SDP,
// le serveur l'échange contre une réponse SDP et ne renvoie que celle-ci.
// Ces fonctions sont ADDITIVES : streamChat, parseSseBlock et le contrat SSE du
// chat texte ne sont pas modifiés.

/** Erreur vocale, alignée sur VeyvroApiError pour un traitement uniforme. */
export class VoiceApiError extends Error {
  constructor(status, message, code, meta = {}) {
    super(message)
    this.name = 'VoiceApiError'
    this.status = status
    this.code = code ?? null
    this.rejectedParam = meta.rejectedParam ?? null
    this.retryAfterSeconds = meta.retryAfterSeconds ?? null
    this.limitMinutes = meta.limitMinutes ?? null
    this.remainingSeconds = meta.remainingSeconds ?? null
    // Étape de la négociation où l'offre a été refusée (`browser`, `api`,
    // `provider`) et identifiant de traçage : c'est ce qui permet de dire à
    // l'utilisateur OÙ le SDP a disparu, au lieu de le laisser deviner.
    this.problem = meta.problem ?? null
    this.stage = meta.stage ?? null
    this.trace = meta.trace ?? null
  }
}

async function voiceRequest(path, { method = 'GET', accessToken, body, signal } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`
  let response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw new VoiceApiError(0, 'Le service vocal est injoignable. / The voice service could not be reached.', 'network')
  }

  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new VoiceApiError(
      response.status,
      payload?.error ?? 'Le service vocal a renvoyé une erreur.',
      payload?.code ?? 'provider_error',
      {
        // Champ refusé par le fournisseur : il vient d'un en-tête, donc il
        // survit même quand le corps de la réponse est générique.
        rejectedParam: response.headers.get('x-voice-rejected-param') ?? null,
        // La trace survit même quand le corps est générique : elle est posée
        // en en-tête, et reprise du corps quand il la porte.
        problem: payload?.problem ?? null,
        stage: payload?.stage ?? response.headers.get('x-voice-stage') ?? null,
        trace: payload?.trace ?? response.headers.get('x-voice-trace') ?? null,
        retryAfterSeconds: Number(response.headers.get('retry-after') ?? payload?.retryAfterSeconds) || null,
        limitMinutes: payload?.limit ?? null,
        remainingSeconds: payload?.remainingSeconds ?? null,
      }
    )
  }
  return payload
}

/** Catalogue des voix + voix enregistrée sur le compte (catalogue public). */
export async function fetchVoiceProfiles(accessToken, options = {}) {
  return voiceRequest('/api/voice-profiles', { accessToken, signal: options.signal })
}

/** Enregistre la voix choisie sur le compte. */
export async function saveVoicePreference(accessToken, voiceId, options = {}) {
  return voiceRequest('/api/voice-profiles', {
    method: 'PUT',
    accessToken,
    body: { voice: voiceId },
    signal: options.signal,
  })
}

/**
 * Ouvre une session Live : renvoie { sessionId, sdp, voice, quota }.
 * `history` permet de reprendre le contexte de la conversation texte.
 */
export async function startVoiceSession({ sdp, voice, history, accessToken, signal, trace } = {}) {
  if (!accessToken) throw new VoiceApiError(401, 'Connectez-vous à VEYVRO pour utiliser la voix.', 'auth_required')
  return voiceRequest('/api/voice-session', {
    method: 'POST',
    accessToken,
    // `trace` est l'identifiant de la négociation, fabriqué par le navigateur.
    // Il ne porte aucune donnée personnelle et sert uniquement à recoller les
    // journaux des trois étapes d'une même requête.
    body: { sdp, voice, history: Array.isArray(history) ? history : undefined, trace },
    signal,
  })
}

/**
 * Ferme une session Live et règle sa durée côté serveur.
 *
 * `durationSeconds` n'est qu'une indication : le serveur facture la durée qu'il
 * a lui-même mesurée. Elle ne sert qu'au cas où le registre serveur a perdu la
 * session (autre instance), pour ne pas laisser la réservation à la charge de
 * l'utilisateur.
 */
export async function endVoiceSession({ sessionId, durationSeconds, accessToken, signal } = {}) {
  if (!accessToken) return null
  return voiceRequest('/api/voice-end', {
    method: 'POST',
    accessToken,
    body: { sessionId, durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : undefined },
    signal,
  })
}

/**
 * Battement de cœur d'une session vocale.
 *
 * Le serveur seul sait combien de temps il reste : il répond `stop: true` quand
 * la réservation est épuisée (PostgreSQL a alors déjà close et facturé la
 * session). `settled` indique qu'il ne faut PAS rappeler /api/voice-end.
 */
export async function heartbeatVoiceSession({ sessionId, accessToken, signal } = {}) {
  if (!accessToken) return null
  return voiceRequest('/api/voice-heartbeat', {
    method: 'POST',
    accessToken,
    body: { sessionId },
    signal,
  })
}

/** Message utilisateur pour une erreur vocale. */
export function voiceErrorMessage(error) {
  const code = error?.code ?? null
  if (code === 'auth_required' || error?.status === 401) return 'Connectez-vous à VEYVRO pour utiliser la voix.'
  // Le mode vocal est désormais ouvert à toutes les formules : ce refus ne décrit
  // plus une exclusivité tarifaire, seulement une formule sans droit vocal
  // exploitable (moins d'une minute par jour). Le message ne cite donc plus de
  // formules par leur nom — il en aurait nommé de trop.
  if (code === 'voice_not_in_plan')
    return "Votre formule n'inclut pas de conversation vocale."
  if (code === 'voice_minutes_exhausted')
    return `Vous avez atteint votre quota vocal du jour${error?.limitMinutes ? ` (${error.limitMinutes} min)` : ''}. Il revient à minuit UTC.`
  if (code === 'voice_unavailable')
    return "La conversation vocale n'est pas disponible pour ce compte pour le moment."
  if (code === 'identity_unavailable') return 'Le service de compte est momentanément indisponible. Réessayez.'
  if (code === 'invalid_offer') {
    // ── Nommer l'étape, plutôt que « réessayez » ────────────────────────────
    // Un refus d'offre a une cause précise et un endroit précis. Les taire
    // condamne l'utilisateur (et le mainteneur) à un second aller-retour.
    const stage = typeof error?.stage === 'string' ? error.stage : null
    const cause =
      error?.problem === 'incomplete' || error?.problem === 'timeout'
        ? 'le réseau n’a fourni aucune adresse audio'
        : error?.problem === 'malformed'
          ? 'l’offre audio était illisible'
          : error?.problem === 'empty' || error?.problem === 'missing'
            ? 'aucune offre audio n’a été produite'
            : 'la connexion audio n’a pas pu être préparée'
    const where = stage ? ` (étape ${stage})` : ''
    const trace = typeof error?.trace === 'string' ? ` — trace ${error.trace}` : ''
    return `La connexion audio n’a pas pu être préparée : ${cause}${where}. Réessayez.${trace}`
  }
  if (code === 'invalid_session') {
    // ── Ne JAMAIS remplacer un message détaillé par un renvoi ────────────────
    // Le serveur rédige déjà un message utile, qui nomme le champ refusé et
    // reprend le texte du fournisseur. Le client l'affichait comme « le détail
    // est dans la réponse du serveur » — une consigne que l'utilisateur ne peut
    // pas suivre, puisqu'il n'a pas accès à cette réponse. On préfère donc le
    // message du serveur dès qu'il existe.
    const fromServer = typeof error?.message === 'string' ? error.message.trim() : ''
    if (error?.rejectedParam) {
      return `Le fournisseur vocal a refusé la session (champ : ${error.rejectedParam}).`
    }
    if (fromServer && !/^Le service vocal a renvoyé une erreur\.?$/.test(fromServer)) {
      return fromServer
    }
    return 'Le fournisseur vocal a refusé la session, sans préciser le champ. Réessayez.'
  }
  // Causes de configuration : elles doivent être nommées, pas noyées dans un
  // « réessayez plus tard » que rien ne résoudra. Ce sont des défauts de
  // déploiement, pas des aléas réseau.
  if (code === 'missing_api_key')
    return "Le fournisseur vocal n'est pas configuré sur le serveur (VEYVRO_AI_API_KEY absente)."
  if (code === 'invalid_api_key')
    return 'Le fournisseur a rejeté la clé du serveur (VEYVRO_AI_API_KEY).'
  if (code === 'provider_misconfigured')
    return "L'adresse du fournisseur vocal est incorrecte : elle doit finir par /v1 (VEYVRO_AI_BASE_URL)."
  if (code === 'limiter_unavailable')
    return "Impossible de vérifier votre solde d'aperçus pour le moment. Réessayez dans un instant."
  if (code === 'preview_daily_limit')
    return 'Vous avez utilisé vos 40 aperçus du jour. Ils reviennent à minuit UTC.'
  if (code === 'insufficient_quota')
    return 'Le compte du fournisseur est à court de crédit ou sans facturation active.'
  return error?.message || 'La conversation vocale est momentanément indisponible.'
}

/**
 * Ouvre une session GPT-Live pour ENTENDRE une voix, pas pour lui parler.
 *
 * Le serveur négocie une vraie session avec le modèle et la voix de la
 * conversation : l'échantillon est donc exactement la voix qu'on choisit. Rien
 * n'est simulé, et aucun fichier audio n'est servi — voir `api/voice-preview.ts`.
 *
 * Pas de jeton requis : un aperçu doit fonctionner AVANT d'avoir une formule,
 * c'est précisément à ce moment qu'on choisit sa voix.
 */
export async function fetchVoicePreviewSdp(voiceId, sdp, options = {}) {
  return voiceRequest('/api/voice-preview', {
    method: 'POST',
    accessToken: options.accessToken ?? null,
    // `trace` recolle les journaux des trois étapes d'une même négociation.
    body: { voice: voiceId, sdp, trace: options.trace },
    signal: options.signal,
  })
}
