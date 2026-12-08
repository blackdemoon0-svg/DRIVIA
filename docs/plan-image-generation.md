# VEYVRO — Génération d'images OpenAI : prérequis et plan d'exécution (v4, verrouillée)

**Option A validée.** Statut : **prérequis soumis — aucune exécution.**
Aucune migration, aucune modification de code, aucun déploiement n'a été effectué.

Branche `arena/87f73298-drivia` · base `05bdfa5` · 2026-12-08
Remplace la v3. Audit d'origine : `docs/audit-image-generation.md`.

Sources : **[code]** lu dans le dépôt · **[docs OpenAI]** · **[docs Vercel]** · **[docs Supabase]** ·
**[prod]** `veyvro.dev` · **[NON VÉRIFIÉ]** à confirmer avant de coder.

---

## 0. Les 7 verrous, et ce que chacun change réellement

| # | Ton exigence | Ce que ça change dans le plan | Preuve |
|---|---|---|---|
| 1 | `VEYVRO_AI_API_KEY` jamais modifiée, **exclusivement** chat + voix | **Le repli sur la clé de chat est supprimé.** En v3, la route utilisait `VEYVRO_AI_API_KEY` si la clé image manquait. Avec « exclusivement », c'est interdit : désormais `VEYVRO_IMAGE_API_KEY` **requise**, sinon `503 missing_image_api_key` | tests 51, 55 |
| 2 | Clé image strictement côté serveur | 5 verrous : aucun préfixe `VITE_`, lue uniquement dans `server/image/*` + `api/image*.ts`, marquée *Sensitive* dans Vercel, jamais dans une réponse ni un log, diagnostic en présence/longueur | tests 52, 53, 54 |
| 3 | Aucun fallback | Inchangé depuis la v3. `pollinations` absent du code **et** du bundle. Échec OpenAI ⇒ erreur claire + « Réessayer » | tests 25, 26 |
| 4 | 90 jours + **suppression automatique** | **Nouveau.** La purge manuelle devient un **cron Vercel quotidien** (`api/image-purge.ts`). Deux contraintes découvertes imposent la conception (§ 9) | tests 56-60 |
| 5 | Budget images isolé | Inchangé, plus strict : tables dédiées, compte de clé distinct, plafond de projet distinct | tests 41-45 |
| 6 | Tests prouvant chat + voix quand budget image épuisé | Tests 41/42 (fonctionnels) + 43 (statique) + **procédure de recette production** (§ 14.5) | tests 41-45 |
| 7 | Rien avant présentation | Ce document. Phase 0 = **tes actions**, pas les miennes | § 2, § 15 |

**Préférences confirmées et verrouillées** : Option A · Flare par défaut · Sunburst après sonde ·
qualité `medium` · stockage privé · 90 jours avec purge automatique · aucun watermark visible.

### 0.1 Deux contraintes externes qui ont modifié la conception

**(a) La suppression doit passer par l'API Storage, jamais par SQL.** Supabase a rendu les
`DELETE` directs sur `storage.objects` **rejetés inconditionnellement** par un trigger, parce
qu'ils laissaient les fichiers physiques orphelins (facturés, invisibles). La purge utilise donc
`storage.from('generated-images').remove([...])` avec la clé de service. *(docs Supabase, guide
« Deleting Objects » : « Deleting objects should always be done via the Storage API and NOT via a
SQL query »)* **[docs Supabase]** — test 59 interdit la forme SQL.

**(b) Cron Vercel : disponible sur tous les plans, une fois par jour sur Hobby.** Donc la purge
automatique ne demande **aucun changement de plan** : `0 4 * * *` suffit. Précision Hobby ±59 min,
ce qui est sans conséquence pour une rétention de 90 jours. *(docs Vercel « Cron Jobs — Usage &
Pricing »)* **[docs Vercel]**

---

## 1. Architecture en une page

**Un seul fournisseur, une seule clé image, un seul projet OpenAI.**

```
Navigateur
   │  POST /api/image          ← crée le job, réserve quota + budget     (15 s)
   ├─ POST /api/image-run      ← appelle OpenAI, stocke, régularise       (300 s)
   ├─ GET  /api/image-status   ← interroge                                (10 s)
   └─ GET  /api/image-file     ← re-signe une URL expirée, ou 410 expiré   (10 s)

   Vercel Cron (04:00 UTC, quotidien)
   └─ GET  /api/image-purge    ← supprime > 90 jours (API Storage) + libère les baux morts
```

| Route | Rôle | Auth | `maxDuration` |
|---|---|---|---|
| `POST /api/image` | crée, réserve, répond `202 {jobId, quota}` | `authorizeRequest()` — **la même que `/api/chat`** | 15 s |
| `POST /api/image-run` | exécute, upload, régularise | interne (bail + `jobId`) | **300 s** |
| `GET /api/image-status` | état + URL signée | session, propriétaire | 10 s |
| `GET /api/image-file` | 302 vers URL fraîche, ou **410** si purgée | session, propriétaire | 10 s |
| `GET /api/image-purge` | rétention 90 j + baux expirés | `CRON_SECRET` | 300 s |

Clé image : `VEYVRO_IMAGE_API_KEY`, lue **uniquement** par `server/image/provider.ts`.
Aucun SDK. `fetch` natif. Aucune file tierce. Aucun second système d'authentification.

---

## 2. PRÉREQUIS — ce que je dois constater avant d'écrire la première ligne

Huit constats. Six dépendent de toi, deux de moi. **Aucun ne modifie quoi que ce soit.**

| # | Constat | Comment | Réponse attendue | Qui | Bloquant ? |
|---|---|---|---|---|---|
| **P1** | Vérification d'organisation OpenAI | `platform.openai.com` → Settings → Organization → General | `Verified`. Si non : l'accès aux modèles GPT Image peut renvoyer 403 **[docs OpenAI]** | toi | **oui** |
| **P2** | Accès réel à `gpt-image-2.6-flare` | `npm run ai:images` (liste) puis `--smoke` (1 image `low`, ~0,008 $) | `200` + image. C'est la **seule** preuve fiable | moi, après ton feu vert | **oui** |
| **P3** | Accès réel à `gpt-image-2.6-sunburst` | idem, ciblé | `200` ou `403` — un refus n'est pas bloquant (Flare reste seul) | moi | non |
| **P4** | Durée maximale d'une URL signée | `createSignedUrl(path, 2592000)` sur ce projet | `2592000` accepté, sinon 7 j + route ④ | moi | **oui** |
| **P5** | Confirmation d'e-mail active | Supabase → Authentication → Providers → Email | activée (borne l'abus multi-comptes) | toi | recommandé |
| **P6** | Plan Vercel | dashboard → Settings → Plan | Hobby suffit (300 s max de fonction, cron quotidien) | toi | non |
| **P7** | `VEYVRO_AI_API_KEY` présente en **Preview** | Vercel → Settings → Environment Variables (le connecteur refuse cette lecture) | présente, non modifiée | toi | **oui pour P8** |
| **P8** | Projet OpenAI `veyvro-images` créé + clé générée | § 3 | clé `sk-proj-…` en main | toi | **oui** |

**P1 → P4 conditionnent la conception.** Si P4 refuse 30 jours, la route ④ devient indispensable
au lieu d'être un filet ; si P1 échoue, tout s'arrête là.

### 2.1 Les deux scripts de diagnostic (livrés, autonomes)

