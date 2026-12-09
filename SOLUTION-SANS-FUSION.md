# Vérifier avant de fusionner, sans que la PR fournisse du code au secret

Objectif : tester la vraie Preview de la branche, avant fusion, sans fusionner,
sans toucher à la Production, sans donner de secret à du code de la PR.

Ce document dit ce qui est **déjà vrai**, ce qui **manque**, et les deux seuls
chemins possibles. Il ne contourne aucune protection.

---

## 1. Ce qui est déjà en place, et vérifié

La Preview de la branche **existe déjà**, et c'est celle de la tête de branche :

```
Preview – drivia, commit 4f8d7ce
https://drivia-h85p51itm-blackdemoon0-2303s-projects.vercel.app
```

Vercel déploie chaque branche poussée, sans fusion. Rien à faire : le point 1 de
ta liste est satisfait par le simple fait que la branche existe.

**Et le chiffre qui compte** : sur les 12 derniers commits de `main`, seuls les
**merges** ont produit un déploiement Production. Aucun commit intermédiaire.
Un push sur `main` qui ne serait pas un merge reste donc une zone d'incertitude
— voir la section 5.

---

## 2. La limite qui décide de tout : `workflow_dispatch` refuse le YAML d'une branche

C'est le cœur du problème, et il faut le dire nettement.

Tu proposes un « workflow de confiance sur `main` qui récupère le SHA de la PR ».
L'idée est bonne, mais GitHub impose une contrainte : **le fichier de workflow
qu'un `workflow_dispatch` exécute est celui de la référence dispatchée.**

Si on dispatch sur `main`, on exécute le YAML de `main`. Il faut donc qu'il y
soit — donc qu'il soit fusionné. Si on dispatch sur la branche, on exécute le
YAML de la branche, donc du code de la PR : exactement ce que tu refuses.

Il n'y a pas de troisième option. Un workflow ne peut pas être à la fois « de
confiance » et « pas encore sur la branche par défaut ».

Et je ne peux pas contourner cela : **mon jeton n'a pas la permission
`workflows`**. Vérifié à l'instant, en tentative réelle :

```
! [remote rejected] refusing to allow a GitHub App to create or update
  workflow `.github/workflows/_permtest.yml` without `workflows` permission
```

---

## 3. Deuxième limite : je ne peux pas exécuter les tests du point 2 à ta place

Mon bac à sable atteint GitHub, mais **pas Vercel** :

```
DNS      : 216.198.79.195  (résolution OK)
TLS      : OpenSSL SSL_connect: SSL_ERROR_SYSCALL
vercel.com            → 000
github.com            → 200
```

Aucune requête vers `*.vercel.app` ne peut partir d'ici. Un runner GitHub, lui,
le peut. C'est pourquoi la solution passe par un workflow, et pas par moi.

---

## 4. Le chemin A — le workflow de confiance (le plus solide)

Sur `main`, un fichier dont l'architecture a été auditée (`AUDIT.md`) :

| Job | Secret | Ce qu'il fait |
|---|---|---|
| `collecte` | **aucun** | lit le SHA de la branche et l'URL exacte du déploiement via l'API GitHub |
| `tests` | le contournement, **seul** | télécharge un artefact **épinglé** (commit + SHA-256), vérifie l'empreinte, lance les sondes |
| `publication` | **aucun** | publie le commentaire |

La propriété qui répond à ton point 5 : **aucun `actions/checkout`**. Aucun code
du dépôt n'entre dans l'espace de travail — ni de la branche, ni même de `main`.
Un seul fichier tourne, et il vient d'un commit épinglé.

Point important pour ton cas : **il n'inspecte pas la PR**. Il prend une branche
en entrée (par défaut la nôtre) et teste *son* déploiement. Aucune métadonnée,
aucun fichier de la PR n'entre dans le job qui porte le secret. Le point 5 tient
par construction, pas par filtrage.

La couverture, dans `scripts/verify-preview.mjs` — 34 sondes, dont :

- **les 12 fonctions** (section « 2 bis », ajoutée pour ta demande) : chacune est
  interrogée avec une méthode qu'elle refuse, ce qui la prouve vivante sans rien
  déclencher. Une fonction absente est distinguée d'un routage cassé ;
