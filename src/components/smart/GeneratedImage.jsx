import { memo, useState, useEffect, useCallback, useRef } from 'react'
import { generateImage, imageFence, isLegacyImageUrl } from '../../lib/smart/imageService'
import { nextSeed } from '../../lib/smart/imageIntent'
import { useScene } from '../../lib/scene'
import { ZoomIcon, DownloadIcon, RefreshIcon, CloseIcon, AlertIcon, ImageIcon } from '../Icons'

// Rendu d'une image générée par IA.
// États : génération en cours (squelette), image prête (zoom, téléchargement,
// régénération), erreur (message + nouvel essai). Le contenu persisté est le
// bloc ```veyvro-image ; les actions mettent à jour le message via onUpdate.

function Lightbox({ src, alt, onClose }) {
  const [zoomed, setZoomed] = useState(false)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose() }
    }
    // Capture : l'événement est traité avant les raccourcis globaux de l'app.
    window.addEventListener('keydown', onKey, true)
    // Mémorise l'état précédent plutôt que de forcer '' (le body peut avoir
    // un overflow légitime posé par l'application).
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = previous
    }
  }, [onClose])

  return (
    <div className="sr-lightbox" role="dialog" aria-modal="true" aria-label="Image en plein écran" onClick={onClose}>
      <button type="button" className="sr-lightbox-close" onClick={onClose} aria-label="Fermer">
        <CloseIcon size={20} />
      </button>
      <img
        src={src}
        alt={alt}
        className={zoomed ? 'is-zoomed' : ''}
        onClick={(e) => { e.stopPropagation(); setZoomed((z) => !z) }}
      />
      <span className="sr-lightbox-hint">Cliquez l'image pour zoomer · Échap pour fermer</span>
    </div>
  )
}

