# Rapport final — 18 → 12 fonctions serverless

Branche `arena/6a5a0c22-drivia` · Pull request **#25** · rien n'est fusionné dans `main`, rien n'est déployé en Production.

---

## 1. Compte exact des fonctions

**12 fonctions comptées par Vercel** (la règle est : tout fichier de `api/` dont le nom ne commence pas par `_`).

| | |
|---|---|
| Fonctions avant | **18** |
| Fonctions après | **12** |
| Marge | **0** |

```
api/chat.ts              60 s    inchangé
api/image-gw.ts         300 s    NOUVEAU — 6 routes
api/paddle.ts            30 s    NOUVEAU — 2 routes
api/paddle-config.ts             inchangé
api/paddle-webhook.ts            inchangé
api/supabase-config.ts           inchangé
api/voice-session.ts             inchangé
api/voice-preview.ts             inchangé
api/voice-profiles.ts            inchangé
api/voice-readiness.ts           inchangé
api/voice-end.ts                 inchangé
api/voice-heartbeat.ts           inchangé
```

Les deux fichiers `api/_liveConfig.ts` et `api/_previewConfig.ts` ne sont pas comptés (préfixe `_`) — ils l'étaient déjà avant.

**Décompte :** 18 − 5 (six routes d'image → une fonction) − 1 (deux routes Paddle → une fonction) = **12**.

La marge est nulle : c'est précisément pourquoi le plafond est verrouillé par un test qui échoue à la treizième fonction.

---

## 2. Ce qui a été fait

Huit routes ont été regroupées derrière deux fonctions. **Leurs URL publiques, méthodes HTTP et protections sont identiques.**

| Fonction | Routes servies |
|---|---|
| `api/image-gw.ts` | `image`, `image-run`, `image-status`, `image-file`, `image-purge`, `image-readiness` |
| `api/paddle.ts` | `paddle-attribution`, `paddle-plan-change` |

- Les handlers ont été déplacés **tels quels** (`git mv`) vers `server/image/routes/` et `server/paddle/routes/`. Leur corps n'a pas été touché ; seules les profondeurs d'import relatif changent.
- `server/http/dispatch.ts` choisit la route à partir de `request.url` — **jamais un en-tête client**, qui serait forgeable.
- `vercel.json` réécrit le chemin vu par la fonction via `request.path` ; l'URL vue par le client ne change pas.
- Un chemin inconnu répond **404 explicite**. Aucun repli sur un handler par défaut.
- Le cron de purge vise toujours `/api/image-purge`, qui reste servi ; un test vérifie que chaque entrée de `crons` correspond à une route couverte.

---

## 3. Tests

### Résultat global

| | |
|---|---|
| Suites vertes | **39** |
| Suites en échec | 6 — **toutes en échec à l'identique sur la base `c642d38`, avant tout changement** |
| `tsc --noEmit` | propre |
| `build` | vert |

### Suites ajoutées (20 vérifications)

| Suite | Vérifications | Ce qu'elle protège |
|---|---|---|
| `test:dispatch` | 9 | Ordre des alternatives PCRE (`image` ne doit pas capter `image-run`), query string, 404 explicite, diagnostic de `request.path`, plafond de 12 |
| `test:capture` | 5 | Non-capture : les 10 fonctions séparées gardent leurs requêtes, 13 variantes hostiles refusées |
| `test:gateway` | 6 | Les vraies passerelles : routage Paddle distinct, aucune route n'aboutit sans jeton, purge fail-closed puis effective |

Les suites qui comptent le plus, toutes vertes : `image`, `image-sql`, `voice`, `voice-sql`, `ai`, `quotas`, `access`, `chat-access`, `webhook`, `plan-change`, `attribution`, `functions`.

### Suites Paddle réparées — elles étaient mortes sur `main`

Trois suites échouaient **avant tout changement**, sur des imports de modules **jamais présents dans l'historique du dépôt** (`src/lib/paddlePlanChange.ts`, `src/lib/paddleCheckout.ts`, `src/components/PricingView.tsx`). L'interface de paiement a été retirée volontairement (« aucun tarif, aucun abonnement, aucun bouton de paiement ») et ces modules ont disparu avec elle.

| Suite | Avant | Après |
|---|---|---|
| `paddle-plan-change` | 0 | **60 vérifications** |
| `paddle-webhook` | échec | **74 vérifications** |
| `paddle-activation` | 0 | `SKIP` explicite |
| `paddle-flow` | 0 | `SKIP` explicite |

`paddle-webhook` échouait pour une raison différente et instructive : ses dates fixes étaient devenues **passées**, ce qui faisait échouer l'assertion « l'accès du client payant est conservé » alors que le code était juste. La période a été repoussée dans le futur.

Les deux `SKIP` sont assumés : leurs composants ont été supprimés par conception, il n'y a plus rien à tester. Je ne les ai pas contournés en inventant du code.

---

## 4. Régressions

**Aucune.** Les 6 suites en échec échouent exactement de la même façon sur `main` :

| Suite | Cause, identique sur la base |
|---|---|
| `test:entitlement` | importe `src/lib/entitlement.ts`, absent du dépôt |
| `test:schema` | importe le même module absent |
| `test:auth` | importe `src/lib/auth.ts`, absent |
| `test:purchase-guard` | importe `src/lib/purchaseGuard.ts`, absent |
| `test:voice-visualizer` | attend des attributs qu'aucun composant ne déclare |
| `test:app-boot` | échoue de la même façon sur un `dist/` reconstruit depuis la base |

Ces suites étaient déjà cassées ; ce refactor ne les a ni aggravées ni réparées.

---

## 5. Ce qui reste à vérifier — le seul point ouvert

**`request.path` n'a pas pu être vérifié sur un vrai déploiement.** L'identifiant Vercel du bac à sable est invalide (`Invalid credentials`) et aucune CLI Vercel n'est disponible : la vérification que tu as exigée n'est donc **pas faite**.

Pour que ce point ne reste pas aveugle, le 404 du dispatcher rapporte désormais **le chemin qu'il a réellement reçu** :

- si tout va bien, une route connue répond normalement ;
- si `request.path` n'est pas appliqué, `/api/image-status` arriverait avec le chemin `/api/image-gw` et la réponse dirait `received: "/image-gw"` — la cause serait lisible en une requête, au lieu de ressembler à une route inexistante.

**Après déploiement de la branche en Preview, la preuve tient en trois requêtes :**

| Requête | Attendu | Ce que ça prouve |
|---|---|---|
| `GET /api/image-readiness` | `200` | le chemin public est bien routé |
| `GET /api/image-status?job=test` | `401`, et **non** `400` « job manquant » | **la query string survit** à la transformation |
| `GET /api/image-purge` | `503 purge_not_configured` | la purge reste fail-closed |

Si la deuxième requête renvoie `400`, la query est perdue et il faut passer au repli prévu : un paramètre `__r` injecté par la réécriture, avec rejet des doublons pour que la purge ne soit jamais atteignable par injection.

---

## 6. Portée respectée

- Aucune route de chat ni de voix modifiée.
- Aucune clé API, aucun garde de budget modifié.
- Aucune migration Supabase modifiée.
- `paddle-webhook`, `paddle-config`, `supabase-config` : fonctions séparées, **intactes**.
- Aucune fusion dans `main`, aucun déploiement en Production.
- Aucune génération d'image payante déclenchée.

---

## 7. Décision demandée

Le PR **#25** est prêt à être relu. Rien ne sera fusionné avant ton accord — et l'accord porte sur deux choses distinctes :

1. **la fusion de #25 dans `main`** ;
2. **la validation de `request.path` sur une Preview**, qui est une condition que tu as posée et que je n'ai pas pu remplir depuis le bac à sable.

Si tu me donnes l'URL de Preview, je fais les trois requêtes et je complète ce rapport.
