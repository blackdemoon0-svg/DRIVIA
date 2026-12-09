# Vérification automatique de la Preview — sans console, sans code

Objectif : que **je réalise les tests moi-même**, et que tu n'aies que deux gestes simples — deux copier-coller de valeurs, sans terminal, sans console de navigateur.

---

## Ce qui bloque, en une phrase

La Preview est protégée par « Vercel Authentication » : toute requête anonyme reçoit la page de connexion Vercel. C'est une protection que je dois respecter — mais Vercel prévoit une façon **officielle** de laisser un test automatisé y accéder. C'est cette voie que j'ai mise en place.

**Vercel « Protection Bypass for Automation »** — disponible sur *tous les plans, y compris Hobby*. Un jeton, transmis par un en-tête HTTP, autorise les tests automatisés sur un déploiement protégé. C'est exactement le cas d'usage documenté par Vercel (CI/CD, Playwright, monitoring).

Une fois ce jeton en place, **c'est GitHub qui exécute les tests**, et le résultat arrive en commentaire sur la PR. Tu n'as rien à lancer.

---

## Deux gestes, une seule fois

### Geste 1 — Générer le jeton chez Vercel

1. Va sur [vercel.com](https://vercel.com) → projet **drivia**
2. **Settings** → **Deployment Protection**
3. Descends jusqu'à **Protection Bypass for Automation**
4. Clique **Generate Secret**, puis **copie la valeur**

> Ce jeton ne permet que de lire les déploiements de ce projet. Il ne donne accès ni à ton compte, ni à la Production, ni à aucun réglage.

### Geste 2 — L'enregistrer chez GitHub

1. Va sur [github.com/blackdemoon0-svg/DRIVIA/settings/secrets/actions](https://github.com/blackdemoon0-svg/DRIVIA/settings/secrets/actions)
2. **New repository secret**
3. Nom : `VERCEL_AUTOMATION_BYPASS_SECRET`
4. Valeur : le jeton copié à l'étape 1
5. **Add secret**

> Ne me l'envoie pas, ne le colle pas dans le chat. Il n'a besoin que d'être dans ces deux endroits.

### Geste 3 (technique, une fois) — Installer le workflow

GitHub refuse que j'ajoute moi-même un fichier dans `.github/workflows/` : mon accès n'a pas la permission `workflows`, que GitHub exige. Le fichier est donc versionné à la racine sous le nom **`.github-verifier-preview.yml`**.

Depuis l'interface GitHub, sans terminal :

1. Ouvre [.github-verifier-preview.yml](../blob/arena/6a5a0c22-drivia/.github-verifier-preview.yml)
2. Bouton **⋯** (en haut à droite du fichier) → **Move file**
3. Renomme en `.github/workflows/verifier-preview.yml`
4. **Commit changes** sur la branche `arena/6a5a0c22-drivia`

Le workflow ne fait rien tant qu'il n'est pas à cet emplacement : il est inerte.

---

## Ensuite : rien à faire

Le workflow se lance seul au prochain déploiement, ou quand tu veux :

- **Onglet Actions** → « Vérifier la Preview » → **Run workflow**, avec l'URL de la Preview ;
- ou un simple commentaire **`/verifier-preview`** sur la PR #25, avec l'URL.

Il publie un commentaire sur la PR #25 avec le tableau des 20 vérifications.

---

## Ce que le workflow teste

Les six routes d'image, les deux routes Paddle, la conservation des paramètres d'URL, le chat et la voix — et il refuse explicitement l'origine `veyvro.dev`.

| Ce qui est vérifié | Attendu |
|---|---|
| `GET /api/image-readiness` | `200` |
| `VERCEL_ENV` | `preview`, **jamais** `production` |
| `GET /api/image` | `405` — aucun job créé |
| `GET /api/image-run` | `405` — aucune génération |
| `POST /api/image-run` sans jeton | `401` — refus avant génération |
| `GET /api/image-file?job=` | route servie |
| `GET /api/image-purge` | `503` — fail-closed, rien supprimé |
| `POST /api/image-purge` | `405` |
| `GET /api/image-status` | route servie |
| **`?job=` présent / absent** | `404` puis `400` — **la query est conservée** |
| `POST /api/paddle-attribution` | `401`, sans champ `code` |
| `POST /api/paddle-plan-change` | `400`, avec champ `code` |
| les deux routes Paddle | réponses distinctes |
| `GET /api/voice-readiness` | `200` |
| `POST /api/chat` sans jeton | `401` — aucun coût |
| `GET /api/chat` | `405` |

---

## Tes contraintes, garanties

| Contrainte | Comment |
|---|---|
| **Aucun changement sur la Production** | Le workflow ne déploie rien. Il refuse explicitement toute URL `veyvro.dev`, avant d'émettre une requête. |
| **Aucun paiement réel** | Les routes Paddle ne reçoivent **jamais** de jeton : elles ne peuvent que refuser. |
| **Aucune génération d'image payante** | Aucun `POST /api/image`. Aucun `POST /api/image-run` avec identifiant. |
| **Ne jamais exposer tes cookies ou clés** | Le jeton Vercel reste dans les secrets GitHub, masqué dans les journaux. Le script ne lit aucun cookie et n'envoie aucun jeton d'API aux fournisseurs. |
| **Ne pas fusionner la PR #25** | Rien dans le workflow ne touche à Git. La fusion reste ta décision. |

---

## Si tu préfères ne rien installer

Deux alternatives, toutes deux sans console :

**A. Tu me donnes l'URL de Preview non protégée.** Si tu désactives temporairement la protection (`Settings → Deployment Protection → Vercel Authentication → Disabled`), je fais les 20 tests moi-même avec l'outil que j'ai de l'accès réseau. À réactiver ensuite. Le risque : la Preview devient lisible par quiconque connaît l'URL, pendant la durée du test.

**B. Un déploiement de test jetable.** Un second projet Vercel, relié à une branche, avec des clés de test et la protection désactivée. Plus long à mettre en place, et cela suppose des clés de test que je n'ai pas.

Je recommande la **voie automatique** : elle ne désactive aucune protection, ne duplique rien, et reste valable pour toutes les futures PR.

---

## Ce que j'ai vérifié de mon côté

- `scripts/verify-preview.mjs` accepte le jeton de contournement, l'enregistre auprès du masquage **avant** toute utilisation, et ne le fait apparaître ni à l'écran, ni dans le rapport JSON, ni dans le rapport Markdown — vérifié après une exécution complète avec un secret factice : **zéro occurrence**.
- Il produit un rapport Markdown lisible, publié ensuite en commentaire.
- Deux défauts trouvés en l'éprouvant : la gestion du contournement avait disparu lors d'une réécriture, et `--markdown` ne déclenchait l'écriture d'aucun fichier — ce qui aurait fait échouer la publication du commentaire sans en montrer la cause.

**Ce que je n'ai pas pu vérifier** : le comportement réel du workflow GitHub Actions. Je n'ai pas la permission de pousser dans `.github/workflows/`, et je ne peux pas déclencher de run. La première exécution te donnera le résultat — et si quelque chose coince, le journal sera visible dans l'onglet Actions, je le corrigerai.

---

**Rien n'est fusionné. Rien n'a été déployé en Production. Aucune fonctionnalité existante n'a été modifiée.**
