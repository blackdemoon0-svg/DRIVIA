# Poser le workflow sur `main` — la marche à suivre

Décision retenue : **chemin A**. Je prépare, tu poses, puis tu lances.

Aucune fusion. Aucune modification de la Production. Aucun second secret.

---

## Ce que tu vas poser

Un seul fichier, **sans aucun secret dedans** : le jeton restera chez GitHub, et
seul le job qui en a besoin le recevra.

- **Fichier source** : `.github-verifier-preview.yml` (sur cette branche)
- **Destination** : `.github/workflows/verifier-preview.yml` (sur `main`)

Je ne peux pas le pousser moi-même : mon jeton n'a pas la permission
`workflows`, vérifié par une tentative réelle qui a été refusée par GitHub. La
pose par l'interface contourne cela sans rien assouplir — le fichier reste
relu et versionné.

---

## Étape 1 — Créer le fichier

1. Ouvre ce lien :
   [github.com/blackdemoon0-svg/DRIVIA/new/main/.github/workflows](https://github.com/blackdemoon0-svg/DRIVIA/new/main/.github/workflows)
2. Dans le champ du nom, écris exactement :
   `verifier-preview.yml`
3. Dans le grand champ de contenu, **colle le fichier joint** (`verifier-preview.yml`,
   que je te fournis à côté de ce document).
4. En bas, choisis **« Create a new branch for this commit and start a pull
   request »** — **pas** « Commit directly to the main branch ».

> **Pourquoi une branche et pas `main` directement ?** Parce qu'un commit sur
> `main` déclenche un déploiement **Production**. En passant par une pull
> request, tu gardes la main : tu vois le diff, et tu décides du moment. Le
> fichier n'existe sur `main` qu'après ta fusion explicite de cette petite PR.

5. Ouvre la pull request ainsi créée, et **fusionne-la** quand tu l'as relue.
   C'est le seul geste qui met le fichier sur `main`.

**Ce que tu regardes dans le diff** : un seul fichier ajouté, environ 330
lignes, dont beaucoup de commentaires. Aucune valeur secrète. Les deux seules
lignes « techniques » à repérer sont `ARTEFACT_COMMIT` et `ARTEFACT_SHA256` :
elles épinglent le script de sondes, et je les ai vérifiées de bout en bout.

---

## Étape 2 — Créer le secret (le contournement Vercel)

C'est ce que tu n'as jamais eu à faire jusqu'ici. Un seul secret, pas deux :
le jeton Supabase est **exclu**, comme tu l'as demandé.

1. Vercel → projet **drivia** → **Settings** → **Deployment Protection**
2. Section **Protection Bypass for Automation** → **Generate Secret**
3. Copie la valeur
4. GitHub → [Settings → Secrets → Actions](https://github.com/blackdemoon0-svg/DRIVIA/settings/secrets/actions)
5. **New repository secret** — Nom : `VERCEL_AUTOMATION_BYPASS_SECRET`

C'est la méthode officielle Vercel, disponible sur tous les plans, y compris
Hobby. Ne me transmets jamais cette valeur : je n'en ai pas besoin, et le
workflow est le seul à devoir la connaître.

---

## Étape 3 — Lancer

1. Onglet **Actions** du dépôt
2. À gauche, **Vérifier la Preview**
3. Bouton **Run workflow**, branche : `main`
4. Le champ `branche` vaut par défaut `arena/6a5a0c22-drivia` — laisse-le

Le run prend quelques minutes. Le rapport arrive **en commentaire sur la PR #25**.

> Le champ `branche` n'inspecte pas la PR : il désigne la branche dont on teste
> la Preview. Aucune métadonnée de la PR n'entre dans le job qui porte le
> secret. C'est ce qui rend le point 5 vrai par construction.

---

## Ce que le rapport va dire

34 sondes, dont les tiennes :

| Ton exigence | Ce qui la couvre |
|---|---|
| 1. branche déployée en Preview | URL lue dans l'API GitHub pour le SHA de la branche |
| 2. les 12 fonctions | section « Présence des 12 fonctions », une par une |
| 3. routage `request.path` | `image-readiness` doit répondre 200, pas `unknown_route` |
| 3. paramètres `?job=` | **« NON TESTÉ PAR CHOIX »** — voir plus bas |
| 4. chat et voix | `/api/voice-readiness` en 200, `/api/chat` en 401 sans coût |
| 6. pas de Production | refusée deux fois, et commit servi comparé au commit attendu |

**Sur le `?job=` — tu l'as demandé, c'est écrit noir sur blanc.** La route
valide l'authentification **avant** de lire le paramètre : sans jeton, elle
répond 401 et il n'y a rien à conclure. Le rapport affichera :

```
NON TESTÉ [0] conservation de la query string
  NON TESTÉ PAR CHOIX : la route valide l'authentification AVANT de lire ?job=,
  donc sans jeton elle répond 401 et il n'y a rien à conclure.
  Aucun second secret n'a été ajouté pour ce point.
```

Ce n'est pas un oubli, c'est une décision que tu as prise, et le rapport ne
prétendra pas le contraire.

---

## Le risque, dit franchement

Fusionner la petite PR du workflow met un commit sur `main`, ce qui **peut**
créer un déploiement Production. Ce déploiement serait construit depuis `main`,
qui est aujourd'hui exactement le commit déjà servi (`c642d38`). Ce ne serait
donc pas un changement de code, mais un redéploiement à l'identique.

Si tu veux l'éviter complètement, dis-le avant l'étape 1 : on configure d'abord
**Vercel → Settings → Git → Ignored Build Step** pour qu'un commit ne touchant
que des `.yml` ne redéploie pas. C'est un réglage de projet, pas une
désactivation de protection.

---

## Ce qui reste vrai après tout ça

- **Je n'ai rien fusionné, rien déployé en Production.**
- **La PR #25 reste ouverte**, intacte, non fusionnée.
- **Le workflow ne fusionne jamais** (`contents: read`), ne déploie jamais, et
  refuse la Production deux fois.
- **Aucun code de la PR n'atteint le secret** : le workflow ne fait aucun
  `actions/checkout`, et le seul script exécuté vient d'un commit épinglé,
  vérifié par empreinte avant de tourner.
