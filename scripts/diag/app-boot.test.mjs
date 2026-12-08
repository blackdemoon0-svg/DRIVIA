/**
 * Démarrage réel de l'application.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LE DÉFAUT QUE CE FICHIER EXISTE POUR EMPÊCHER
 *
 * L'application entière ne montait pas : le navigateur n'affichait que le fond
 * décoratif du `body`, vert en haut et rouge en bas. Aucune interface — ni barre
 * latérale, ni conversation, ni bouton.
 *
 * La cause : `requireSignIn` listait `navigate` dans ses dépendances alors que
 * `navigate` était déclaré TRENTE LIGNES PLUS BAS. `const` est soumis à la zone
 * morte temporelle, donc l'évaluation de `[navigate]` levait
 * « Cannot access 'F' before initialization » au premier rendu, et React
 * abandonnait le montage.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI AUCUN TEST EXISTANT NE L'ATTAQUAIT
 *
 * Les suites testaient des composants importés UN PAR UN. Elles ne démarraient
 * jamais l'application assemblée : les imports sont liés statiquement, donc un
 * ordre de déclaration fautif dans `App.jsx` ne se manifeste qu'à l'exécution du
 * bundle. Ici, on exécute le bundle de production dans un DOM et on exige que
 * l'interface apparaisse.
 *
 * Ce n'est pas un navigateur : la composition CSS n'est pas simulée. Mais
 * « l'application monte-t-elle et rend-elle du contenu ? » reçoit une réponse.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import assert from 'node:assert'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

let checks = 0
const pass = (label) => {
  checks += 1
  console.log(`PASS  ${label}`)
}

const { installFakeBrowser } = await import('./fake-browser.mjs')

// ===========================================================================
// 1. Le bundle construit contient bien l'application
// ===========================================================================
const html = readFileSync(new URL('../../dist/index.html', import.meta.url), 'utf8')

// Le HTML doit rester PETIT : c'est lui qui s'affiche en premier. Quand tout le
// JavaScript y était inliné, il pesait 3 Mo et le navigateur ne pouvait rien
// peindre avant de l'avoir analysé — la page paraissait bloquée. Ce plafond
// empêche un retour discret à ce comportement.
assert.ok(
  html.length < 200_000,
  `le HTML déployé reste léger (${(html.length / 1024).toFixed(1)} Ko, plafond 195 Ko)`,
)
pass(`HTML déployé léger : ${(html.length / 1024).toFixed(1)} Ko`)

// On localise le script d'entrée : inliné (ancien mode) ou externe (mode
// découpé). Les deux sont acceptés, mais le code doit être complet.
const inlineMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)
let bundle
if (inlineMatch && inlineMatch[1].trim().length > 1000) {
  bundle = inlineMatch[1]
} else {
  const srcMatch = html.match(/<script[^>]+src="([^"]*\/assets\/[^"]+\.js)"/)
  assert.ok(srcMatch, "le HTML référence le script d'entrée de l'application")
  const rel = srcMatch[1].replace(/^\//, '')
  bundle = readFileSync(new URL(`../../dist/${rel}`, import.meta.url), 'utf8')
  pass(`script d'entrée lu : ${rel}`)
}
assert.ok(bundle.length > 100000, `le bundle est complet (${(bundle.length / 1024).toFixed(0)} Ko)`)
pass(`bundle lu : ${(bundle.length / 1024).toFixed(0)} Ko`)

// ===========================================================================
// 2. Aucune variable utilisée dans un tableau de dépendances avant sa déclaration
// ===========================================================================
//
// Contrôle statique du motif exact qui a causé la panne. Il porte sur le source,
// donc il attrape la faute avant même la construction du bundle.
{
  const source = readFileSync(new URL('../../src/App.jsx', import.meta.url), 'utf8')

  // Position de chaque `const nom =` de premier niveau.
  const declarations = new Map()
  for (const match of source.matchAll(/^ {2}const (\w+) =/gm)) {
    declarations.set(match[1], match.index)
  }

  const problemes = []
  // Chaque `useCallback`/`useMemo` : sa position et son tableau de dépendances.
  for (const match of source.matchAll(/use(?:Callback|Memo)\(/g)) {
    const debut = match.index
    // Le tableau de dépendances est la dernière liste `[ … ]` avant `)\n`.
    const apres = source.slice(debut, debut + 4000)
    const depsMatch = apres.match(/\n\s{4}\[([^\]]*)\],?\s*\n\s*\)/)
    if (!depsMatch) continue
    for (const dep of depsMatch[1].split(',').map((d) => d.trim()).filter(Boolean)) {
      if (!/^[a-zA-Z_$][\w$]*$/.test(dep)) continue
      const position = declarations.get(dep)
      // Une dépendance doit être déclarée AVANT le hook qui la liste.
      if (position !== undefined && position > debut) {
        problemes.push(`${dep} (déclaré à ${position}, utilisé à ${debut})`)
      }
    }
  }

  assert.deepEqual(
    problemes,
    [],
    `dépendance(s) utilisée(s) avant déclaration — provoque « Cannot access before initialization » et empêche l'application de monter : ${problemes.join(', ')}`,
  )
  pass('aucune dépendance de hook utilisée avant sa déclaration dans App.jsx')
}

// ===========================================================================
// 3. Le bundle démarre et rend l'interface
// ===========================================================================
{
  const env = installFakeBrowser()
  const erreurs = []
  const trueConsoleError = console.error
  console.error = (...args) => erreurs.push(args.map(String).join(' '))
  const vraiConsoleWarn = console.warn
  console.warn = () => {}

  const w = env.window
  // Quelques API que jsdom n'implémente pas et dont le bundle se sert.
  w.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return [] } }
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  globalThis.MutationObserver = w.MutationObserver
  globalThis.window = w
  globalThis.document = env.document

  env.document.documentElement.innerHTML = '<head></head><body><div id="root"></div></body>'

  // Écrit dans dist/assets/ : le bundle découpé importe ses voisins en relatif.
  const bundlePath = new URL('../../dist/assets/.boot-test-bundle.mjs', import.meta.url)
  writeFileSync(
    bundlePath,
    bundle.replace(/import\.meta\.env/g, '({})').replace(/import\.meta\./g, '({}).'),
  )

  let erreurFatale = null
  const onUncaught = (error) => {
    erreurFatale = error
  }
  process.on('uncaughtException', onUncaught)

  try {
    await import(pathToFileURL(bundlePath.pathname).href)
    await new Promise((resolve) => setTimeout(resolve, 2500))
  } catch (error) {
    erreurFatale = error
  } finally {
    process.off('uncaughtException', onUncaught)
    console.error = trueConsoleError
    console.warn = vraiConsoleWarn
    try {
      unlinkSync(bundlePath)
    } catch {
      /* le fichier a pu être retiré */
    }
  }

  assert.equal(
    erreurFatale,
    null,
    `le bundle ne doit pas lever d'exception au démarrage : ${erreurFatale?.message}`,
  )
  pass('le bundle démarre sans exception non rattrapée')

  // ── L'INTERFACE EST RÉELLEMENT RENDUE ──
  const root = env.document.getElementById('root')
  assert.ok(root, "l’élément racine existe")
  assert.ok(root.children.length > 0, `l’application monte dans #root (${root.children.length} enfant(s))`)

  const texte = (env.document.body.textContent || '').replace(/\s+/g, ' ').trim()
  assert.ok(texte.length > 100, `du contenu est rendu (${texte.length} caractères)`)
  // Des marqueurs de l'interface réelle, pas seulement un fond.
  assert.ok(/VEYVRO/.test(texte), "la marque VEYVRO est présente à l’écran")
  assert.ok(/conversation/i.test(texte), "la navigation des conversations est rendue")
  assert.ok(/connecter/i.test(texte), "l’accès à la connexion est proposé")
  pass(`interface rendue : ${root.children.length} nœuds racine, ${texte.length} caractères`)

  // Le message exact de la panne corrigée ne doit plus apparaître.
  const fautes = erreurs.filter((e) => /before initialization|Cannot access/i.test(e))
  assert.deepEqual(fautes, [], `aucune erreur de zone morte temporelle : ${fautes.join(' | ')}`)
  pass('aucune erreur « before initialization » dans la console')

  env.restore()
}

