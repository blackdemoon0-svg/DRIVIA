# Poser le workflow sur `main` — marche à suivre vérifiée

Décision retenue : **chemin A**. Je prépare, tu poses, puis tu lances.

Aucune fusion de code. Aucun réglage Vercel modifié. Aucun second secret.

---

## Correction d'une erreur de ma part

Dans la version précédente de ce document, j'écrivais qu'en passant par une
pull request, la fusion de la petite PR éviterait un redéploiement Production.
**C'est faux, et je le corrige.** Fusionner une PR sur `main` produit un merge
sur la branche de production : Vercel déploie en Production. Ce n'était pas une
vérification, c'était une supposition. Les données, elles, disent autre chose —
voir la section « Le point 2, vérifié en pratique ».

---

## Le point 2, vérifié en pratique

**Ce que montrent les données réelles du dépôt**, pas la documentation :

- **7 déploiements Production** existent, tous sur `main`.
- **Les 7 sont des merges** (2 parents). Aucun commit simple.
- **23 commits simples** ont été poussés sur `main` pendant la vie du dépôt
  (poussées groupées). **Aucun n'a produit de déploiement Production** : ce sont
  les merges du même envoi qui l'ont produit.

Conclusion factuelle : sur ce dépôt, ce sont **les merges** qui déclenchent la
Production, pas les commits simples. Et Vercel le documente : *« pushes and merges
to the Production Branch will be made live to those domains »*.

**Donc, sans aucun réglage Vercel :**

| Ce que tu fais | Déploiement Production ? |
|---|---|
| Poser le fichier **directement sur `main`** | **Non** (commit simple) |
| Passer par une PR et **la fusionner** | **Oui** (merge) |
| Fusionner la PR #25 | **Oui** (merge) |

C'était mon erreur : mon conseil précédent (« passe par une PR ») allait
justement provoquer le redéploiement que tu veux éviter.

### Le chemin le plus sûr

**Poser le fichier directement sur `main`**, sans pull request. Un commit simple
sur la branche de production, qui ne contient qu'un fichier YAML.

C'est cohérent avec les 23 commits simples déjà présents, dont aucun n'a
redéployé la Production.

**La seule réserve, que je dois te dire** : ce comportement n'est pas une
garantie écrite de Vercel, c'est une **observation sur ce dépôt**. La
documentation dit « pushes and merges », ce qui pourrait laisser croire que tout
push déploie. Les 23 cas observés disent le contraire. Je ne peux pas te vendre
mieux que cette observation, et je ne peux pas la tester sans justement
provoquer le déploiement.

Si tu veux une **garantie** plutôt qu'une observation, la seule est un réglage
de projet que je ne toucherai pas sans ton accord — voir la dernière section.

---

## Ce que la pose change dans l'application : rien

- Le fichier ne contient **aucun chemin applicatif** (`api/`, `src/`, `server/`) :
  vérifié, 0 occurrence.
- Aucun script du build ne le lit : vérifié, aucune référence.
- Il ne touche **aucun réglage Vercel** : ni `deploymentEnabled`, ni
  `autoAlias`, ni `buildCommand`. Vérifié, 0 occurrence.
- C'est un **ajout pur**, aucun fichier existant n'est modifié.

Autrement dit : même si un déploiement partait, il construirait **le même code
applicatif** que celui déjà en ligne (`main` est à `c642d38`, exactement le
commit servi en Production).

---

## Les points 3 et 4

**Point 3 — les déploiements normaux continuent.** Le fichier ne pose aucune
règle de déploiement. Il ne peut donc pas en désactiver une. Tes futurs merges
sur `main` continueront à déployer la Production exactement comme les 7
précédents. Et `vercel.json` — qui contient les vraies règles de build, de
routage et de cron — n'est **pas** touché : c'est le fichier de la PR #25 qui le
modifie, pas celui-ci.

**Point 4 — la PR #25 reste séparée.** La branche `arena/6a5a0c22-drivia` ne
contient **aucun** fichier sous `.github/`. La petite PR n'existe plus : on pose
directement sur `main`. Même si tu fusionnais #25 plus tard, il n'y aurait
aucun conflit sur ce fichier.

