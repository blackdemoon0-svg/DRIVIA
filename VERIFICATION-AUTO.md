# Vérification de la Preview — état réel, après audit

Ce document remplace la procédure en trois gestes que je t'avais donnée. Elle
n'était pas sûre. Voici pourquoi, et ce qui la remplace.

---

## Ce que l'audit a trouvé

Tu m'as demandé si `pull_request` exécute du code de la PR avec accès au secret.
**Oui.** Et en creusant, la correction que je m'apprêtais à livrer — trois jobs
isolés — n'aurait pas suffi non plus.

La documentation GitHub est explicite : `pull_request` exécute *« the workflow
file from the merge commit of the pull request »*. **Le fichier YAML lui-même
vient de la PR.** Séparer les jobs, épingler les actions, vider les `secrets:`
n'aurait rien protégé, puisque la PR écrit le YAML qui décrit ces jobs.

Détail complet, extraits de code à l'appui : **`AUDIT.md`**.

---

## Ce que j'ai fait à la place

J'ai supprimé le problème au lieu de le contenir. Le workflow **n'est plus
déclenché par un événement de pull request du tout** :

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
```

Conséquences directes :

- **Aucun commentaire, de personne, ne peut déclencher le secret.** Il n'y a
  même plus de chemin de code pour l'atteindre.
- **Le YAML est immuable par une PR.** Il vit sur `main`.
- **Aucun code du dépôt n'est exécuté dans le job qui porte le secret.** Le
  workflow ne fait aucun `actions/checkout`. Un seul fichier tourne : les
  sondes, lues à un commit épinglé et vérifiées par empreinte SHA-256 avant
  exécution.

Trois jobs, dont deux déclarent explicitement `secrets: {}` :

| Job | Secret | Ce qu'il fait |
|---|---|---|
| `collecte` | **aucun** | lit le SHA de la branche et l'URL du déploiement via l'API GitHub |
| `tests` | le contournement, seul | télécharge l'artefact épinglé, vérifie son empreinte, lance les sondes |
| `publication` | **aucun** | publie le commentaire, sans jamais posséder le secret |

---

## Ce que ça change pour toi

**Rien à faire pour l'instant.** Je ne te demande aucun geste : la procédure
précédente est périmée, et je ne veux pas que tu manipules un secret pour un
montage que tu n'as pas encore validé.

Quand tu auras relu `AUDIT.md`, la suite tient en deux constats :

1. **Le workflow doit vivre sur `main`.** Il n'agit qu'après une fusion, ou
   quand tu cliques « Run workflow » dans l'onglet Actions. Il ne peut donc pas
   vérifier la Preview *avant* la fusion — c'est le prix de la sûreté, et il
   n'est pas contournable.
2. **Le jeton reste à créer** (deux gestes, une fois), mais seulement quand tu
   auras décidé de la suite.

---

## Ce que je ne peux pas vérifier

- **Le workflow n'a jamais tourné.** Je ne peux ni créer de secret Actions ni
  déclencher un run : ces API me répondent 403. Tout est vérifié par lecture,
  par test automatique et par simulation locale — pas par une exécution réelle
  sur un runner.
- **L'URL de la Preview m'est inaccessible** : elle exige le jeton, que je n'ai
  pas et que je ne demande pas.
- **La preuve de query string reste non testée en CI.** Elle demande un second
  secret (un jeton Supabase). J'ai préféré un « non testé » explicite. Elle
  reste vérifiable à la main.

---

## Les garanties sont testées, pas affirmées

`npm run test:workflow` — 10 vérifications sur le contenu actif du YAML. Elles
échouent si quelqu'un réintroduit un `actions/checkout`, un `secrets: inherit`,
un déclencheur de PR, un `contents: write`, ou une empreinte qui ne correspond
plus au script versionné. J'ai vérifié qu'elles échouent vraiment, en
réintroduisant chaque défaut un par un.
