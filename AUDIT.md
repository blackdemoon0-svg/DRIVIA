# Audit indépendant — les six points

Commit audité : `78f0895`. Chaque point ci-dessous renvoie à un extrait réel du fichier.

---

## 1. Événements GitHub fiables, et aucun commentaire ne peut déclencher le secret

**Verdict : conforme — après correction d'un défaut bloquant.**

Le design précédent ne pouvait **pas fonctionner**. `workflow_dispatch` et `issue_comment` exigent que le fichier de workflow existe sur la **branche par défaut** (ici `main`), et non sur la branche de la PR. Le workflow aurait été installé, et il n'aurait jamais rien lancé.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened]
```

`pull_request` est le seul déclencheur qui exécute le fichier **tel qu'il se trouve sur la branche de la PR**. Corollaire : **`issue_comment` disparaît**, et avec lui tout le vecteur « n'importe qui commente ». Plus aucun commentaire ne peut déclencher quoi que ce soit.

Bénéfice non prévu : sur `pull_request`, **GitHub ne transmet pas les secrets aux PR venues d'un fork**. La protection n'est plus seulement la nôtre, elle est native.

---

## 2. Contrôle du propriétaire fondé sur des métadonnées fiables, jamais sur le texte du commentaire

**Verdict : conforme.**

Le contrôle ne lit **aucun texte utilisateur**. Il lit `github.event.pull_request.head.repo.full_name`, fourni par GitHub :

```yaml
    if: github.event.pull_request.head.repo.full_name == github.repository
```

Puis une seconde barrière, redondante, dans le shell :

```bash
if [ "$DEPOT_SOURCE" != "$GITHUB_REPOSITORY" ]; then
  echo "::error::PR issue d'un fork ($DEPOT_SOURCE). Exécution refusée."
  exit 1
fi
```

Aucune donnée du corps de commentaire n'est lue : le déclencheur correspondant n'existe plus.

---

## 3. URL comparée exactement au déploiement de notre branche

**Verdict : conforme — et c'est le point qui a le plus changé.**

L'URL n'est plus déduite d'un motif. Elle est **lue dans l'API GitHub**, dans le déploiement que **Vercel a lui-même déclaré** pour le SHA de la PR :

```bash
URL=$(gh api "repos/${GITHUB_REPOSITORY}/deployments?sha=${SHA_TETE}&per_page=30" \
  --jq '.[] | select(.environment == "Preview – drivia") | .id' \
  | while read -r ID; do
      gh api "repos/${GITHUB_REPOSITORY}/deployments/${ID}/statuses" \
        --jq '.[0] | select(.state == "success") | .environment_url'
    done | grep -E '^https://[a-zA-Z0-9.-]+\.vercel\.app/?$' | head -1)
```

Trois filtres cumulés : le **SHA exact** de la PR, le projet **`drivia`** (pas `drivia-web`), et un statut **`success`** (un déploiement en échec n'a pas d'URL à tester).

Puis deux contrôles finaux :

```bash
if printf '%s' "$URL" | grep -qi 'veyvro\.dev'; then
  echo "::error::Origine de PRODUCTION refusée."; exit 1
fi
if ! printf '%s' "$URL" | grep -qE '^https://drivia-[a-z0-9-]+\.vercel\.app$'; then
  echo "::error::URL inattendue : $URL"; exit 1
