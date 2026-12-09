# Audit indépendant — les six points, et la question de l'isolation

**Verdict d'ensemble : le design précédent n'était pas sûr. Je l'ai remplacé.**
Ce document dit exactement ce qui n'allait pas, ce qui le remplace, et ce qui
reste hors de ma portée.

Fichiers concernés : `.github-verifier-preview.yml` (le workflow épinglé),
`scripts/verify-preview.mjs` (les sondes), `scripts/workflow-audit.test.mjs`
(le contrôle automatique des garanties ci-dessous).

---

## La question posée, et la réponse

> « Est-ce que `pull_request` exécute le code de la branche de la PR avec accès
> à `VERCEL_AUTOMATION_BYPASS_SECRET` ? »

**Oui. Et c'est pire que prévu : c'était le cas, et la correction par jobs
isolés n'aurait pas suffi.**

Trois constats, dans l'ordre où ils se sont imposés.

**1. Le design d'origine mettait le secret et le code de la PR dans le même
job.** Ligne 90 : `ref: ${{ steps.cible.outputs.ref }}`, c'est-à-dire la
branche de la PR. Ligne 200 : `VERCEL_AUTOMATION_BYPASS_SECRET`. Une PR pouvait
réécrire `scripts/verify-preview.mjs` et envoyer le secret ailleurs. Sous ce
montage, le secret devait être considéré comme compromis.

**2. Isoler en trois jobs ne suffisait pas non plus.** La documentation GitHub
est explicite : `pull_request` exécute *« the workflow file from the merge
commit of the pull request »*. Le fichier YAML lui-même vient donc de la PR.
Séparer les jobs, épingler les `uses:`, vider les `secrets:` — rien de tout cela
ne protège, puisque la PR écrit le YAML qui décrit ces jobs. On aurait fermé les
fenêtres en laissant la porte.

**3. Même `pull_request_target` avec un artefact épinglé restait bancal.** Le
YAML serait devenu immuable (il vient de la branche par défaut), mais le job de
tests doit lire l'URL du déploiement, donc exécuter du shell, dans un contexte
où la PR choisit une entrée. C'est un montage défendable — et fragile.

**Ce qui a été retenu : supprimer le problème au lieu de le contenir.** Le
workflow n'est plus déclenché par un événement de pull request du tout.

---

## 1. Événements fiables : aucun commentaire ne peut déclencher le secret

**Conforme, et par construction plutôt que par filtrage.**

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      branche:
        description: "Branche dont on vérifie la Preview"
        required: false
        default: "arena/6a5a0c22-drivia"
```

Trois événements sont absents, chacun pour une raison vérifiable :

- `issue_comment` : c'est le vecteur « n'importe qui commente ». Il n'existe
  plus. Aucun commentaire, de personne, ne déclenche quoi que ce soit.
- `pull_request` : il exécuterait le YAML de la PR (voir plus haut).
- `pull_request_target` : c'est le vecteur de la faille « pwn request ». On ne
  l'ouvre pas, même correctement utilisé.

Restent `push` sur `main` et `workflow_dispatch`. Les deux exigent le droit
d'écriture sur le dépôt. Sur ce dépôt, **un seul compte possède ce droit** :
`blackdemoon0-svg (admin)`, et le dépôt compte **zéro fork**. Il n'existe donc
aucun tiers capable de déclencher ce workflow.

Le test automatique le vérifie :

```js
for (const declencheur of interdits) {
  assert.ok(!blocDeclencheurs.includes(declencheur), ...);
}
```

---

## 2. Contrôle du propriétaire : des métadonnées GitHub, jamais du texte

**Conforme, et devenu plus simple.**

Il n'y a plus de texte utilisateur du tout. La branche vient d'une entrée de
formulaire (`workflow_dispatch`) ou du nom de la branche poussée (`push`), et le
commit est lu chez GitHub :

```bash
SHA=$(git ls-remote "https://github.com/${GITHUB_REPOSITORY}" "refs/heads/${BRANCHE}" | cut -f1)
```

Aucune valeur ne provient d'un commentaire : il n'y a plus de commentaire. La
branche par défaut du formulaire est `arena/6a5a0c22-drivia`, et non une valeur
quelconque fournie par un tiers.

---

## 3. L'URL est comparée au déploiement exact de cette branche

**Non conforme dans la version auditée. Corrigé sur deux plans.**

**Défaut trouvé pendant cet audit.** Le script lisait le commit annoncé par le
déploiement et le notait `PASS` — sans jamais le comparer à quoi que ce soit :

```js
if (r.json.deployment?.commit) {
  record(200, "commit déployé", "PASS", r.json.deployment.commit);
}
```

N'importe quelle Preview serait passée pour « la bonne ». C'était un trou dans
l'exactitude que tu exiges, et il était dans le script, pas dans le YAML.

**Correction 1 — l'URL vient de l'API GitHub, filtrée sur le SHA du commit.**

```bash
URL=$(gh api "repos/${GITHUB_REPOSITORY}/deployments?sha=${SHA}&per_page=30" \
  --jq '.[] | select(.environment == "Preview – drivia") | .id' \
  | while read -r ID; do
      gh api "repos/${GITHUB_REPOSITORY}/deployments/${ID}/statuses" \
        --jq '.[0] | select(.state == "success") | .environment_url"
    done | grep -E '^https://[a-zA-Z0-9.-]+\.vercel\.app/?$' | head -1 || true)
