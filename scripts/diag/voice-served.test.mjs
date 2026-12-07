// Rend le VRAI VoiceLiveButton servi par le serveur dev, dans un faux navigateur.
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const React = require('react'); globalThis.React = React
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { installFakeBrowser } = await import('./fake-browser.mjs')
const TR = require('react-test-renderer')
const env = installFakeBrowser()

let ok = 0, ko = 0
const check = (cond, label) => { if (cond) { ok++; console.log('PASS  ' + label) } else { ko++; console.log('FAIL  ' + label) } }

// Récupère le module TEL QUE SERVI par Vite (transformé), et évalue ses imports
// via un chargeur minimal : on vérifie surtout que le serveur le compile.
const res = await fetch('http://localhost:5173/src/components/VoiceLiveButton.jsx', { headers: { Host: 'test.e2b.app' } })
const code = await res.text()
check(res.status === 200, `VoiceLiveButton servi (HTTP ${res.status})`)
check(code.includes('VoiceStage'), 'le serveur inclut l’import du panneau')
check(!code.includes('TypeError'), 'aucune erreur dans le module servi')

// Le CSS servi doit contenir nos règles
const css = await (await fetch('http://localhost:5173/src/styles/noel.css', { headers: { Host: 'test.e2b.app' } })).text()
check(css.includes('.vl-stage'), 'styles du panneau servis')
check(css.includes('prefers-reduced-motion'), 'mouvement réduit respecté')
check(!/\.vl-stage [^}]*purple/.test(css), 'aucun violet dans les styles du panneau')

// Rendu du vrai composant (import direct, même code que le bundle)
try {
  const { default: Button } = await import('../../src/components/VoiceLiveButton.jsx')
  let r
  await TR.act(async () => { r = TR.create(React.createElement(Button, { accessToken: 'jeton-de-test', enabled: true }), { createNodeMock: (e) => e.type === 'canvas' ? env.document.createElement('canvas') : null }) })
  await new Promise((z) => setTimeout(z, 80))
  const json = JSON.stringify(r.toJSON())
  check(json.length > 100, 'le bouton vocal se rend sans erreur')
  check(r.toJSON() !== null, 'un élément est rendu (pas d’écran vide)')
  await TR.act(async () => r.unmount())
} catch (e) {
  ko++
  console.log('FAIL  rendu du bouton vocal : ' + e.message.split('\n')[0])
}
env.restore()
console.log(`\n${ok} réussis, ${ko} échoués`)
process.exit(ko ? 1 : 0)