export default memo(function GeneratedImage({ data, onUpdate }) {
  const { reducedMotion } = useScene()
  // L'URL affichée vient du contenu persisté, jamais d'un état local : une
  // conversation rechargée retrouve donc son image sans re-génération, et un
  // lien signé rafraîchi par /api/image-file la ressuscite sans dépense.
  const [renewedUrl, setRenewedUrl] = useState(null)
  const [urlRetried, setUrlRetried] = useState(false)
  const sourceUrl = renewedUrl ?? data.url ?? null
  // Une image produite par l'ancien système (proxy supprimé) ne répondra plus.
  const legacy = data.status === 'ready' && isLegacyImageUrl(data.url)
  const [imgLoaded, setImgLoaded] = useState(false)
  const [imgError, setImgError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [slowHint, setSlowHint] = useState(false)
  const [localError, setLocalError] = useState(null)
  const [lightbox, setLightbox] = useState(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Au-delà de 20 s, on explique pourquoi l'attente se prolonge : une image
  // détaillée prend légitimement une à deux minutes, ce n'est pas une panne.
  useEffect(() => {
    const pending = (busy || data.status === 'pending')
    if (!pending) { setSlowHint(false); return undefined }
    const timer = setTimeout(() => setSlowHint(true), 20000)
    return () => clearTimeout(timer)
  }, [busy, data.status])

  useEffect(() => {
    setRenewedUrl(null)
    setUrlRetried(false)
    setImgLoaded(false)
    setImgError(false)
    setLocalError(null)
  }, [data.url, data.seed])

  // Régénération non destructive : l'image affichée reste visible pendant la
  // nouvelle génération. On ne remplace le contenu persisté qu'une fois la
  // nouvelle image prête (ou si l'échec laisse la place vide).
  const runGeneration = useCallback(
    async (request, { regenerate = false } = {}) => {
      if (busy) return
      setBusy(true)
      setLocalError(null)
      try {
        const result = await generateImage(request, {
          // Une régénération réutilise la demande d'origine : la génération a
          // lieu et le budget plateforme est engagé, mais le quota de
          // l'utilisateur n'est pas débité une seconde fois.
          ...(regenerate && data.requestId ? { requestId: data.requestId, regenerate: true } : {}),
        })
        if (!mounted.current) return
        setRenewedUrl(null)
        setImgLoaded(false)
        setImgError(false)
        onUpdate?.(
          imageFence({
            status: 'ready',
            ...result,
            url: result.remoteUrl,
            requestId: result.requestId ?? data.requestId,
          }),
        )
      } catch (err) {
        if (!mounted.current) return
        const message = err?.message ?? 'La génération a échoué.'
        setLocalError(message)
        // Si une image valide est déjà affichée, on la conserve et l'erreur
        // reste locale (pas de perte du résultat précédent).
        if (!sourceUrl) {
          onUpdate?.(imageFence({ status: 'error', ...request, message }))
        }
      } finally {
        if (mounted.current) setBusy(false)
      }
    },
    [busy, onUpdate, sourceUrl]
  )

  // Un bloc « pending » rechargé (fermeture pendant la génération) relance
  // automatiquement la génération : le bloc est auto-réparant.
  useEffect(() => {
    if (data.status === 'pending') {
      runGeneration({ prompt: data.prompt, seed: data.seed, width: data.width, height: data.height, model: data.model })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.status, data.seed])

  const regenerate = useCallback(() => {
    runGeneration(
      { prompt: data.prompt, seed: nextSeed(), width: data.width, height: data.height, model: data.model },
      { regenerate: true },
    )
  }, [data, runGeneration])

  const download = useCallback(async () => {
    try {
      const res = await fetch(sourceUrl)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `veyvro-image-${data.jobId ?? data.seed}.webp`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    } catch {
      window.open(sourceUrl, '_blank', 'noopener')
    }
  }, [sourceUrl, data])

  const status = data.status === 'pending' ? 'pending' : data.status
  const errorMessage = localError ?? data.message

  if (status === 'pending') {
    return (
      <figure className="sr-image is-pending">
        <div className={`sr-image-skeleton${reducedMotion ? ' is-static' : ''}`} aria-hidden="true">
          <ImageIcon size={28} />
        </div>
        <figcaption className="sr-image-caption">
          <span className="sr-image-status">
            {slowHint
              ? 'Génération en cours — une image détaillée peut prendre jusqu\'à deux minutes…'
              : "Génération de l'image en cours…"}
          </span>
          <span className="sr-image-prompt">« {data.prompt} »</span>
        </figcaption>
      </figure>
    )
  }

  // Image produite par l'ancien système : le proxy qui la servait a été
  // retiré, et la génération ne se rabat volontairement sur rien. On le dit
  // clairement, et « Régénérer » reste actif.
  if (legacy && !renewedUrl) {
    return (
      <figure className="sr-image is-error">
        <div className="sr-image-errorbox" role="status">
          <ImageIcon size={18} />
          <div>
            <strong>Image de l'ancien système</strong>
            <p>Cette image provenait de la génération précédente et n'est plus disponible. Régénérez-la pour la retrouver.</p>
          </div>
          <button type="button" className="sr-image-action" onClick={regenerate} disabled={busy}>
            <RefreshIcon size={14} /> {busy ? 'Génération…' : 'Régénérer'}
          </button>
        </div>
        <figcaption className="sr-image-caption">
          <span className="sr-image-prompt">« {data.prompt} »</span>
        </figcaption>
      </figure>
    )
  }

  if (status === 'error' || imgError) {
    return (
      <figure className="sr-image is-error">
        <div className="sr-image-errorbox" role="alert">
          <AlertIcon size={18} />
          <div>
            <strong>Image non générée</strong>
            <p>{errorMessage ?? 'Le service de génération est momentanément indisponible.'}</p>
          </div>
          <button
            type="button"
            className="sr-image-action"
            onClick={() =>
              // « Réessayer » après un échec est une reprise de la MÊME
              // demande : le crédit a été rendu, il ne doit pas être débité
              // deux fois pour une seule image obtenue.
              runGeneration(
                { prompt: data.prompt, seed: data.seed, width: data.width, height: data.height, model: data.model },
                { regenerate: true },
              )
            }
          >
            <RefreshIcon size={14} /> Réessayer
          </button>
        </div>
        <figcaption className="sr-image-caption">
          <span className="sr-image-prompt">« {data.prompt} »</span>
        </figcaption>
      </figure>
    )
  }

  return (
    <figure className="sr-image">
      <div className={`sr-image-frame${busy ? ' is-refreshing' : ''}`}>
        {busy && (
          <div className="sr-image-refreshing" role="status">
            <span className="sr-image-status">Nouvelle génération…</span>
          </div>
        )}
        {!imgLoaded && (
          <div className={`sr-image-skeleton${reducedMotion ? ' is-static' : ''}`} aria-hidden="true">
            <ImageIcon size={28} />
          </div>
        )}
        <img
          src={sourceUrl}
          alt={`Image générée : ${data.prompt}`}
          loading="lazy"
          className={imgLoaded ? 'is-loaded' : ''}
          onLoad={() => setImgLoaded(true)}
          onError={() => {
            // Un lien signé expire. On tente UNE fois de le renouveler via le
            // serveur, qui vérifie la propriété puis re-signe — sans régénérer
            // et donc sans dépense. Au-delà, l'image est réellement perdue.
            if (!urlRetried && data.jobId) {
              setUrlRetried(true)
              setRenewedUrl(`/api/image-file?job=${data.jobId}&t=${Date.now()}`)
              return
            }
            setImgError(true)
          }}
        />
        <button type="button" className="sr-image-zoom" onClick={() => setLightbox(true)} aria-label="Agrandir l'image">
          <ZoomIcon size={16} />
        </button>
      </div>
      <figcaption className="sr-image-caption">
        <span className="sr-image-prompt">« {data.prompt} »</span>
        <span className="sr-image-actions">
          <button type="button" className="sr-image-action" onClick={download}>
            <DownloadIcon size={13} /> Télécharger
          </button>
          <button type="button" className="sr-image-action" onClick={regenerate} disabled={busy}>
            <RefreshIcon size={13} /> {busy ? 'Génération…' : 'Régénérer'}
          </button>
        </span>
      </figcaption>
      {localError && (
        <div className="sr-image-notice" role="status">
          <AlertIcon size={13} /> {localError} — image précédente conservée.
        </div>
      )}
      {lightbox && <Lightbox src={sourceUrl} alt={`Image générée : ${data.prompt}`} onClose={() => setLightbox(false)} />}
    </figure>
  )
})