État vérifié à l'instant : `PR #25 : OPEN`, `fusionnée : NON`, `mergeCommit :
aucun`. Et `main` ne contient aujourd'hui **aucun** `.github/`, donc **aucun
workflow actif** — le dépôt a 0 workflow.

---

## Étape 1 — créer le fichier

**Utilise ce lien, il place déjà le bon dossier** :

[github.com/blackdemoon0-svg/DRIVIA/new/main/.github/workflows](https://github.com/blackdemoon0-svg/DRIVIA/new/main/.github/workflows)

1. Nom du fichier : `verifier-preview.yml`
2. Colle le contenu de **`verifier-preview-a-poser.yml`** (à côté de ce document)
3. En bas, choisis **« Commit directly to the main branch »**
   — **pas** « Create a new branch and start a pull request »
4. **Commit changes**

> **Pourquoi directement sur `main` ici ?** Parce qu'une pull request exigerait
> une fusion, et qu'une fusion redéploie la Production. Un commit simple est le
> seul chemin qui évite ce redéploiement, d'après les 23 cas observés.

**Ce que tu regardes** : un seul fichier ajouté, 230 lignes, aucune valeur
secrète. Les deux lignes à repérer sont `ARTEFACT_COMMIT` et `ARTEFACT_SHA256` :
elles épinglent le script de sondes, et je les ai vérifiées de bout en bout
(empreinte téléchargée = empreinte annoncée).

---

## Étape 2 — créer le secret

Un seul secret. Le jeton Supabase est **exclu**, comme tu l'as demandé.

1. Vercel → projet **drivia** → **Settings** → **Deployment Protection**
2. **Protection Bypass for Automation** → **Generate Secret** → copie
3. GitHub → [Settings → Secrets → Actions](https://github.com/blackdemoon0-svg/DRIVIA/settings/secrets/actions)
4. **New repository secret** — Nom exact : `VERCEL_AUTOMATION_BYPASS_SECRET`

Méthode officielle Vercel, tous plans, Hobby compris. **Ne me transmets jamais
cette valeur.**

---

## Étape 3 — lancer

1. Onglet **Actions** → **Vérifier la Preview**
2. **Run workflow**, branche `main`
3. Le champ `branche` vaut `arena/6a5a0c22-drivia` — laisse-le

Le rapport arrive en commentaire sur la PR #25. Il ne l'inspecte pas : il teste
le déploiement de cette branche, sans lire aucun fichier de la PR.

---

## Ce que le rapport dira

| Ton exigence | Couverture |
|---|---|
| 1. branche déployée en Preview | URL lue dans l'API GitHub pour le SHA exact |
| 2. les 12 fonctions | section dédiée, une par une, sans rien déclencher |
| 3. routage `request.path` | `image-readiness` doit répondre 200, pas `unknown_route` |
| 3. paramètres `?job=` | **« NON TESTÉ PAR CHOIX »** |
| 4. chat et voix | `/api/voice-readiness` 200, `/api/chat` 401 sans coût |
| 6. pas de Production | refusée deux fois, commit servi comparé à l'attendu |

---

## Si tu veux une garantie, pas une observation

Deux réglages existent, et je n'en touche aucun sans ton accord explicite :

1. **`vercel.json` → `git.deploymentEnabled`** : désactive les déploiements
   pour une branche nommée. **Mauvaise idée ici** : cela touche le fichier que
   la PR #25 modifie, et créerait un conflit.
2. **Dashboard → Settings → Git → Ignored Build Step** : une condition qui
   annule le build selon les fichiers modifiés. C'est le mécanisme prévu pour
   « ne pas redéployer si seul du YAML change ». Il se règle dans le dashboard,
   pas dans le code.

Si tu veux le n°2, dis-le : je te donnerai la valeur exacte à saisir, sans y
toucher moi-même.

---

## Ce qui reste vrai, quoi qu'il arrive

- **Aucune PR fusionnée.** #25 est ouverte et intacte.
- **Aucun réglage Vercel modifié** par moi.
- **Aucun déploiement lancé** par moi.
- **Aucun secret créé ni demandé.**