// ===========================================================================
// 4. Le corps de page n'est pas vide : il n'y a pas que le décor
// ===========================================================================
{
  const env = installFakeBrowser()
  const w = env.window
  w.MutationObserver = class { observe() {} disconnect() {} }
  globalThis.MutationObserver = w.MutationObserver
  globalThis.window = w
  globalThis.document = env.document
  env.document.documentElement.innerHTML = '<head></head><body><div id="root"></div></body>'

  const bundlePath = new URL('../../dist/assets/.boot-test-shape.mjs', import.meta.url)
  writeFileSync(bundlePath, bundle.replace(/import\.meta\.env/g, '({})').replace(/import\.meta\./g, '({}).'))
  const silence = () => {}
  const vraiError = console.error
  const vraiWarn = console.warn
  console.error = silence
  console.warn = silence
  const onUncaught = () => {}
  process.on('uncaughtException', onUncaught)
  try {
    await import(pathToFileURL(bundlePath.pathname).href)
    await new Promise((r) => setTimeout(r, 2000))
  } finally {
    process.off('uncaughtException', onUncaught)
    console.error = vraiError
    console.warn = vraiWarn
    try {
      unlinkSync(bundlePath)
    } catch {
      /* ignoré */
    }
  }

  const body = env.document.body
  // Élément racine React non vide : la preuve qu'il ne s'agit pas d'un écran
  // décoratif. Une page qui n'affiche que son fond n'a pas de contenu textuel.
  const texte = (body.textContent || '').trim()
  assert.ok(texte.length > 50, `le corps de page a du contenu, pas seulement un décor (${texte.length} caractères)`)

  // Au-delà de 8 éléments dans #root : c'est une interface, pas un simple fond.
  const root = env.document.getElementById('root')
  const descendants = root ? root.querySelectorAll('*').length : 0
  assert.ok(descendants > 8, `l’interface compte ${descendants} éléments`)
  pass(`le rendu est une interface : ${descendants} éléments, ${texte.length} caractères`)

  env.restore()
}