```

Pas un motif de nom d'hôte : le déploiement que Vercel a lui-même déclaré pour
ce commit, avec le statut `success`. À noter, vérifié en direct : le champ `ref`
de l'API contient le **SHA**, pas le nom de branche.

**Correction 2 — le commit servi est comparé, et un écart est un ÉCHEC.**

```js
if (expectSha) {
  const servi = String(r.json.deployment.commit).toLowerCase();
  const attendu = expectSha.slice(0, servi.length);
  record(200, "commit déployé = commit de la PR",
    servi === attendu ? "PASS" : "FAIL",
    servi === attendu
      ? `${servi} — le déploiement testé sert bien ce commit`
      : `le déploiement sert ${servi}, la PR est à ${attendu}. Ce n'est pas la bonne Preview.`);
}
```

Éprouvé en local, avec un faux déploiement servant `aaaaaaa` alors que la PR
était à `78e38e8` :

```
 ÉCHEC [200] commit déployé = commit de la PR
  · commit déployé = commit de la PR — le déploiement sert aaaaaaa, la PR est à
    78e38e8. Ce n'est pas la bonne Preview.
```

Le workflow transmet ce SHA depuis la collecte, sans passer par du texte :

```yaml
        env:
          VERCEL_AUTOMATION_BYPASS_SECRET: ${{ secrets.contournement }}
          URL_CIBLE: ${{ needs.collecte.outputs.url }}
          SHA_ATTENDU: ${{ needs.collecte.outputs.sha }}
```

---

## 4. Le secret ne peut pas atteindre un rapport ni un commentaire

**Conforme, par trois barrières indépendantes.**

**Barrière a — le job qui lit les réponses ne publie rien.** Trois jobs, et le
secret n'est déclaré que dans un seul :

```yaml
  collecte:
    secrets: {}          # aucun secret, décision explicite
    ...
  tests:
    secrets:
      contournement: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
    ...
  publication:
    secrets: {}          # aucun secret, décision explicite
```

`secrets: inherit` n'apparaît **nulle part**. Chaque job énumère ce qu'il
reçoit ; deux sur trois déclarent l'absence.

**Barrière b — contrôle avant transmission.** Le job de tests refuse de
transmettre quoi que ce soit si le jeton apparaît dans un fichier produit :

```bash
for f in rapport.md rapport.json commentaire.md; do
  if [ -f "$f" ] && [ -n "${CONTOURNEMENT:-}" ] && grep -qF -- "$CONTOURNEMENT" "$f"; then
    echo "::error::Le jeton apparaît dans ${f}. Publication annulée."
    fuite=1
  fi
done
```

**Barrière c — contrôle de forme par le job qui publie, qui ne possède pas le
secret.** Il ne peut donc pas le chercher littéralement ; il refuse tout ce qui
y ressemble :

```bash
if grep -qEi 'x-vercel-protection-bypass|vercel_automation_bypass|sk-[a-z0-9_-]{16,}|eyJ[a-z0-9_-]{20,}' commentaire.md; then
  echo "::error::Le rapport contient une chaîne d'allure sensible. Publication refusée."
  exit 1
fi
```

S'y ajoute le masquage de toutes les sorties par le script lui-même
(`record()` applique `scrub()` à chaque détail), déjà éprouvé avec un serveur
hostile renvoyant le jeton : **0 occurrence** dans stdout, Markdown et JSON.

---

## 5. Aucun test ne peut modifier, générer, ou payer

**Conforme, et vérifiable par lecture du script.**

Les sondes sont toutes en lecture. Les contraintes, une par une :

| Contrainte | Ce que fait le script |
|---|---|
| Pas de `POST /api/image` | Le script n'envoie aucun POST vers `/api/image` |
| Pas de `POST /api/image-run` avec identifiant | `body: {}` et **aucun** en-tête d'autorisation → 401 avant quota et avant appel au modèle |
| Aucun `DELETE` | Aucune méthode destructive n'apparaît dans le fichier |
| Paddle jamais authentifié | `auth: true` n'est utilisé que pour `/api/image-status`, jamais pour une route Paddle |
| Paddle ne reçoit aucun jeton | Corps `{}` et pas d'en-tête `authorization` |
| Purge | `GET` sans `CRON_SECRET` → 503, rien n'est supprimé ; `POST` → 405 |

```js
// auth: true n'apparaît qu'ici, et c'est la seule sonde qui envoie un jeton
const r = await call("/api/image-status", { auth: true });
```

Le contrôle automatique vérifie aussi qu'aucune commande de fusion ou de
déploiement ne figure dans le workflow.

---

## 6. Aucune permission d'écriture : ni fusion, ni déploiement

**Conforme.**

```yaml
permissions:
  contents: read
```

Une seule écriture est possible, et elle est cantonnée au job de publication :

```yaml
  publication:
    permissions:
      contents: read
      pull-requests: write