| Script | Tranche | Coût | Écritures |
|---|---|---|---|
| `npm run ai:images` | P2 (liste), P3 (liste), P8 (clé acceptée) | **0 $** | aucune |
| `npm run ai:images -- --smoke` | **P2 réellement** — une image `low` | ~0,008 $ | aucune |
| `npm run ai:images -- --smoke --model=gpt-image-2.6-sunburst` | **P3 réellement** | ~0,008 $ | aucune |
| `npm run diag:images` | P4 (signature 30 j), P5 (confirmation d'e-mail), P8, bucket, budgets | 0 $ | **aucune** |
| `npm run diag:images -- --remote=https://<preview>.vercel.app` | **P7 en conditions réelles** (clé du chat présente sur *ce* déploiement) | 0 $ | aucune (lecture seule) |

**Garanties intégrées aux deux scripts :**

- ils ne lisent **que** `VEYVRO_IMAGE_API_KEY` et, pour le diagnostic, `SUPABASE_*` ; **aucun repli
  sur `VEYVRO_AI_API_KEY`** pour les images. `ai:images` s'arrête avec un code 2 si la clé image
  manque, plutôt que d'emprunter celle du chat ;
- ils n'affichent, ne transmettent et ne journalisent **jamais** une valeur de clé : seulement
  présence et longueur, plus une fonction `redact()` qui masque toute occurrence accidentelle
  (`sk-…`, JWT) ;
- le diagnostic est en **lecture seule** : aucun `POST` sur les RPC, aucun objet créé, aucun bucket
  modifié, `select=*&limit=0` partout ;
- aucun appel au fournisseur d'images par le diagnostic : il ne peut pas dépenser un centime.

**Ce que la sonde `--smoke` mesure en plus de l'accès** : `usage.output_tokens` de la réponse
réelle. C'est la donnée qui validera (ou corrigera) la grille d'unités du § 8.2 avant la phase 5.

### 2.2 P6, non interrogeable par script

Le plan du projet Vercel n'est pas exposé par l'API que je peux atteindre. À constater dans
**Settings → Plan** : Hobby suffit (300 s de fonction, cron quotidien à ±59 min). Pro seulement si
vous voulez des fonctions de 800 s ou un cron plus fréquent.

---

## 3. Configuration OpenAI — projet dédié `veyvro-images`

À faire **une fois**, dans cet ordre. Compte ~10 minutes.

### 3.1 Créer le projet

1. `platform.openai.com` → sélecteur de projet (haut gauche) → **Create project**.
2. Nom : **`veyvro-images`**.
3. Créer. Relever le **project id** (`proj_…`) — il sert à vérifier que les coûts atterrissent au
   bon endroit.

> Un projet OpenAI est une **frontière de facturation et de limite**. C'est exactement l'objet
> dont on a besoin : les images y sont comptabilisées séparément du chat et de la voix, et un
> plafond posé ici ne peut pas les atteindre **[docs OpenAI]**.

### 3.2 Poser le plafond de 40 $/mois sur CE projet

1. Projet `veyvro-images` → **Limits**.
2. Section **Spend** → **Edit spend limit**.
3. **Monthly spend limit : `40`**.
4. **Enforce a hard limit : ON** ← sans cette case, ce n'est qu'une alerte.
5. Save.

Effet : au-delà de 40 $ dans le mois, les requêtes faites avec ce projet renvoient `429`
`project_spend_limit_exceeded`. **Le chat et la voix ne sont pas dans ce projet : ils ne sont pas
concernés.** *(« A project hard limit applies only to API traffic billed to that project »)*
**[docs OpenAI]** Deux réserves honnêtes : l'application n'est pas instantanée (un léger
dépassement est possible), et le plafond est **mensuel** — d'où les budgets quotidiens en
Postgres (§ 8).

### 3.3 Restreindre le projet aux modèles d'image

Projet → **Limits** → **Model usage** : n'autoriser que les modèles `gpt-image-*`.
Défense en profondeur : si la clé image fuyait, elle ne pourrait **pas** appeler les modèles de
chat ou de voix. En cas de refus d'un modèle d'image en phase 5, l'ajuster.

### 3.4 Créer deux clés, pas une

| Clé | Nom | Usage | Pourquoi |
|---|---|---|---|
| Preview | `veyvro-image-preview` | déploiements Preview | les Preview sont plus exposées ; tu peux la révoquer sans toucher la Production |
| Production | `veyvro-image-prod` | Production | |

Les deux vivent dans `veyvro-images` et partagent donc le même plafond de 40 $. Créer via
**Projet → API keys → Create new secret key**. La valeur n'est **affichée qu'une fois** : la
copier directement dans le gestionnaire de mots de passe, jamais dans un fichier du dépôt.

### 3.5 Ce qu'il ne faut PAS faire

| ❌ | Pourquoi |
|---|---|
| Plafond dur sur l'**organisation** | arrête chat **+** voix **+** images (`organization_spend_limit_exceeded`) |
| Plafond sur `VEYVRO_AI_API_KEY` | arrête chat et voix — c'est précisément ce que tu interdis |
| Plafond par clé en plus du projet | redondant ; le projet couvre déjà |
| Révoquer ou recréer `VEYVRO_AI_API_KEY` | aucune raison, aucun bénéfice |
| Mettre les clés dans le dépôt / `.env` versionné | `.gitignore` doit couvrir `.env*` |

### 3.6 Ce qu'on fait à la place au niveau organisation

**Alertes de dépense** (notifications, elles n'arrêtent rien) : Organization → Limits → Spend →
alertes à **25 $**, **50 $**, **100 $**. Tu es prévenu avant que quoi que ce soit ne s'arrête.

Optionnel, si tu veux un filet de sécurité ultime : un plafond dur d'**organisation** très haut
(150 $) qui ne se déclenche qu'en catastrophe. Je ne le recommande pas par défaut : il arrêterait
aussi le chat et la voix.

---

## 4. Configuration Vercel — la clé en Preview, puis en Production

### 4.1 Les variables, par environnement

| Variable | Preview | Production | Sensible ? | Rôle |
|---|---|---|---|---|
| `VEYVRO_AI_API_KEY` | **existe — ne pas toucher** | **existe — ne pas toucher** | déjà | chat + voix |
| `VEYVRO_IMAGE_API_KEY` | **clé `preview`** | **clé `prod`** | **oui** | images uniquement |
| `VEYVRO_IMAGE_MODEL` | `gpt-image-2.6-flare` (en phase 5) | idem | non | absent ⇒ images en 404 |
| `VEYVRO_IMAGE_QUALITY` | facultatif | facultatif | non | défaut `medium` |
| `VEYVRO_IMAGE_DAILY_USD` | facultatif | facultatif | non | défaut `2` dans le code |
| `VEYVRO_IMAGE_MONTHLY_USD` | facultatif | facultatif | non | défaut `30` |
| `VEYVRO_IMAGE_STORAGE_BUCKET` | facultatif | facultatif | non | défaut `generated-images` |
| `CRON_SECRET` | — | **oui** | **oui** | protège `/api/image-purge` |

**Aucune variable ne porte le préfixe `VITE_`.** C'est la garantie mécanique que Vite ne peut pas
l'injecter dans le bundle : seules les variables `VITE_*` sont exposées au navigateur **[code]**.
Test 53 le vérifie.

### 4.2 Poser la clé en Preview (d'abord)

1. Vercel → projet **VEYVRO** → **Settings** → **Environment Variables**.
2. **Add New** :
   - Key : `VEYVRO_IMAGE_API_KEY`
   - Value : la clé `veyvro-image-preview`
   - Environments : **Preview uniquement** (décocher Production et Development)
   - **Sensitive : ON** → la valeur devient illisible après enregistrement
3. Save.

*Astuce* : le champ Preview accepte un ciblage par branche. Si tu veux que la clé ne serve qu'à la
branche de recette, cible `arena/87f73298-drivia`. Sinon, toutes les Preview l'auront — c'est
acceptable, elles partagent le plafond de 40 $.

4. Ajouter `VEYVRO_IMAGE_MODEL` = `gpt-image-2.6-flare`, **Preview uniquement**.
5. **Redéployer** : Deployments → le dernier → `⋯` → **Redeploy**. *Une variable n'atteint jamais
   un déploiement existant.*

### 4.3 Vérifier en Preview, sans rien risquer

| Contrôle | URL | Attendu |
|---|---|---|
| Diagnostic | `GET /api/image-readiness` | `{configured:true, key:{present:true, source:"VEYVRO_IMAGE_API_KEY", length:…}, model:"gpt-image-2.6-flare", reachable:true}` — **jamais** la valeur |
| Chat intact | envoi d'un message | réponse normale, comme aujourd'hui |
| Voix intacte | `GET /api/voice-readiness` | `ready:true`, inchangé |
| Images | « Génère une image de BMW M3 E46 » | une image réelle |

**Protection des Preview** : Vercel → Settings → **Deployment Protection** → activer
*Vercel Authentication*. Sans cela, une URL de Preview publique peut consommer le budget image.
Recommandé dès que la clé est posée en Preview.

### 4.4 Passer en Production (seulement après la recette Preview)

1. Ajouter `VEYVRO_IMAGE_API_KEY` avec la clé `veyvro-image-prod`, **Production uniquement**.
2. Ajouter `CRON_SECRET` (Production) : une chaîne aléatoire de 32+ caractères, par ex. produite
   par `openssl rand -hex 32`. Vercel l'envoie automatiquement en `Authorization: Bearer …` aux
   invocations de cron.
3. Ajouter `VEYVRO_IMAGE_MODEL` (Production).
4. **Redéployer**.
5. Contrôles : `/api/image-readiness`, chat, voix, une image, puis `GET /api/image-purge` **sans**
   secret → `401` (preuve qu'il est protégé).

### 4.5 Le cron

`vercel.json` (fichier, phase 3) :

```json
"crons": [{ "path": "/api/image-purge", "schedule": "0 4 * * *" }]
```

Hobby : une exécution par jour, précision ±59 min, sans surcoût au-delà des invocations de
fonction **[docs Vercel]**. Les crons ne s'exécutent qu'en **Production** — c'est voulu.

### 4.6 Rollback, sans jamais toucher au chat

| Besoin | Action | Effet |
|---|---|---|
| Désactiver les images | supprimer `VEYVRO_IMAGE_MODEL` → redéployer | `404 not_configured`, chat et voix intacts |
| Couper court | supprimer `VEYVRO_IMAGE_API_KEY` → redéployer | `503 missing_image_api_key`, chat et voix intacts |
| Révoquer une clé compromise | OpenAI → projet → révoquer ; poser la nouvelle dans Vercel | images seules |
| Tout arrêter côté images | plafond projet à 0 | images seules |

Dans les quatre cas, **`VEYVRO_AI_API_KEY` n'est jamais concernée**.

---

## 4.7 Cloisonner Preview et Production : le plafond de 40 $ ne doit pas être un point de défaillance partagé

Ta question est juste, et la v4 y répondait mal. Un plafond **par projet** protège du chat et de la
voix, mais il est **partagé par toutes les Preview et la Production** si tout le monde utilise
`veyvro-images`. Une Preview bavarde — tests répétés, boucle de recette, URL publique aspirée —
pourrait donc consommer les 40 $ et **arrêter la Production** : le risque que tu voulais éviter
réapparaît, déplacé d'un cran.

### Les quatre mesures, de la plus forte à la plus simple

| # | Mesure | Ce que ça garantit | Coût |
|---|---|---|---|
| **1** | **Plafond de dépense PAR CLÉ**, en plus du projet | chaque clé (Preview, Production) a **son propre** plafond mensuel : Preview épuisée ⇒ Production intacte | gratuit |
| **2** | **Deux clés, deux plafonds** : Preview 10 $, Production 30 $ | 10 + 30 = 40 ⇒ le plafond de projet ne sert plus que de filet ultime | gratuit |
| **3** | **Restreindre la clé Preview à la branche de recette** | les autres Preview ne peuvent pas générer | gratuit |
| **4** | **Deployment Protection** sur Preview | une URL de Preview n'est pas publique | dépend du plan |

**Recommandation : 1 + 2 + 4.** La mesure 3 est un raffinement si vous préférez que seule
`arena/87f73298-drivia` puisse générer.

Mécanisme de la mesure 1 — documentation OpenAI : un plafond de clé « applies only to requests made
with that key. Other keys can continue unless another applicable limit blocks them » **[docs
OpenAI]**. Les plafonds s'empilent : le plus bas des trois (clé, projet, organisation) s'applique.

### Configuration exacte

| Clé | Projet | Plafond **de clé** | Plafond **de projet** |
|---|---|---|---|
| `veyvro-image-preview` | `veyvro-images` | **10 $/mois** | 40 $/mois (partagé, filet) |
| `veyvro-image-prod` | `veyvro-images` | **30 $/mois** | idem |
| `VEYVRO_AI_API_KEY` | *(inchangé)* | **aucun** | **aucun** |

Dans OpenAI : `veyvro-images` → **API keys** → éditer la clé → **Monthly spend limit → Set hard
limit** → saisir le montant → Save.

Budget Postgres image : **2 $/jour** et **30 $/mois**. La chaîne s'emboîte sans se contredire :

```
jour 2 $  <  mois 30 $  <  clé prod 30 $  <  projet 40 $  <  org (alertes only)
```

Aucun seuil ne peut être atteint par surprise avant celui qui le précède.

### Le cas où la Production suffoque quand même

Si Production + Preview atteignent 30 $ en cours de mois, Postgres refuse les nouvelles images
(`platform_budget`) **avant** qu'OpenAI ne coupe. Le message est explicite, la voie de sortie
connue : relever le budget Postgres, ou attendre le 1er du mois, ou révoquer la clé Preview.

Et surtout : **dans tous ces cas, le chat et la voix ne sont pas touchés** — ni par un plafond de
clé image, ni par un plafond de projet, ni par `image_spend`.

### Une limite à assumer

Deux clés dans le même projet partagent le plafond de projet. Si tu voulais une isolation
**totale** (Preview incapable d'affecter la Production, quel que soit le montant), il faudrait
**deux projets OpenAI** — un par environnement. Je ne le propose pas : cela complique la
facturation, double la configuration, et les plafonds de clé ci-dessus suffisent en pratique. Si
tu préfères l'isolation stricte, c'est une ligne à changer : `veyvro-images-preview` +
`veyvro-images-prod`, chacun avec son plafond.

---

## 4.8 Surveiller le cron de purge

Une purge qui échoue en silence est pire qu'une purge absente : des images restent au-delà de la
durée annoncée, et une obligation de rétention devient un manquement **invisible**. Quatre niveaux,
du moins cher au plus complet.

### Niveau 1 — La réponse du cron est un rapport, et un code d'erreur

`GET /api/image-purge` répond **200** avec un corps exploitable :

```json
{ "ok": true, "scanned": 12, "removed": 12, "failed": 0, "reaped": 1,
  "deferred": 0, "oldestPendingDays": 91, "durationMs": 1840 }
```

`ok:false` et un statut non-200 dans trois cas : lots en échec (`failed > 0`), arriéré qui ne
diminue pas (`deferred > 0`), ou suppression devenue impossible. Vercel enregistre le statut de
chaque invocation : un non-200 est visible dans l'onglet **Cron Jobs**, sans outil supplémentaire.

### Niveau 2 — Un rapport persistant, lisible sans ouvrir Vercel

Nouvelle table `image_purge_runs (id, started_at, finished_at, scanned, removed, failed, reaped, ok)`,
alimentée à la fin de chaque exécution. Le diagnostic `node scripts/diag/image-readiness.mjs`
affiche alors :

- la date de la **dernière exécution réussie** ;
- le nombre de **jours depuis** — alerte si > 2 ;
- les jobs éligibles **non encore purgés** (`settled_at < J-90 AND purged_at IS NULL`).

C'est la mesure la plus utile : elle détecte à la fois le cron qui ne tourne plus **et** celui qui
tourne sans supprimer.

### Niveau 3 — Alerte par e-mail

Vercel ne notifie pas les échecs de cron. La voie sans nouvel outil : le cron envoie un e-mail
récapitulatif s'il détecte une anomalie, via le fournisseur d'e-mail déjà utilisé par Supabase Auth
— aucune dépendance nouvelle. Fréquence : uniquement en cas d'anomalie, pour ne pas devenir du bruit
que l'on ignore.

### Niveau 4 — Garde-fou de non-silence

Test automatisé (n° 62) : **une règle de purge simulée sur 200 jobs échoue ⇒ le rapport contient
`ok:false`**, et la ligne `image_purge_runs` est écrite quoi qu'il arrive. Un cron qui plante avant
d'écrire est ainsi distingué d'un cron qui écrit « rien à faire ».

### Ce que la surveillance ne peut pas couvrir

Si **Vercel n'invoque pas** le cron du tout (projet en pause, plan rétrogradé, cron supprimé de
`vercel.json`), aucun code côté serveur ne peut le signaler — rien ne s'exécute. D'où le niveau 2 :
la **date de dernière exécution réussie** est le seul détecteur fiable, et elle doit être consultée.
Une revue mensuelle du diagnostic suffit pour un lancement.

---

## 5. Configuration Supabase

1. **Appliquer la migration** (§ 7) : `supabase db push --linked`, ou l'éditeur SQL avec le fichier
   entier. Additive, idempotente, rejouable. **Aucun `drop`, aucun `alter`** sur l'existant.
2. **Vérifier le bucket** `generated-images` : **Private**, 5 Mo, `image/webp` + `image/png`.
3. **Vérifier** que la limite globale de taille du projet (Free : 50 Mo) est ≥ 5 Mo.
4. **Diagnostic** : `npm run test:image-sql` (PGlite) puis `node scripts/diag/image-readiness.mjs`
   — 0 crédit OpenAI consommé.
5. **Rien d'autre.** Aucune table existante touchée, bucket `avatars` intact, `preview_usage`
   intact.

---

## 6. Sécurité de la clé image, côté serveur uniquement

Cinq verrous, chacun avec sa preuve.

| # | Verrou | Mécanisme | Preuve |
|---|---|---|---|
| 1 | Jamais exposée au navigateur | nom sans préfixe `VITE_` ⇒ Vite ne l'injecte pas | test 53 : `grep VITE_IMAGE_API_KEY` = 0 |
| 2 | Lue à un seul endroit | `server/image/provider.ts` uniquement, via `process.env` | test 52 : `grep` dans `src/` = 0 occurrence |
| 3 | Illisible dans Vercel | *Sensitive* à la création | action § 4.2 |
| 4 | Jamais renvoyée ni journalisée | erreurs classifiées, corps OpenAI tronqué en log serveur, réponse générique | test 54 : aucun `sk-` ni JWT dans corps/en-têtes/logs |
| 5 | Diagnostic sans valeur | `present` + `length` + `source` seulement, comme `/api/voice-readiness` **[prod]** | test 55 |

Et une conséquence du verrou 1 de ta liste : **aucun repli sur `VEYVRO_AI_API_KEY`**. Si la clé
image manque, la génération s'arrête — le chat, lui, continue. C'est plus sûr que de « marcher
quand même » en empruntant la clé du chat.

---

## 7. Migration

`supabase/migrations/20261208120000_image_generation.sql` — additive, idempotente, `begin;…commit;`.

### 7.1 Tables

```sql
create table if not exists public.image_usage_day (
  user_id uuid not null references auth.users (id) on delete cascade,
  usage_day date not null,
  units integer not null default 0,
  images integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint image_usage_day_pkey primary key (user_id, usage_day),
  constraint image_usage_day_units_positive check (units >= 0)
);

create table if not exists public.image_usage_month (
  user_id uuid not null references auth.users (id) on delete cascade,
  usage_month date not null,
  units integer not null default 0,
  images integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint image_usage_month_pkey primary key (user_id, usage_month),
  constraint image_usage_month_units_positive check (units >= 0)
);

create table if not exists public.image_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  prompt text not null, size text not null, quality text not null, model text not null,
  cost_units integer not null,
  reserved_usd numeric(10, 6) not null,
  status text not null default 'queued',
  attempts integer not null default 0,
  lease_expires_at timestamptz,
  storage_path text,
  error_code text,
  usage jsonb,
  cost_usd numeric(10, 6),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  purged_at timestamptz,                      -- rétention : objet supprimé le …
  updated_at timestamptz not null default now(),
  constraint image_jobs_status_valid check (status in ('queued','running','ready','failed')),
  constraint image_jobs_request_unique unique (user_id, request_id)
);
create index if not exists image_jobs_user_created_idx on public.image_jobs (user_id, created_at desc);
create index if not exists image_jobs_stale_idx on public.image_jobs (status, lease_expires_at)
  where status = 'running';
-- sélection de purge : les plus anciens d'abord
create index if not exists image_jobs_purge_idx on public.image_jobs (settled_at)
  where status = 'ready' and purged_at is null;

-- BUDGET IMAGE PLATEFORME — lue UNIQUEMENT par /api/image*
create table if not exists public.image_spend (
  period_kind text not null,
  period_key date not null,
  usd numeric(12, 6) not null default 0,
  reserved_usd numeric(12, 6) not null default 0,
  jobs integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint image_spend_pkey primary key (period_kind, period_key),
  constraint image_spend_kind_valid check (period_kind in ('day','month')),
  constraint image_spend_non_negative check (usd >= 0 and reserved_usd >= 0)
);
```

RLS activée sur les quatre, **aucune politique** pour `anon`/`authenticated` : accès uniquement
par RPC `security definer` et service role.

### 7.2 `image_reap_user` — libération ciblée

```sql
-- Un job 'running' dont le bail a expiré (fonction tuée par Vercel) retient une réservation.
-- Appelée au début d'un nouveau claim POUR CE SEUL UTILISATEUR : le premier retour libère sa place,
-- sans attendre le cron quotidien. Filet global : image_reap_stale (§ 9).
create or replace function public.image_reap_user(p_user_id uuid)
returns integer language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp' as $$
declare v_job public.image_jobs%rowtype; v_count integer := 0;
begin
  for v_job in
    select * from public.image_jobs
     where user_id = p_user_id and status = 'running'
       and (lease_expires_at is null or lease_expires_at < now() - interval '2 minutes')
     for update skip locked
  loop
    perform public.image_job_fail(v_job.user_id, v_job.id, 'lease_expired', true);
    v_count := v_count + 1;
  end loop;
  return v_count;
end; $$;
```

### 7.3 `image_claim` — réservation atomique

Même contrat que la v3, deux ajouts : `image_reap_user` en tête, et **aucun chemin** qui
utiliserait la clé de chat (c'est côté TypeScript, § 8.4).

```sql
create or replace function public.image_claim(
  p_user_id uuid, p_request_id uuid, p_prompt text, p_size text,
  p_quality text, p_model text, p_cost_units integer,
  p_day_units integer, p_month_units integer,
  p_daily_usd numeric, p_monthly_usd numeric, p_estimate_usd numeric,
  p_now timestamptz default null
) returns table (
  ok boolean, reason text, job_id uuid, status text,
  used_day integer, limit_day integer, used_month integer, limit_month integer,
  reset_day timestamptz, reset_month timestamptz
)
language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $function$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_day date := (v_now at time zone 'utc')::date;
  v_month date := date_trunc('month', v_now at time zone 'utc')::date;
  v_reset_month timestamptz :=
    (date_trunc('month', v_now at time zone 'utc') + interval '1 month')::timestamptz;
  v_job public.image_jobs%rowtype;
  v_ud integer; v_um integer; v_got numeric;
begin
  -- ⓪ Libération ciblée des baux morts de CET utilisateur.
  perform public.image_reap_user(p_user_id);

  -- ① Estimation > plafond journalier : réservation impossible, refus explicite.
  if coalesce(p_daily_usd,0) > 0 and p_estimate_usd > p_daily_usd then
    return query select false, 'platform_budget'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, (v_day + 1)::timestamptz, v_reset_month;
    return;
  end if;

  -- ② Idempotence : request_id rejoué ⇒ rien de plus n'est consommé.
  select * into v_job from public.image_jobs
   where user_id = p_user_id and request_id = p_request_id for update;
  if found then
    select coalesce(d.units,0) into v_ud from public.image_usage_day d
      where d.user_id = p_user_id and d.usage_day = v_day;
    select coalesce(m.units,0) into v_um from public.image_usage_month m
      where m.user_id = p_user_id and m.usage_month = v_month;
    return query select true, null::text, v_job.id, v_job.status,
      coalesce(v_ud,0), p_day_units, coalesce(v_um,0), p_month_units,
      (v_day + 1)::timestamptz, v_reset_month;
    return;
  end if;

  -- ③ RÉSERVATION budget plateforme JOUR.
  if coalesce(p_daily_usd,0) > 0 then
    insert into public.image_spend as s (period_kind, period_key, reserved_usd, updated_at)
    values ('day', v_day, p_estimate_usd, v_now)
    on conflict on constraint image_spend_pkey do update
       set reserved_usd = s.reserved_usd + p_estimate_usd, updated_at = v_now
     where s.usd + s.reserved_usd + p_estimate_usd <= p_daily_usd
    returning s.reserved_usd into v_got;
    if v_got is null then
      return query select false, 'platform_budget'::text, null::uuid, null::text,
        0, p_day_units, 0, p_month_units, (v_day + 1)::timestamptz, v_reset_month;
      return;
    end if;
  end if;

  -- ④ RÉSERVATION budget plateforme MOIS ; échec ⇒ ③ annulé.
  begin
    if coalesce(p_monthly_usd,0) > 0 then
      insert into public.image_spend as s (period_kind, period_key, reserved_usd, updated_at)
      values ('month', v_month, p_estimate_usd, v_now)
      on conflict on constraint image_spend_pkey do update
         set reserved_usd = s.reserved_usd + p_estimate_usd, updated_at = v_now
       where s.usd + s.reserved_usd + p_estimate_usd <= p_monthly_usd
      returning s.reserved_usd into v_got;
      if v_got is null then raise exception 'platform_budget_month' using errcode = 'P0001'; end if;
    end if;
  exception when sqlstate 'P0001' then
    return query select false, 'platform_budget'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, null::timestamptz, v_reset_month;
    return;
  end;

  -- ⑤ Quota JOURNALIER utilisateur : la limite est dans le WHERE de l'UPDATE.
  insert into public.image_usage_day as d (user_id, usage_day, units, images)
  values (p_user_id, v_day, p_cost_units, 1)
  on conflict on constraint image_usage_day_pkey do update
     set units = d.units + p_cost_units, images = d.images + 1, updated_at = v_now
   where d.units + p_cost_units <= p_day_units
  returning d.units into v_ud;
  if v_ud is null then
    perform public.image_spend_release(v_day, v_month, p_estimate_usd);
    select coalesce(d.units,0) into v_ud from public.image_usage_day d
      where d.user_id = p_user_id and d.usage_day = v_day;
    return query select false, 'daily_limit'::text, null::uuid, null::text,
      coalesce(v_ud,0), p_day_units, 0, p_month_units, (v_day + 1)::timestamptz, null::timestamptz;
    return;
  end if;

  -- ⑥ Quota MENSUEL utilisateur ; échec ⇒ ⑤ annulé par l'exception.
  begin
    insert into public.image_usage_month as m (user_id, usage_month, units, images)
    values (p_user_id, v_month, p_cost_units, 1)
    on conflict on constraint image_usage_month_pkey do update
       set units = m.units + p_cost_units, images = m.images + 1, updated_at = v_now
     where m.units + p_cost_units <= p_month_units
    returning m.units into v_um;
    if v_um is null then raise exception 'monthly_limit' using errcode = 'P0001'; end if;
  exception when sqlstate 'P0001' then
    perform public.image_spend_release(v_day, v_month, p_estimate_usd);
    select coalesce(m.units,0) into v_um from public.image_usage_month m
      where m.user_id = p_user_id and m.usage_month = v_month;
    return query select false, 'monthly_limit'::text, null::uuid, null::text,
      0, p_day_units, coalesce(v_um,0), p_month_units, null::timestamptz, v_reset_month;
    return;
  end;

  -- ⑦ Le job.
  insert into public.image_jobs
    (user_id, request_id, prompt, size, quality, model, cost_units, reserved_usd)
  values (p_user_id, p_request_id, p_prompt, p_size, p_quality, p_model, p_cost_units, p_estimate_usd)
  returning * into v_job;

  return query select true, null::text, v_job.id, v_job.status,
    v_ud, p_day_units, v_um, p_month_units, (v_day + 1)::timestamptz, v_reset_month;
end;
$function$;
```

### 7.4 Régularisation, libération, purge marquage

```sql
create or replace function public.image_spend_release(
  p_day date, p_month date, p_estimate_usd numeric
) returns void language sql security definer
set search_path to 'pg_catalog','public','pg_temp' as $$
  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - p_estimate_usd), updated_at = now()
   where (period_kind = 'day' and period_key = p_day)
      or (period_kind = 'month' and period_key = p_month);
$$;

-- SUCCÈS : la réservation devient dépense RÉELLE (régularisation).
create or replace function public.image_job_settle(
  p_user_id uuid, p_job_id uuid, p_storage_path text, p_usage jsonb, p_cost_usd numeric
) returns void language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp' as $$
declare v_job public.image_jobs%rowtype; v_day date; v_month date;
begin
  update public.image_jobs
     set status='ready', storage_path=p_storage_path, usage=p_usage, cost_usd=p_cost_usd,
         lease_expires_at=null, settled_at=now(), updated_at=now()
   where id=p_job_id and user_id=p_user_id and status='running'
   returning * into v_job;
  if not found then return; end if;

  v_day   := (v_job.created_at at time zone 'utc')::date;
  v_month := date_trunc('month', v_job.created_at at time zone 'utc')::date;

  -- On retire l'estimation, on ajoute le coût mesuré. Si le réel dépasse l'estimation,
  -- le plafond peut être franchi : normal, le coût est déjà engagé, et cela bloque
  -- uniquement les générations SUIVANTES.
  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - v_job.reserved_usd),
         usd = usd + coalesce(p_cost_usd, v_job.reserved_usd), jobs = jobs + 1, updated_at = now()
   where period_kind = 'day' and period_key = v_day;

  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - v_job.reserved_usd),
         usd = usd + coalesce(p_cost_usd, v_job.reserved_usd), jobs = jobs + 1, updated_at = now()
   where period_kind = 'month' and period_key = v_month;
end; $$;

-- ÉCHEC : libère la réservation et rend le crédit, une seule fois.
create or replace function public.image_job_fail(
  p_user_id uuid, p_job_id uuid, p_error_code text, p_refund boolean
) returns void language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp' as $$
declare v_job public.image_jobs%rowtype;
begin
  select * into v_job from public.image_jobs
   where id=p_job_id and user_id=p_user_id for update;
  if not found or v_job.status in ('ready','failed') then return; end if;

  perform public.image_spend_release(
    (v_job.created_at at time zone 'utc')::date,
    date_trunc('month', v_job.created_at at time zone 'utc')::date,
    v_job.reserved_usd);

  if p_refund then
    update public.image_usage_day
       set units=greatest(0,units-v_job.cost_units), images=greatest(0,images-1), updated_at=now()
     where user_id=p_user_id and usage_day=(v_job.created_at at time zone 'utc')::date;
    update public.image_usage_month
       set units=greatest(0,units-v_job.cost_units), images=greatest(0,images-1), updated_at=now()
     where user_id=p_user_id
       and usage_month=date_trunc('month', v_job.created_at at time zone 'utc')::date;
  end if;

  update public.image_jobs set status='failed', error_code=p_error_code,
         lease_expires_at=null, updated_at=now() where id=p_job_id;
end; $$;

-- MARQUAGE post-suppression de l'objet (appelé par le cron, après l'API Storage).
create or replace function public.image_mark_purged(p_job_ids uuid[])
returns integer language sql security definer
set search_path to 'pg_catalog','public','pg_temp' as $$
  with upd as (
    update public.image_jobs set purged_at = now(), updated_at = now()
     where id = any(p_job_ids) and purged_at is null
     returning 1
  ) select count(*)::integer from upd;
$$;
```

`image_run_claim` et `image_reap_stale` restent ceux de la v3 : compare-and-set sur le bail,
`attempts < 2`, et récupération globale des baux morts.

### 7.5 Droits

```sql
revoke all on function public.image_claim(uuid,uuid,text,text,text,text,integer,integer,integer,numeric,numeric,numeric,timestamptz)
  from public, anon, authenticated;
grant execute on function public.image_claim(uuid,uuid,text,text,text,text,integer,integer,integer,numeric,numeric,numeric,timestamptz)
  to service_role;
-- idem : image_reap_user, image_reap_stale, image_run_claim, image_job_settle,
--        image_job_fail, image_job_read, image_spend_release, image_mark_purged
```

Aucune RPC exécutable par un utilisateur, même modèle que `preview_claim` **[code]**.

---

## 8. Isolation du budget : images d'un côté, chat et voix de l'autre

### 8.1 Les trois notions, distinctes

| | Où | Couvre | Bloque | Lu par |
|---|---|---|---|---|
| **A. Budget image** | Postgres : `image_usage_*`, `image_spend` | images seules | générations d'images | `/api/image*` |
| **B. Dépenses globales OpenAI** | Console OpenAI → Usage (filtré par projet) | chat + voix + images | rien (constat) | toi |
| **C. Limites de facturation** | Console OpenAI : organisation / projet / clé | selon le niveau | org = tout · projet = un projet · clé = une clé | OpenAI |

Le code ne manipule que **A**. **B** se lit dans la console — et le projet `veyvro-images`
le rend lisible d'un coup d'œil. **C** est de la configuration, et le seul niveau retenu est
**projet**, qui ne peut pas atteindre le chat.

### 8.2 Plafonds par formule

| Formule | Qualité max | Unités/jour | Unités/mois | Coût max/mois | % du prix |
|---|---|---|---|---|---|
| Découverte (0 $) | `low` | 1 | 1 | 0,008 $ | — |
| Plus (7 $) | `medium` | 4 | 40 | 0,32 $ | 4,6 % |
| Pro (15 $) | `high` | 8 | 160 | 1,28 $ | 8,5 % |

Unités : `low` 1 · `medium` 4 · `high` 16. La qualité est **plafonnée côté serveur** ; le client
demande, le serveur applique et le dit dans la réponse.

### 8.3 Budget plateforme image

`VEYVRO_IMAGE_DAILY_USD=2` (~60 images `medium`/jour pour toute la plateforme) et
`VEYVRO_IMAGE_MONTHLY_USD=30`. **Exposition maximale : 30 $/mois, images seules.** Le plafond
OpenAI de 40 $ est au-dessus : il ne doit jamais se déclencher en marche normale, seulement en cas
de bug.

### 8.4 Preuves d'isolation

| Preuve | Type | Contenu |
|---|---|---|
| 41 | fonctionnel | `image_spend` au plafond → `POST /api/chat` stubbé répond **200 + stream complet** |
| 42 | fonctionnel | idem sur `POST /api/voice-session` → **200** |
| 43 | statique | aucun fichier de `server/ai/`, `api/chat.ts`, `api/voice-*` ne nomme `image_spend`, `image_usage_*`, `image_jobs` |
| 44 | statique | `image_spend` n'est écrite que par `image_claim`, `image_job_settle`, `image_job_fail`, `image_spend_release` |
| 45 | fonctionnel | un 503 `platform_budget` n'existe que sur `/api/image` |
| 55 | fonctionnel | **clé image absente → `503 missing_image_api_key` sur `/api/image`, et `/api/chat` fonctionne toujours** (prouve l'absence de repli) |

---

## 9. Conservation 90 jours, suppression automatique

### 9.1 Conception

`api/image-purge.ts`, exécuté par le cron quotidien, protégé par `CRON_SECRET`.

```
1. Vérifier Authorization: Bearer <CRON_SECRET>   → sinon 401, zéro action
2. image_reap_stale(300)                          → jobs 'running' au bail mort : échoués, réservations libérées
3. Sélection : status='ready' AND purged_at IS NULL
               AND settled_at < now() - interval '90 days'
               ORDER BY settled_at LIMIT 200
4. Pour chaque lot de 50 : storage.from('generated-images').remove([...])
5. image_mark_purged(ids)                          → purged_at = now()
6. Réponse : { scanned, removed, failed, reaped }
```

**Pourquoi l'API Storage et pas SQL** : Supabase rejette désormais les `DELETE` directs sur
`storage.objects` ; ils laissaient les fichiers physiques en place, facturés et invisibles.
**[docs Supabase]** Test 59 interdit cette forme dans le code.

**Pourquoi des lots de 200** : `remove()` est limité à 1 000 objets par appel, et 300 s ne
suffisent pas pour un arriéré massif. Chaque exécution traite 200 objets ; l'arriéré se résorbe en
quelques jours. À 60 images/jour au maximum, 200/jour est très au-dessus du régime normal.

### 9.2 Effets visibles, assumés

| Situation | Comportement |
|---|---|
| Image de moins de 90 jours | affichée normalement |
| Image purgée | `/api/image-file` → **410 `image_expired`** ; l'interface affiche « Image conservée 90 jours puis supprimée » + « Régénérer » actif |
| Job `failed`, sans objet | rien à purger |

Un message **spécifique** pour l'expiration, plutôt qu'une erreur générique : l'utilisateur
comprend que c'est normal, pas une panne.

### 9.3 Garanties

- **Idempotent** : un objet déjà supprimé n'empêche rien, `purged_at` protège la sélection.
- **Fail-closed** : sans `CRON_SECRET`, la route refuse et ne supprime rien.
- **Borne** : jamais plus de 200 objets par exécution.
- **Traçable** : `purged_at` par job, compteurs en réponse et en log.
- **Sans effet sur le chat ni la voix** : la route ne lit aucune table partagée.

---

## 10. Pollinations : suppression totale, aucun filet

Supprimés : `fetchPollinations`, `buildPollinationsUrl`, `displayUrl`, `providerBase`,
`modelName`, `providerName`, `MAX_RETRIES`, `TRANSIENT_RETRIES`, `MIN_INTERVAL_MS`,
`parseRetryAfter`, les trois `VITE_IMAGE_*`, le rewrite `/img-gen` de `vercel.json`, et la branche
`validProxy` de `validateImageBlock` (resserrée à `/api/image-file`).

Un échec OpenAI ⇒ job `failed`, crédit rendu, **message clair + « Réessayer »**. Aucun autre
fournisseur, aucun proxy, aucune reprise déguisée. Le jour de la phase 4, `/img-gen` répond **404** :
c'est voulu, et test 23 le vérifie.

**Conversations existantes** : elles contiennent des URLs `/img-gen/…` qui cesseront de répondre.
`GeneratedImage.jsx` affiche alors un placeholder neutre « image générée par l'ancien système » avec
« Régénérer » actif (≈10 lignes, aucun appel réseau). Aucune migration de données utilisateur.

Le champ `seed` reste **stocké** (les anciennes conversations restent lisibles) mais n'est **jamais
transmis** à l'API.

---

## 11. Interface : trois accroches, rien de reconstruit

**Conservé tel quel** : `GeneratedImage.jsx` (squelette, indice « lent », erreur + « Réessayer »,
lightbox, téléchargement, **régénération non destructive**) · `SmartResponse.jsx` · `parse.js` ·
`classify.js` · `schema.js` · `conversations.js` · `imageFence` / `validateImageBlock` ·
`sanitizeHistoryForApi` · `imageIntent.js`.

| Accroche | Fichier | Modification |
|---|---|---|
| 1 | `src/lib/smart/imageService.js` | `fetchBackend()` en trois temps ; suppression totale de Pollinations ; `seed` non transmis ; regex resserrée. `ImageServiceError` **conservé** ⇒ le composant réagit comme aujourd'hui |
| 2 | `GeneratedImage.jsx` | `displayUrl` retiré (4 usages) ; `slowHint` corrigé ; placeholder ancien système ; message d'expiration 410 ; un réessai d'URL signée |
| 3 | `src/lib/useChat.js` | interrogation au lieu d'un `await` unique |

### 11.1 Appel OpenAI

`model` Flare (ou Sunburst si Pro et vérifié) · `size` 1024²/1536×1024/1024×1536 (correspondance
depuis 1024×576/576×1024) · **`quality` `medium`** · `output_format` `webp`, compression 80 ·
`n` 1 · `moderation` `auto` · `safety_identifier` = clé de quota. Jamais `response_format`.
Jamais `stream` / `partial_images` (+100 tokens par image partielle).

**Erreurs** : `moderation_blocked` → message générique · `project_spend_limit_exceeded` →
notre budget image a été doublé par OpenAI, message dédié · `organization_spend_limit_exceeded`
→ tout est bloqué, message qui le dit · `insufficient_quota` → crédits épuisés · `401/403` →
**pas** de réessai, `429/5xx` → **un seul** réessai.

---

## 12. Fichiers

**Créés**

```
api/image.ts               api/image-run.ts      api/image-status.ts   api/image-file.ts
api/image-purge.ts         api/image-readiness.ts (diagnostic, puis /api/voice-readiness)

server/image/catalog.ts    modèles, qualités, tailles, unités, coût estimé
server/image/provider.ts   SEUL fichier lisant VEYVRO_IMAGE_API_KEY
server/image/jobs.ts       accumulateur des RPC
server/image/storage.ts    upload, URL signée, remove (purge) — service role jamais exposée
server/image/limits.ts     plafonds par plan + budget image plateforme
server/image/validate.ts   validation stricte

supabase/migrations/20261208120000_image_generation.sql
scripts/image.test.mjs               routes, réseau stubbé
scripts/image-quota.test.mjs         budgets, réservation, isolation chat/voix
scripts/sql/image-usage.sql.test.mjs la migration dans un vrai PostgreSQL (PGlite)
scripts/image-purge.test.mjs         cron, rétention, 410
scripts/ai-image-check.mjs           liste + sonde réelle
scripts/diag/image-readiness.mjs     « ce déploiement peut-il générer ? »
docs/image-generation.md             remplace la référence morte de imageService.js
```

**Modifiés** : `vercel.json` (durées + `crons` + suppression du rewrite) · `imageService.js` ·
`imageIntent.js` · `useChat.js` · `GeneratedImage.jsx` · `planLimits.ts` · `.env.example` ·
`package.json`.

**Jamais modifiés** : `api/chat.ts` · `server/ai/*` · `server/veyvroSystemPrompt.ts` ·
`chatApi.js` · `api/voice-*.ts` · `server/voiceUsage.ts` · `server/previewStore.ts` ·
`server/budget.ts` · `server/access.ts` (réutilisé) · migrations existantes ·
**`VEYVRO_AI_API_KEY`**.

---

## 13. Tests

### 13.1 Routes (28)

Identiques à la v3 : 401/403/429/503 · fail-closed · quotas jour/mois · budget jour/mois ·
réservation concurrente (un seul passe) · régularisation · libération · idempotence ·
mapping de tailles · `seed`/`model` absents · plafonnement de qualité · dégradation Sunburst →
Flare · modération · politique de réessai · propriété des jobs · corps < 40 Ko · passage du vrai
`validateImageBlock` · aucune fuite de secret.

**Plus** :

| # | Assertion |
|---|---|
| 25 | si OpenAI échoue, **aucune** URL `pollinations`, **aucun** `fetch` hors OpenAI |
| 26 | `grep` sur `dist/` : ni `pollinations` ni `img-gen` |

### 13.2 SQL (12)

Migration rejouable · dernière unité concurrente · refus journalier sans écriture · refus mensuel
annulant le journalier · refus budget jour/mois sans résidu · `request_id` rejoué · bail vivant /
expiré · `settle` deux fois · `fail` deux fois · `reap` libère · RPC inaccessibles à
`anon`/`authenticated`.

### 13.3 Budget, isolation, sécurité (nouvelles)

| # | Assertion |
|---|---|
| 41 | budget image épuisé → `/api/chat` **200 + stream complet** |
| 42 | budget image épuisé → `/api/voice-session` **200** |
| 43 | aucun fichier chat/voix ne nomme une table image |
| 44 | `image_spend` écrite seulement par les 4 fonctions prévues |
| 45 | le 503 `platform_budget` n'existe que sur `/api/image` |
| 51 | `VEYVRO_IMAGE_API_KEY` apparaît **0 fois** dans `src/` |
| 52 | elle n'est lue que dans `server/image/provider.ts` |
| 53 | aucune variable `VITE_*IMAGE*` dans le code ni le bundle |
| 54 | aucun `sk-…` ni JWT dans un corps de réponse, un en-tête ou un log |
| 55 | **clé image absente → 503 sur `/api/image`, et `/api/chat` fonctionne** (absence de repli) |

### 13.4 Rétention (nouvelles)

| # | Assertion |
|---|---|
| 56 | `/api/image-purge` sans `CRON_SECRET` → **401**, aucune suppression |
| 57 | `CRON_SECRET` absent côté serveur → **503 fail-closed**, aucune suppression |
| 58 | seuls les jobs `settled_at` < J-90 sont sélectionnés, **200 maximum** par exécution |
| 59 | suppression via `storage.remove`, **jamais** `delete from storage.objects` (`grep` = 0) |
| 60 | deuxième exécution → 0 objet, `purged_at` inchangé, aucune erreur |
| 61 | `/api/image-file` sur un job `purged_at` non nul → **410 `image_expired`** |

### 13.5 Recette de non-régression (item 6 de ta liste)

À exécuter **sur Preview**, puis en Production après déploiement :

1. `GET /api/voice-readiness` → `ready:true`, identique à la valeur actuelle **[prod]**.
2. Un message de chat complet → réponse normale.
3. Une session vocale → démarre.
4. **Budget image forcé à 0,01 $** → l'image est refusée, puis un message de chat **et** une
   session vocale réussissent (c'est le test 41/42 en conditions réelles).
5. `VEYVRO_IMAGE_MODEL` retiré → `/api/image` répond 404, chat et voix inchangés.
6. Une génération normale → image réelle, quota décrémenté, `image_spend` cohérent.
7. Deux onglets, même génération → un seul crédit.
8. Ancienne conversation Pollinations → placeholder + « Régénérer ».
9. Expiration d'URL forcée (60 s) → l'image revient seule.
10. `/api/image-purge` avec le secret → `{scanned:0, removed:0}` (rien à purger au départ).

---

## 14. Plan d'exécution, dans l'ordre

### Phase 0 — Prérequis (toi, puis moi) · **aucun code**

1. Tu exécutes § 3.1 à § 3.4 : projet, plafond 40 $, restriction aux modèles d'image, deux clés.
2. Tu exécutes § 4.2 : `VEYVRO_IMAGE_API_KEY` (Preview) + `VEYVRO_IMAGE_MODEL` (Preview), puis
   **redéploiement**. Tu n'ajoutes **pas** encore `CRON_SECRET`.
3. Tu me confirmes **P1, P5, P6, P7**.
4. Je livre `scripts/ai-image-check.mjs` + `scripts/diag/image-readiness.mjs` **seuls** (outils de
   diagnostic, aucune route publique), tu lances : P2, P3, P4 sont tranchés.
5. **Porte 0** : si P1 ou P2 échoue, on s'arrête. Sinon on continue.

### Phase 1 — Modules serveur · **aucune route publique**

`server/image/*` + tests unitaires + `storage.ts` (dont la vérification de P4).
**Porte 1** : `npm run test:image` vert, `typecheck` vert, rien de déployé.

### Phase 2 — Migration + RPC

Migration appliquée par toi, `jobs.ts`, `storage.ts`, tests SQL PGlite.
**Porte 2** : `npm run test:image-sql` vert (les 12).

### Phase 3 — Routes, fonctionnalité **désactivée**

Les 5 routes + le cron. Comme `VEYVRO_IMAGE_MODEL` est absent en Production, `/api/image` répond
`404 not_configured` : **le déploiement est sans effet visible**.
**Porte 3** : 28 tests + 11 tests de rétention verts, `/api/chat` et `/api/voice-*` inchangés en
Preview.

### Phase 4 — Bascule frontend

Suppression de Pollinations, `planLimits`, trois accroches, placeholder. **Irréversible par
conception** (ta consigne : aucun retour). À n'exécuter qu'après la porte 3 validée en Preview.
**Porte 4** : les 10 points de la recette § 13.5, en Preview.

### Phase 5 — Activation

`VEYVRO_IMAGE_MODEL=gpt-image-2.6-flare` en Preview, mesure du coût réel sur **20 images**, puis
comparaison estimation/`usage` d'OpenAI. Ajustement des unités si l'écart dépasse 20 %.
Ensuite seulement : Production + `CRON_SECRET` + vérification `401` sans secret.

### Phase 6 — Sunburst *(optionnel)*

Après sonde réussie, réservé au plan Pro. 10 images comparées avant généralisation.

### Phase 7 — Nettoyage

Après 14 jours sans incident : rewrite `/img-gen` retiré de `vercel.json`, `VITE_IMAGE_*` purgés,
doc finale. Le cron de purge reste actif en permanence.

---

## 15. Risques

| Risque | Gravité | Parade |
|---|---|---|
| **Plafond OpenAI mal placé → casse le chat** | **élevée** | plafond **projet** uniquement ; organisation = alertes sans plafond dur ; § 3.5 |
| **Clé image utilisée par erreur par le chat** | moyenne | aucun repli, deux clés distinctes, restriction de modèles par projet (§ 3.3), test 55 |
| Budget image épuisé et **chat bloqué** | **élevée** | tables séparées, tests 41-45, recette § 13.5.4 |
| Purge faisant des orphelins | moyenne | API Storage obligatoire, test 59, lots de 200 |
| Cron non exécuté (Hobby, ±59 min) | faible | 90 jours de marge ; `purged_at` idempotent ; diagnostic dans la réponse |
| Réservation retenue par un job tué | faible | `image_reap_user` au claim suivant + `image_reap_stale` quotidien |
| Double facturation (double-clic) | moyenne | `unique(request_id)` + bail atomique |
| Coût réel > estimation | moyenne | régularisation au `settle`, dépassement borné à une image |
| Abus multi-comptes | élevée | 1 image `low`/mois en Découverte + confirmation d'e-mail + 2 $/jour plateforme |
| Preview publique consommant le budget | moyenne | Deployment Protection (§ 4.3) ; clé Preview révocable seule |
| Accès GPT Image refusé | moyenne | sonde P2 **avant** tout code serveur |
| `createSignedUrl` limité à 7 jours | faible | route ④, retry côté composant |

---

## 16. Ce que j'attends pour démarrer

1. **Ton go sur les prérequis** : § 3 puis § 4.2 (Preview uniquement).
2. **Les réponses à P1, P5, P6, P7.**
3. Ensuite je livre les deux scripts de diagnostic, tu lances la sonde, et P2/P3/P4 tranchent.

Tant que ce n'est pas fait : **aucune migration, aucun code, aucun déploiement.**
`VEYVRO_AI_API_KEY` n'est ni modifiée, ni plafonnée, ni lue par la génération d'images.

Fichiers ajoutés à ce jour : `docs/audit-image-generation.md`, `docs/plan-image-generation.md`.