// ===========================================================================
// 5. Écran de démarrage : visible tout de suite, retiré si l'app démarre
// ===========================================================================
//
// Une page blanche pendant le chargement donne l'impression d'un site mort. Le
// HTML contient donc un écran de démarrage ÉCRIT DANS LE HTML : il s'affiche
// avant même le téléchargement du script.
{
  assert.ok(html.includes('id="boot-splash"'), 'le HTML contient un écran de démarrage')
  assert.ok(html.includes('data-app-ready'), 'un signal de démarrage est prévu')
  assert.ok(/VEYVRO met trop de temps/.test(html), 'un filet de sécurité existe si rien ne démarre')
  pass('écran de démarrage présent dans le HTML, avec filet de sécurité')
}

// ===========================================================================
// 6. Le filet parle quand l'application ne rend rien, et se taît sinon
// ===========================================================================
{
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
  const bootScript = scripts[scripts.length - 1][2]

  const lancer = async ({ pret }) => {
    const env = installFakeBrowser()
    const w = env.window
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    globalThis.window = w
    globalThis.document = env.document
    env.document.documentElement.innerHTML =
      '<head></head><body><div id="root"></div>' +
      '<div id="boot-splash" style="opacity:1"><div id="boot-msg"></div><div id="boot-spinner"></div><div id="boot-mark"></div></div>' +
      '</body>'
    new Function(bootScript)()
    if (pret) env.document.documentElement.setAttribute('data-app-ready', 'true')
    await new Promise((resolve) => setTimeout(resolve, pret ? 600 : 4300))
    const splash = env.document.getElementById('boot-splash')
    const message = (env.document.getElementById('boot-msg')?.textContent || '').trim()
    env.restore()
    return { splashPresent: Boolean(splash), message }
  }

  // Application saine : l'écran de chargement disparaît.
  const sain = await lancer({ pret: true })
  assert.equal(sain.splashPresent, false, "l'écran de démarrage est retiré quand l'application démarre")
  pass("application saine : l'écran de démarrage disparaît")

  // Application qui ne rend rien : le filet s'exprime au lieu de tourner à vide.
  const muet = await lancer({ pret: false })
  assert.ok(/trop de temps/.test(muet.message), `le filet explique la panne : ${muet.message}`)
  assert.ok(/Recharger/.test(muet.message), 'un bouton de rechargement est proposé')
  pass('application muette : un message explicite remplace la page bloquée')
}

// ===========================================================================
// 7. Configuration Vercel : sous-routes et cache du HTML
// ===========================================================================
{
  const vercel = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'))
  const sources = (vercel.rewrites || []).map((r) => r.source)
  // Sans règle SPA, une sous-route renvoie une page 404 au lieu de l'application.
  assert.ok(
    sources.some((s) => s.includes('(?!api/)') || s === '/(.*)' || s === '/:path*'),
    `une règle de repli SPA existe : ${sources.join(', ')}`,
  )
  // Le HTML ne doit pas être mis en cache durablement, sinon un ancien bundle
  // continue d'être servi après un déploiement.
  const entetes = (vercel.headers || []).filter((h) => h.source === '/index.html' || h.source === '/')
  assert.ok(entetes.length > 0, 'des en-têtes sont définis pour le HTML')
  const cache = entetes.flatMap((h) => h.headers).find((h) => h.key === 'Cache-Control')
  assert.ok(/max-age=0/.test(cache.value), `le HTML est revalidé à chaque visite : ${cache.value}`)
  pass('Vercel : repli SPA présent et HTML revalidé (pas de vieux bundle servi)')
}

console.log(`\n${checks} contrôles de démarrage passés.`)
console.log('Ce test exécute le bundle de production dans un DOM : il attrape les pannes de montage, pas la mise en page CSS.')