- **le routage `request.path`** : `image-readiness` doit répondre 200 et non
  `unknown_route` ; `image-file`, `image-status` doivent être servis ;
- **les paramètres** : avec un jeton Supabase (sinon « non testé », voir plus bas) ;
- **chat et voix** : `/api/voice-readiness` en 200, `/api/chat` en 401 avant tout
  appel au fournisseur ;
- **la Production** refusée deux fois, et le commit servi comparé au commit attendu.

**Ce qu'il faut accepter :** le YAML doit être sur `main` pour exister. C'est le
prix de la sûreté. Et pousser ce fichier sur `main` **peut** créer un
déploiement Production, puisque `main` est la branche de production. Plus bas,
la mitigation.

---

## 5. Le risque du chemin A, chiffré

Ce que je sais :

- un push sur `main` **peut** produire un déploiement Production ;
- sur les 12 derniers commits, seuls les merges l'ont fait — mais l'échantillon
  est petit, et je ne peux pas garantir la règle ;
- le déploiement se construit depuis le commit poussé. Ici, `main` est
  exactement le commit déjà servi en Production (`c642d38`).

Ce que ça implique : si je pousse sur `main` un commit qui ne change **que** le
YAML, la Production serait reconstruite **au même code applicatif**. Ce n'est pas
une modification de Production, mais c'est un redéploiement à l'identique.

**Mitigation, et c'est important : je ne pousserai pas sur `main`.** Tu peux
poser le fichier toi-même par l'interface GitHub (bouton « Add file »), ce qui
revient au même techniquement mais te laisse la main sur le moment.

Alternative si tu ne veux aucun redéploiement : **Vercel → Settings → Git →
Ignored Build Step**, avec une condition qui saute le build quand seuls des
fichiers `.yml` changent. C'est un réglage de projet, pas une désactivation de
protection.

---

## 6. Le chemin B — zéro geste de ta part sur GitHub

Tu ouvres le lien, tu regardes. Rien à installer, rien à copier, aucune console.

**La page existe déjà** : `https://<preview>/diagnostic-audio`. Elle interroge
`/api/voice-readiness` toute seule et affiche le commit et l'environnement du
déploiement. C'est ta preuve d'identité et la preuve que la voix répond.

Deux conséquences à connaître :

- **Le problème du décalage d'URL.** Ce lien ne passe que si ta session Vercel
  est active. Or c'est toi l'utilisateur de l'application : ta session est
  active en permanence. Ce n'est pas un jeton, c'est ta connexion habituelle.
- **La page de diagnostic ne teste pas les 6 routes d'image.** Elle ne couvre
  donc que les points 4 et une partie du 3. Je peux élaborer une page de
  diagnostic images, si ce chemin est celui que tu choisis — mais elle serait
  ajoutée à la branche, donc déployée en Preview seulement.

---

## 7. Ce qui manque, quoi qu'il arrive

**Aucun chemin ne prouve la conservation des paramètres (`?job=`) depuis un job
de CI sans un second secret.** La route `/api/image-status` valide
l'authentification **avant** de lire le paramètre : sans jeton, elle répond 401
et il n'y a rien à conclure. Le script le dit honnêtement — « non testé » —
plutôt que d'inventer un résultat.

Deux façons de le couvrir :

- ajouter `VERIFY_SUPABASE_TOKEN` comme second secret, et retirer `--skip-query` ;
- ou le vérifier à la main, une fois, avec ta session.

C'est un choix de ta part, pas une décision technique.

---

## 8. Ce que je ne ferai pas

- **Désactiver la protection Vercel.** Tu l'as exclu, et c'est la bonne décision.
- **Fusionner #25.** Rien n'a été fusionné, rien ne le sera sans ton accord.
- **Pousser sur `main`** pour poser le workflow : c'est ta décision, pas la mienne.
- **Déployer en Production** quoi que ce soit.

---

## En une ligne

Le point 5 est tenu par le seul montage solide que j'aie trouvé — artefact
épinglé, zéro checkout — mais il exige que le YAML vive sur `main`. Si ce prix
te convient, dis-le et je prépare le fichier pour que tu le poses en un clic. Si
tu ne veux toucher à rien, le chemin B te donne les points 1 et 4 tout de suite,
et je peux étendre la page de diagnostic aux images.
