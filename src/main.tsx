// Point d'entrée VEYVRO.
// Les composants de l'application sont écrits en JSX (sans types) : on déclare
// explicitement leur signature ici pour que `tsc --noEmit` (script typecheck)
// reste vert, sans renommer les fichiers ni affaiblir `strict`.
import React from 'react'
import { createRoot } from 'react-dom/client'
import { Analytics } from '@vercel/analytics/react'

// @ts-expect-error — composants JSX non typés (App.jsx, lib/auth.jsx, lib/scene.jsx)
import App from './App'
// @ts-expect-error — AuthProvider est un composant JSX non typé
import { AuthProvider } from './lib/auth'
// @ts-expect-error — SceneProvider est un composant JSX non typé
import { SceneProvider } from './lib/scene'
import './index.css'
import './styles/smart.css'
import './styles/avatar.css'
// Édition Spéciale Noël — couche de direction artistique.
// Chargée EN DERNIER : elle surcharge les trois feuilles ci-dessus sans en
// supprimer aucune règle. La retirer suffit à revenir à l'identité précédente.
import './styles/noel.css'

const container = document.getElementById('root')
if (!container) throw new Error('Élément #root introuvable dans index.html')

createRoot(container).render(
  <React.StrictMode>
    <AuthProvider>
      <SceneProvider>
        <App />
      </SceneProvider>
    </AuthProvider>
    <Analytics />
  </React.StrictMode>
)

// ── Signal de démarrage ──
//
// L'écran de chargement écrit dans index.html attend cet attribut pour
// disparaître. Il est posé dans le callback de rendu, donc APRÈS que React a
// réellement inséré l'interface : si le montage échoue, l'écran de chargement
// reste et son filet de sécurité affiche la panne au bout de 4 secondes, au
// lieu de laisser l'utilisateur devant une page qui tourne dans le vide.
//
// Le signal n'utilise PAS `requestAnimationFrame` : cette fonction est suspendue
// dans un onglet en arrière-plan, et l'écran de chargement ne disparaîtrait
// jamais si l'utilisateur ouvrait le site dans un onglet non actif. `setTimeout`
// s'exécute, lui, même quand la page n'est pas visible.
function signalAppReady() {
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-app-ready', 'true')
  }
}
if (typeof requestAnimationFrame === 'function') {
  setTimeout(signalAppReady, 0)
} else {
  setTimeout(signalAppReady, 0)
}