fi
```

**Vérifié sur les données réelles du dépôt**, avec la commande exacte du workflow :

```
SHA testé : 78e38e8
URL extraite : https://drivia-3rj5yatrb-blackdemoon0-2303s-projects.vercel.app
✅ correspond au nouveau motif
✅ pas la Production
```

> Défaut corrigé au passage : je filtrais sur le **nom de branche**, alors que le champ `ref` de l'API contient le **SHA**. Le filtre n'aurait rien renvoyé.

---

## 4. Aucune réponse ne peut propager le secret dans un rapport ou un commentaire

**Verdict : conforme, et vérifié par une réponse hostile.**

Trois protections cumulées :

1. **Masquage systématique** — chaque détail passe par `scrub()` au moment d'être enregistré, pas au moment d'être affiché :
   ```js
   const row = { status, name, verdict, detail: scrub(detail ?? "") };
   ```
2. **Garde-fou avant publication** — le commentaire est construit, contrôlé, puis publié. Il n'est **jamais publié avant vérification** :
   ```bash
   for f in rapport.md rapport.json commentaire.md; do
     if grep -qF -- "$BYPASS" "$f"; then
       echo "::error::Le jeton apparaît dans $f. Publication annulée."; exit 1
     fi
   done
   ```
3. **Test par réponse hostile** — j'ai fait répondre un serveur en renvoyant délibérément le jeton dans son corps de réponse :

   | Fichier | Occurrences du secret |
   |---|---|
   | Sortie écran | **0** |
   | Rapport Markdown | **0** |
   | Rapport JSON | **0** |

   Le secret est remplacé par `***`.

---

## 5. Aucune modification de données, aucune génération payante, aucune opération Paddle

**Verdict : conforme.** Voici **toutes** les requêtes que le script peut émettre :

| Méthode | Chemin | Jeton envoyé |
|---|---|---|
| GET | `/api/image-readiness` | non |
| GET | `/api/image` | non |
| GET | `/api/image-run` | non |
| POST | `/api/image-run` (corps `{}`) | **non** |
| GET | `/api/image-status` | oui (seule route) |
| GET | `/api/image-status?job=<uuid>` | oui (seule route) |
| GET | `/api/image-file?job=<uuid>` | non |
| GET | `/api/image-purge` | non |
| POST | `/api/image-purge` | non |
| POST | `/api/paddle-attribution` | **non** |
| POST | `/api/paddle-plan-change` | **non** |
| GET | `/api/paddle-attribution` | non |
| GET | `/api/voice-readiness` | non |
| POST | `/api/chat` (sans autorisation) | non |
| GET | `/api/chat` | non |

Preuves :

- **Aucun `POST /api/image`** : aucun job n'est créé, donc aucune image.
- Le seul `POST /api/image-run` part **sans jeton et sans identifiant** : la route répond 401 avant toute génération.
- **Aucune route Paddle ne reçoit jamais de jeton** — vérifié : zéro occurrence de `auth: true` sur ces lignes. Elles ne peuvent que refuser.
- Aucun `DELETE`, aucun `PUT`, aucun `PATCH`.
- La purge répond 503 sans `CRON_SECRET` : elle ne supprime rien.

---

## 6. Aucun droit d'écriture, aucune fusion, aucun déploiement

**Verdict : conforme.**

```yaml
permissions:
  contents: read
  pull-requests: write
  issues: write
```

`contents: read` interdit toute écriture dans le dépôt. `pull-requests: write` et `issues: write` ne servent qu'à publier un commentaire — c'est la permission minimale pour cela, et elle **ne permet pas de fusionner** (GitHub exige `contents: write` pour une fusion).

Vérifications textuelles :

| Recherche | Résultat |
|---|---|
| `gh pr merge` | **aucune occurrence** |
| `vercel deploy` / `vercel --prod` | **aucune occurrence** |
| `pull_request_target` | **aucune occurrence** |
| Expressions `${{ }}` dans un bloc `run:` | **aucune** — pas d'injection de commande possible |

---

## Ce que cet audit ne prouve pas

Je n'ai pas pu exécuter le workflow : mon accès GitHub n'a pas la permission `workflows`, et je ne peux pas déclencher de run. Les points ci-dessus sont vérifiés par lecture du code, par requêtes réelles contre l'API GitHub pour l'extraction d'URL, et par tests locaux pour le masquage et les requêtes émises.

**Le premier run réel dira le reste.**
