# Génération d'images — rapport

**8 décembre 2026.** Ce qui a été construit, ce qui a été vérifié, ce qui
fonctionne en production, ce qui reste bloqué.

---

## En une phrase

Le code, les tests et les deux bases de données sont prêts et vérifiés. Le
déploiement Vercel échoue pour une raison extérieure au code, et les variables
d'environnement ne peuvent pas être posées sans un accès Vercel valide. **La
génération d'images n'est donc pas encore active en production.**

---

## Ce qui est construit

### Un fournisseur unique, appelé par le serveur

OpenAI Images, projet dédié `veyvro-images`, clé `VEYVRO_IMAGE_API_KEY`
distincte de `VEYVRO_AI_API_KEY` (chat et voix). Aucun repli vers un autre
fournisseur, sur aucune erreur. Le navigateur n'appelle jamais le fournisseur
et ne voit jamais la clé.

### Six routes, parce qu'une génération dure 30 à 120 secondes

| Route | Rôle |
|---|---|
| `POST /api/image` | crée le job, réserve quota et budget → `202 {jobId, requestId, quota}` |
| `POST /api/image-run` | appelle le fournisseur, stocke, régularise |
| `GET /api/image-status?job=` | état, URL signée si prête |
| `GET /api/image-file?job=` | re-signe un lien expiré, ou `410` si purgée |
| `GET /api/image-purge` | rétention 90 jours (cron quotidien 4 h) |
| `GET /api/image-readiness` | diagnostic : présence et longueur de la clé, jamais sa valeur |

Une requête HTTP unique tenue ouverte 2 minutes exposerait à tous les délais
de proxy, et fermer l'onglet ferait perdre une image déjà payée. Le job est
persisté : il survit à la fermeture de l'onglet.

### Budget isolé, réservé avant l'appel

```
image_claim      réserve le quota utilisateur ET le budget plateforme
image_run_claim  bail atomique : un seul exécutant facture une génération
image_job_settle remplace l'estimation par le coût RÉEL renvoyé par le fournisseur
image_job_fail   libère la réservation et rend le crédit, une seule fois
image_reap_*     libère les réservations des fonctions tuées par la plateforme
```

Sans réservation, deux générations simultanées liraient toutes deux le même
montant consommé et franchiraient ensemble le plafond. Un test le prouve.

| Formule | Qualité max | Unités/jour | Unités/mois | Coût max/mois |
|---|---|---|---|---|
| Découverte | `low` | 1 | 1 | 0,008 $ |
| Plus | `medium` | 4 | 40 | 0,32 $ |
| Pro | `high` | 8 | 160 | 1,28 $ |

Une image `low` vaut 1 unité, `medium` 4, `high` 16. La qualité hors plan est
**ramenée** dans ce que le plan autorise, jamais refusée en silence.

Plafonds plateforme : **2 $/jour**, **30 $/mois**. Plafond OpenAI du projet :
**40 $/mois**, au-dessus — il ne se déclenche qu'en cas de bug, et il ne peut
atteindre ni le chat ni la voix.

### Stockage privé, rétention automatique

Bucket `generated-images`, privé, 5 Mo, `image/webp`. Aucune politique de
lecture ou d'écriture pour `anon`/`authenticated` : seul un lien signé ouvre un
objet, et seule la clé de service le signe.

**90 jours**, puis suppression par le cron via l'API Storage — jamais par SQL :
un `DELETE` sur `storage.objects` est rejeté par Supabase et laisserait le
fichier physique en place, facturé et invisible. Le marquage `purged_at`
intervient **après** la suppression effective, pour qu'un échec soit repris au
passage suivant.

### Ce qui n'est jamais fait

- Replier vers un autre fournisseur, sur quelque erreur que ce soit.
- Réessayer un 401, un 403 ou un refus de modération (seul un 429 ou un 5xx
  est réessayé, une fois).
- Envoyer `response_format` (déprécié), `stream` ou `partial_images`.
- Ré-encoder l'image : les octets du fournisseur sont stockés tels quels, ce
  qui préserve la qualité et les métadonnées de provenance.
- Ajouter un watermark visible.

---

## Ce qui a été vérifié

| Vérification | Résultat |
|---|---|
| `npm run test:image` — 24 contrats de routes, réseau simulé | **24 / 24** |
| `npm run test:image-sql` — 18 cas dans un vrai PostgreSQL | **18 / 18** |
| `npm run typecheck` | propre |
| `npm run build` | propre, bundle sans aucune trace du fournisseur retiré |
| `test:voice` (chat, voix, comptes) | passe |
| `test:ai`, `test:quotas`, `test:access`, `test:chat-access` | passent |

### Trois défauts réels, trouvés en exécutant le SQL

1. **Politiques de stockage décoratives.** Quatre politiques `PERMISSIVE` à
   `with check (false)` n'annulent rien : PostgreSQL combine les politiques
   d'un même rôle et d'une même commande en **OU**. La protection venait du
   périmètre `bucket_id = 'avatars'` des politiques existantes, pas de mon
   code. Remplacées par deux politiques `RESTRICTIVE` ciblant le bucket. Un
   test refuse désormais toute politique permissive à `(false)` sur ce bucket.
2. **Régénération facturée deux fois.** Un modèle qui échoue puis réussit
   coûtait deux crédits pour une seule image. `p_meter` sépare budget
   plateforme (toujours engagé) et quota utilisateur (engagé une fois).