```

`contents: read` interdit toute modification du dépôt, donc toute fusion via
l'API. Aucune commande `gh pr merge`, `vercel deploy`, `git push` n'existe dans
le fichier — le test les cherche explicitement et échoue s'il en trouve une.

---

## Le point le plus important : le code exécuté est épinglé

C'est la réponse à ton exigence centrale — *« aucun script modifiable par la PR
ne peut lire ou exfiltrer le secret »*.

Le workflow ne fait **aucun `actions/checkout`**. Aucun code du dépôt n'entre
dans l'espace de travail : ni de la branche vérifiée, ni même de `main`. Donc
aucun `postinstall`, aucun script, aucun fichier de configuration ne peut
s'exécuter.

Un seul fichier est exécuté, et il vient d'un commit épinglé, vérifié par
empreinte **avant** d'être lancé :

```yaml
  ARTEFACT_COMMIT: "ba27895aad5522889f82e00a1235283b8cddfbd5"
  ARTEFACT_SHA256: "3793338a78b0fbfe1f046ec76fb13491db90507d9592afac98fee3f8a5e9ec04"
```

```bash
gh api "repos/${DEPOT}/contents/${CHEMIN}?ref=${COMMIT}" \
  -H "Accept: application/vnd.github.raw" > "$CIBLE"

OBTENU=$(sha256sum "$CIBLE" | cut -d' ' -f1)
if [ "$OBTENU" != "$ATTENDU" ]; then
  echo "::error::L'artefact ne correspond pas à l'empreinte épinglée. Rien n'est exécuté."
  exit 1
fi
```

Vérifié en conditions réelles, en simulant l'étape exacte :

```
octets téléchargés : 31926
attendu  : 3793338a78b0fbfe1f046ec76fb13491db90507d9592afac98fee3f8a5e9ec04
obtenu   : 3793338a78b0fbfe1f046ec76fb13491db90507d9592afac98fee3f8a5e9ec04
=== CONCORDE : l'épinglage est vérifiable ===
```

**La limite, dite franchement.** Un commit épinglé suppose que personne ne
réécrive l'historique. C'est une contrainte réelle, pas théorique : sur ce
dépôt, ton compte a le droit d'écrire. L'épinglage protège contre une PR, pas
contre le propriétaire lui-même. Aucun montage GitHub Actions ne protège contre
le propriétaire du dépôt, et prétendre le contraire serait malhonnête.

---

## Les garanties sont testées, pas seulement affirmées

`scripts/workflow-audit.test.mjs` — 10 vérifications, lancées par
`npm run test:workflow` et intégrées à `test:functions`. Elles ne lisent pas des
commentaires : elles portent sur le contenu actif du YAML.

```
PASS  déclencheurs : push et workflow_dispatch seulement, aucun événement de pull request
PASS  aucun actions/checkout : aucun code du dépôt n'entre dans l'espace de travail
PASS  aucun « secrets: inherit »
PASS  le secret n'est déclaré que dans le job de tests ; collecte et publication déclarent secrets: {}
PASS  aucune permission d'écriture sur le code ; ni fusion ni déploiement possibles
PASS  aucune interpolation « ${{ }} » dans un bloc run : les valeurs passent par env:
PASS  artefact épinglé par commit ET par empreinte, comparée avant exécution
PASS  la Production est refusée deux fois : dans la collecte et dans le script épinglé
PASS  les 2 actions tierces sont épinglées par SHA complet
PASS  l'empreinte épinglée correspond au script versionné : pas de dérive silencieuse
```

J'ai vérifié que ces tests **échouent** quand le défaut revient. Réintroduit un
par un :

```
  detecte      : actions/checkout réintroduit
  detecte      : secrets: inherit
  detecte      : pull_request_target
  detecte      : contents: write
  detecte      : empreinte divergente
```

Un test qui ne sait pas échouer ne prouve rien.

---

## Ce que je ne peux pas vérifier, et qui doit rester dit

1. **Le workflow n'a jamais tourné.** Je ne peux ni créer de secret Actions ni
   déclencher un run (403 sur ces API). Tout ce qui précède est vérifié par
   lecture, par test automatique et par simulation locale — pas par une
   exécution réelle sur un runner GitHub.
2. **L'URL de la Preview ne peut être obtenue par moi.** Elle exige le jeton de
   contournement, que je n'ai pas et que je ne demande pas.
3. **La preuve de query string reste non testée en CI.** Elle exige un jeton
   Supabase, donc un second secret. J'ai préféré `--skip-query` et un
   « non testé » explicite. À vérifier à la main, ou en acceptant ce secret
   supplémentaire.
4. **Aucune modification de Production, aucune fusion.** Rien dans ce document
   n'en propose.

---

## Ce que ça change pour toi

Le workflow n'a plus besoin d'exister sur la branche de la PR. Il doit être sur
`main` — et il n'agit qu'après une fusion, ou quand tu cliques « Run workflow ».
Autrement dit : **la procédure en trois gestes que je t'avais décrite n'est plus
la bonne**, et je ne te demande rien tant que tu n'as pas relu ce document.