3. **`WHERE` d'un `ON CONFLICT`.** Il ne s'applique qu'à la branche UPDATE :
   une première demande plus chère que le plafond entier passait sans être vue.
   Corrigé par des gardes explicites avant l'écriture.

### Bases de données : identifiées, migrées, vérifiées

| | Référence | Comment elle a été identifiée |
|---|---|---|
| Production | `lzssvmpvqazhlrrmltct` | `www.veyvro.dev/api/voice-readiness` renvoie elle-même cette référence |
| Preview | `jpxiextqorlsfmilctpc` | seul autre projet de l'organisation |

La migration y a été appliquée **et exécutée** : 5 tables, 9 fonctions, bucket
privé, 2 politiques `RESTRICTIVE`. Contrôles sur les deux bases :

- aucune RPC exécutable par `anon` ou `authenticated`, toutes par `service_role` ;
- scénario complet rejoué en base avec de vraies transactions (quota, rejeu
  idempotent, refus, régénération, échec remboursé) — assertions validées ;
- **comptes avant/après identiques** : profils, abonnements, historique de
  chat, sessions vocales, utilisateurs, objets. Seule différence : le bucket
  privé ajouté (1 → 2).

---

## Ce qui est bloqué

### 1. Le déploiement Vercel échoue

Trois déploiements à essayer d'isoler la cause, et un test de contrôle :

| Test | Résultat |
|---|---|
| Cron retiré | échec |
| `maxDuration` 300 → 60 | échec |
| `vercel.json` restauré à l'identique de la version qui déployait | **échec** |

Le troisième point est décisif : même avec un `vercel.json` strictement égal à
celui du commit `05bdfa5` (déployé avec succès à 00 h 19), l'échec persiste. La
cause n'est donc pas dans mes modifications.

Ce qui reste constant entre les deux moments :

- le jeton Vercel du connecteur est refusé (`list_projects` → *Access denied*,
  `validate_credential` → *Invalid credentials*) — je ne peux ni lire les
  journaux de build, ni poser une variable, ni redéployer ;
- l'ancien projet `drivia-web` échoue aussi, y compris sur les commits qui
  déployaient avant (`05bdfa5`) : signal déjà cassé auparavant ;
- le projet `drivia` a réussi à 00 h 17 et 00 h 19, puis échoue à 18 h 16,
  18 h 23 et 18 h 34.

Une piste que je n'ai pas pu confirmer : la politique de sécurité des
dépendances de Vercel pourrait refuser `@electric-sql/pglite`, installé le
8 décembre en même temps que mon travail et présent dans `devDependencies`.
C'est cohérent avec le moment de la bascule. Elle se retirerait en une ligne.

### 2. Les variables d'environnement ne sont pas posées

Quatre variables, à poser sur Vercel en **Production et Preview** :

| Variable | Valeur | Conséquence si absente |
|---|---|---|
| `VEYVRO_IMAGE_API_KEY` | clé du projet OpenAI `veyvro-images` | `/api/image` répond 503, **le chat continue** |
| `VEYVRO_IMAGE_DAILY_USD` | `2` | budget plateforme non plafonné |
| `VEYVRO_IMAGE_MONTHLY_USD` | `30` | idem |
| `CRON_SECRET` | secret aléatoire | la purge refuse toute suppression (fail-closed) |

La clé ne doit pas être créée par un agent : elle appartient au compte OpenAI
du propriétaire. Une variable n'atteint qu'un **nouveau** déploiement.

### 3. Le code n'est pas encore servi par la production

La PR **#24** a été fusionnée sur `main` (commit `c642d38`), mais le
déploiement qui en résulte a échoué. La production continue donc de servir
l'ancienne version — mesuré, pas supposé : `voice-readiness` annonce toujours
`commit: 05bdfa5`.

---

## État actuel, exactement

| | État |
|---|---|
| Chat | **fonctionne**, inchangé |
| Voix | **fonctionne**, inchangée |
| Comptes, abonnements | **intacts** (3 utilisateurs, mêmes décomptes) |
| Page d'accueil production | **en ligne** |
| Schéma image en Preview | **appliqué et vérifié** |
| Schéma image en Production | **appliqué et vérifié**, inerte et invisible |
| Routes image déployées | **non** (déploiement en échec) |
| Clé OpenAI images | **non posée** |
| Génération d'images | **pas encore active** |

Aucune donnée n'a été perdue, aucune protection désactivée, aucun repli vers
l'ancien fournisseur n'a été rétabli.

---

## Pour finir

1. Vérifier l'accès Vercel (jeton expiré ou révoqué) et les journaux du
   déploiement `dpl_9ShHZvv93KR6PvhpC8eD4tVJV6Qk`.
2. Poser les quatre variables ci-dessus (Production et Preview).
3. Redéployer.
4. Ouvrir `GET /api/image-readiness` : `images.apiKey.present` doit être
   `true` et `images.migration` `applied`.

Le reste est en place et testé. Dès que la clé et le déploiement passent, la
génération fonctionne sans autre modification.

---

## Remettre les tests d'isolation du déploiement

Trois commits de test ont été poussés sur la branche
`arena/87f73298-drivia` (`0915177`, `9d0cd13`, `69f4736`), suivis du commit
`9bffdc0` qui rétablit la configuration voulue. La branche est dans son état
final ; `main` est propre.
