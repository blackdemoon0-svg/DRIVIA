# VEYVRO — Audit technique : intégration de la génération d'images (API OpenAI)

**Statut : audit seul. Aucune modification de code, aucune migration appliquée, aucun déploiement.**
Date : 2026-12-08 · Branche : `arena/87f73298-drivia` (base `05bdfa5`) · Périmètre : `/api`, `server/`, `src/lib/smart`, `supabase/`, `vercel.json`.

Chaque affirmation ci-dessous porte sa preuve : **[lu]** = lu dans le code du dépôt,
**[vérifié en prod]** = interrogé sur le déploiement `veyvro.dev`, **[vérifié en base]** =
interrogé sur le projet Supabase, **[docs]** = documentation officielle OpenAI,
**[NON VÉRIFIÉ]** = je n'ai pas pu l'établir et je le dis.

---

## 1. Résumé exécutif

1. **Une génération d'images existe déjà, mais pas avec OpenAI.** Le chat VEYVRO route les
   demandes d'image vers **Pollinations** (`image.pollinations.ai`, modèle `sana`), via un
   proxy `/img-gen` déclaré dans `vercel.json`, **sans clé API et sans authentification**. Le
   chemin « backend » (`POST /api/image`) est **écrit côté client mais la route serveur
   n'existe pas** : c'est précisément le point d'insertion à construire.
2. **La clé serveur OpenAI est présente en Production** : `GET https://veyvro.dev/api/voice-readiness`
   répond `apiKey.present = true`, `name = "VEYVRO_AI_API_KEY"`, `baseUrl` par défaut
   `https://api.openai.com/v1`, `ready = true` **[vérifié en prod]**. La valeur n'est jamais
   affichée (la route ne renvoie que la longueur). Une variable nommée `OPENAI_API_KEY`
   **n'existe pas** dans le code : le nom canonique est `VEYVRO_AI_API_KEY`.
3. **Le modèle image à retenir est `gpt-image-2.6-flare`** (itération rapide, même grille
   tarifaire que Sunburst) avec repli/documentation sur `gpt-image-2.5-sunburst` pour les
   retouches fines. `gpt-image-1` et DALL·E 3 sont hors-jeu (shutdown) **[docs]**.
4. **Trois obstacles réels, qu'aucun code ne contourne** :
   - **latence** : jusqu'à **2 minutes** par image annoncées par OpenAI **[docs]**, alors que
     `vercel.json` plafonne `api/chat.ts` à **60 s** — la nouvelle route doit être bornée et
     gérer le dépassement, pas l'ignorer ;
   - **taille de réponse** : Vercel refuse les corps > ~4,5 Mo ; une image en base64 dans la
     réponse JSON est un piège. Il faut **écrire l'image dans Supabase Storage** et ne renvoyer
     qu'une URL (le client attend déjà `{ url, usage }` **[lu]**) ;
   - **vérification d'organisation OpenAI** : l'accès aux modèles GPT Image peut exiger la
     *API Organization Verification* **[docs]** — à confirmer sur le compte, sinon 403.
5. **Le connecteur Vercel de cette session refuse toutes les lectures** (`Access denied`,
   y compris `get_authenticated_user`). Je n'ai donc **pas pu** lire la liste des variables
   d'environnement du projet, ni l'environnement Preview **[NON VÉRIFIÉ]**.

---

## 2. Architecture actuelle (ce qui tourne aujourd'hui)

### 2.1 Vue d'ensemble

```
Navigateur (React 19 + Vite, bundle statique)
  │
  ├─ /api/supabase-config      → { url, anonKey } (valeurs publiques seulement)
  ├─ Supabase Auth (JWT)       → session.access_token côté client
  │
  ├─ POST /api/chat            → SSE  (Authorization: Bearer <jwt>)
  │     ├─ authorizeRequest()  → Supabase /auth/v1/user + table subscriptions  (fail-closed)
  │     ├─ consumeQuota()      → compteurs EN MÉMOIRE (par instance)
  │     └─ ProviderClient      → OpenAI /v1/chat/completions (stream) ou Gemini
  │            └─ orchestrator + router + modelCatalog (multi-modèles)
  │
  ├─ /api/voice-*              → GPT-Live / aperçus vocaux (quota durable en Postgres)
  │
  └─ génération d'image  ──►  A. (aujourd'hui) GET /img-gen/… → image.pollinations.ai
                              B. (prévu)      POST /api/image → **ROUTE INEXISTANTE**
```

### 2.2 Le chat : comment il parle à OpenAI

| Élément | Détail | Source |
|---|---|---|
| Entrée navigateur | `streamChat()` dans `src/lib/chatApi.js` — `POST /api/chat`, `Accept: text/event-stream`, `Authorization: Bearer <access_token>` | [lu] |
| Handler | `api/chat.ts` (885 lignes) — `export const config = { maxDuration: 60, api: { bodyParser: { sizeLimit: "4mb" } } }` | [lu] |
| Authentification | `authorizeRequest()` (`server/access.ts`) : JWT → `GET {SUPABASE_URL}/auth/v1/user` avec la clé **anon**, puis lecture de `public.subscriptions` avec la **service role**. Tout doute = refus (503/401), jamais un accès « probable ». | [lu] |
| Clé fournisseur | `readEnvVar("VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY")` — absente ⇒ `503 missing_api_key` | [lu] `api/chat.ts:565` |
| Base URL | défaut `https://api.openai.com/v1` (ou Gemini), surchargeable par `VEYVRO_AI_BASE_URL` | [lu] `api/chat.ts:582-588` |
| Transport | `server/ai/provider.ts` — Chat Completions, SSE, classification d'erreurs (`invalid_api_key`, `insufficient_quota`, `rate_limited`, `model_unavailable`, `timeout`…), repli de modèle | [lu] |
| Catalogue | `server/ai/modelCatalog.ts` — `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.2-astra` (ids, prix, vision, raisonnement) | [lu] |
| Sortie | SSE `delta…` puis `done` ; erreurs en `error` (code + message) | [lu] |

### 2.3 Le système d'authentification : **un seul**, à réutiliser tel quel

- Une seule source d'identité : **Supabase Auth**. Le navigateur présente un JWT ;
  le serveur le fait valider par Supabase puis lit le plan dans `public.subscriptions`.
- **Aucune route ne fait confiance** à un `userId` ou à un `plan` envoyé dans le corps.
- Conséquence pour les images : la nouvelle route **ne crée aucun second système**. Elle
  appelle `authorizeRequest()`, exactement comme `/api/chat` et `/api/voice-*`.
- Helper déjà disponible : `quotaKey(userId)` = SHA-256 tronqué → parfait pour le champ
  `safety_identifier` recommandé par OpenAI **[docs]** sans transmettre d'identité.

### 2.4 Quotas : deux régimes coexistent

| Régime | Où | Portée réelle | Utilisé par |
|---|---|---|---|
| En mémoire | `server/quotas.ts` (`consumeQuota`) | 1 instance, remis à zéro au cold start | `/api/chat` |
| Postgres | `preview_usage` + RPC `preview_claim`, `voice_usage_daily` + `voice_*` | partagé entre instances, fail-closed | `/api/voice-*` |

Les barèmes sont dans **`src/lib/planLimits.ts`** (source unique partagée page tarifs ↔ serveur) :
Découverte 15 msg/j, Plus 200, Pro 600 ; `voiceMinutesPerDay` 10 / 10 / 30.

> **Point d'honnêteté important** : le chat est protégé par un compteur **en mémoire**
> (`consumeQuota`), pas par un compteur durable — c'est documenté comme tel dans le code
> **[lu] `server/quotas.ts`]**. Une génération d'image coûtant ~50 × un message, elle **ne peut
> pas** se contenter de ce régime : il lui faut un compteur Postgres, comme les aperçus vocaux.

### 2.5 État réel de la génération d'images aujourd'hui

| Fichier | Rôle | Constat |
|---|---|---|
| `src/lib/smart/imageIntent.js` (112 l.) | détection d'intention par regex (`génère une image de…`) côté **navigateur** | [lu] — donc **contournable** : le serveur ne doit rien croire de ce qu'elle produit |
| `src/lib/smart/imageService.js` (311 l.) | 2 fournisseurs : `pollinations` (défaut) et `backend` → `POST /api/image` | [lu] — le contrat client existe déjà |
| `src/components/smart/GeneratedImage.jsx` (222 l.) | affichage, zoom, téléchargement, régénération | [lu] |
| `src/lib/useChat.js` (l. 86-133) | branche image **avant** l'appel `/api/chat` | [lu] — le message d'image **ne consomme pas** le quota de chat |
| `vercel.json` (l. 37-41) | rewrite `/img-gen/:path*` → `https://image.pollinations.ai/:path*` | [lu] — **proxy ouvert**, sans auth, à retirer |
| `api/image.ts` | — | **N'EXISTE PAS** |
| `docs/image-generation.md` | cité par `imageService.js` | **N'EXISTE PAS** (référence morte) |

Contrat déjà attendu par le client (`imageService.js`, `fetchBackend`) **[lu]** :

```jsonc
// requête
{ "prompt": "...", "width": 1024, "height": 576|1024, "seed": 12345, "model": "sana" }
// succès 200
{ "url": "https://...", "usage": { ... } }
// refus
401/403 → connexion requise · 404 → "pas encore activé"
429 → { "error": "daily_limit_reached", "used": n, "limit": n, "retry_after": n }
```

Trois **incompatibilités à trancher** entre ce contrat et l'API OpenAI :

1. **`seed` n'existe pas** dans l'API Images OpenAI. Il doit être ignoré (ou injecté comme
   variation de prompt), pas transmis — sinon 400.
2. **Dimensions** : le client n'envoie que `1024×1024`, `1024×576`, `576×1024`, et
   `validateImageBlock` n'accepte **que** ces valeurs **[lu]** `imageService.js:275-276`.
   OpenAI attend `size` = `"1024x1024" | "1536x1024" | "1024x1536"` (ou dimensions multiples
   de 16 dans les limites documentées) **[docs]**. Il faut une **table de correspondance**
   serveur (paysage → `1536x1024`, portrait → `1024x1536`).
3. **Modèle** : `imageIntent.js` envoie `model: "sana"` et `imageService.js` un défaut
   `sana` **[lu]**. Le serveur doit **imposer** son modèle et ignorer celui du client.

---

## 3. Fichiers concernés par l'intégration

### À créer

| Fichier | Contenu |
|---|---|
| `api/image.ts` | handler `POST` : méthode → auth → validation → quota → génération → upload Storage → `{ url, usage }` |
| `server/image/provider.ts` | appel `POST /v1/images/generations` (fetch natif, pas de SDK), mapping `size`/`quality`, classification d'erreurs réutilisant la logique de `server/ai/provider.ts` |
| `server/image/catalog.ts` | modèle(s) image, prix, qualités, tailles, coût estimé (calqué sur `server/ai/modelCatalog.ts`) |
| `server/image/store.ts` | upload dans le bucket + URL signée, sur le modèle de `server/previewStore.ts` (service role jamais exposée) |
| `server/image/quota.ts` | appel RPC `image_claim`, fail-closed, sur le modèle de `server/previewStore.ts` |
| `supabase/migrations/2026XXXXXXXXXX_image_usage.sql` | table `image_usage` + RPC `image_claim` + bucket `generated-images` (100 % additif) |
| `scripts/image.test.mjs` | tests sans réseau, style maison (`node:assert` + `fetch` stubbé) |
| `docs/image-generation.md` | document d'intégration (remplace la référence morte) |

### À modifier (chirurgicalement)

| Fichier | Modification | Risque |
|---|---|---|
| `vercel.json` | `functions["api/image.ts"] = { maxDuration: 60 }` ; **suppression** du rewrite `/img-gen` | faible |
| `src/lib/smart/imageService.js` | défaut `provider` → `backend` (Pollinations conservé en repli explicite) ; retirer `seed` de l'envoi ; `model` imposé serveur | moyen — c'est le seul fichier « image » partagé |
| `src/lib/smart/imageIntent.js` | `model: 'gpt-image-2.6-flare'` au lieu de `'sana'` | faible |
| `src/lib/planLimits.ts` | ajout `imagesPerDay` + `imagesPerMonth` + `describeLimits()` | **attention** : source unique partagée page tarifs ↔ serveur ; `scripts/plan-limits.test.mjs` (cité dans le code) vérifie la cohérence |
| `package.json` | `test:image` + entrée dans `test` | faible |
| `.env.example` | nouvelles variables (aucune clé) | faible |

### À **ne pas** toucher (contrainte explicite du brief)

`api/chat.ts`, `server/ai/*` (provider/router/orchestrator/prompts), `server/veyvroSystemPrompt.ts`,
`src/lib/chatApi.js`, `src/lib/useChat.js` (hors branche image), `api/voice-*.ts`, `server/voiceUsage.ts`,
`server/access.ts` (réutilisé, pas modifié).

---

## 4. Variables d'environnement : état et manques

### 4.1 Ce qui existe

| Variable | Rôle | État |
|---|---|---|
| `VEYVRO_AI_API_KEY` | clé serveur OpenAI (chat + voix + images) | **présente en Production** **[vérifié en prod]** ; absente de mon bac à sable |
| `VEYVRO_AI_PROVIDER` | `openai` (défaut) | non définie → défaut `openai` |
| `VEYVRO_AI_BASE_URL` | défaut `https://api.openai.com/v1` | non définie → défaut correct |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | auth + lecture du plan + écritures serveur | requises, déjà utilisées par `/api/chat` et Paddle |
| `VEYVRO_AI_MODEL`, `VEYVRO_AI_ROUTING`, `VEYVRO_AI_DAILY_BUDGET_USD`, `VEYVRO_AI_REQUEST_DEADLINE_MS` | réglages du chat | optionnelles |

### 4.2 Ce qui manque pour les images

| Variable | Défaut proposé | Pourquoi |
|---|---|---|
| `VEYVRO_IMAGE_MODEL` | `gpt-image-2.6-flare` | permet de basculer Sunburst ↔ Flare sans redéploiement de code |
| `VEYVRO_IMAGE_QUALITY` | `medium` | le levier de coût n° 1 (×4 entre `low` et `high`) |
| `VEYVRO_IMAGE_MAX_PER_DAY` | par plan (voir § 6) | plafond global de sécurité, prioritaire sur le plan |
| `VEYVRO_IMAGE_STORAGE_BUCKET` | `generated-images` | évite un nom de bucket en dur dans deux fichiers |
| `VEYVRO_IMAGE_TIMEOUT_MS` | `55000` | sous le `maxDuration: 60` de la fonction |

> **Recommandation : ne PAS créer `OPENAI_API_KEY`.** Ce serait exactement la « deuxième
> infrastructure » que le brief interdit. Le code lit déjà `VEYVRO_AI_API_KEY` (avec les alias
> historiques). Une seule clé, un seul nom.

### 4.3 Ce que je n'ai pas pu vérifier

- **Variables du projet Vercel** (Production vs Preview, valeurs, dates) : connecteur refusé
  (`Access denied`) sur `list_projects`, `list_teams`, `get_authenticated_user`.
- **Présence de la clé en Preview** : je ne peux l'affirmer. La Production est prouvée.
- **Modèles réellement accessibles à ce compte** : `GET /v1/models` exige la clé, que je n'ai
  pas. L'outil est déjà écrit : `npm run ai:models` — à lancer avec la clé de déploiement.
  **Aucune API ne doit être considérée comme fonctionnelle avant cette vérification.**
- **Vérification d'organisation OpenAI** (prérequis possible pour GPT Image) **[docs]**.

---

## 5. Modèle retenu

### 5.1 Décision

| Rang | Modèle | Usage | Pourquoi |
|---|---|---|---|
| **1 (défaut)** | `gpt-image-2.6-flare` | génération courante depuis le chat | le plus rapide de la famille, qualité « tous les jours », sortie image uniquement, `v1/images/generations` supporté **[docs]** |
| 2 (retouche) | `gpt-image-2.5-sunburst` | édition/raffinement, texte dense dans l'image | « la plus capable en génération et édition » avec contrôle de précision **[docs]** |
| Repli | `gpt-image-2.5-flare` | si 2.6 indisponible sur le compte | mêmes tarifs, même API **[docs]** |

**Écartés** : `gpt-image-1` (arrêté le **2026-10-23**) et DALL·E 3 (absent du catalogue
actuel) **[docs]**. Le code ne doit citer aucun de ces identifiants.

### 5.2 Pourquoi l'**Images API** et pas la Responses API

| Critère | `POST /v1/images/generations` | Responses API + outil `image_generation` |
|---|---|---|
| Coût | image seule | **tokens du modèle principal en plus** des tokens image **[docs]** |
| Complexité | 1 requête, 1 réponse | orchestration d'un outil, extraction `image_generation_call` |
| Besoin VEYVRO | 1 prompt → 1 image | édition multi-tours (pas demandée) |

⇒ **Images API**. La Responses API ne redeviendra pertinente que si l'on veut « rends-la bleue »
en conservant l'image en contexte (phase ultérieure, non incluse ici).

### 5.3 Note de vérification

Les identifiants ci-dessus ont été lus le **2026-12-08** sur :
`developers.openai.com/api/docs/guides/image-generation`, `/models/gpt-image-2.6-flare`,
`/models/gpt-image-2.5-sunburst`, `/models/gpt-image-2.5-flare`, `/pricing`.
Ils sont datés (`gpt-image-2.5-*-2026-09-08`) : utiliser l'identifiant **non daté**, comme le
fait déjà `modelCatalog.ts` pour les modèles texte.

---

## 6. Coût estimé par génération

### 6.1 Tarifs (USD, palier Standard) **[docs]**

| Poste | Prix |
|---|---|
| Tokens image **en sortie** | **30 $ / 1 M** |
| Tokens image en entrée (édition, images de référence) | 8 $ / 1 M |
| Tokens texte en entrée (le prompt) | 5 $ / 1 M |
| Batch | moitié prix (non applicable : interactive) |

Une génération simple = **tokens texte du prompt (~50-80) + tokens image de sortie**.
Le prompt coûte ~0,0004 $ : **négligeable**. Tout le coût est dans la sortie.

### 6.2 Estimation par image

Les tokens de sortie **exacts** de 2.5/2.6 ne sont pas publiés dans la documentation que j'ai
lue (elle renvoie à un calculateur interactif et précise que le calculateur GPT Image 2 ne les
estime pas) **[docs]**. La grille de tokens publiée la plus proche — **gpt-image-2, même tarif
de 30 $/1 M** — donne, appliquée à 30 $/1 M **[docs]** :

| Qualité | 1024×1024 | 1024×1536 / 1536×1024 | Coût carré | Coût portrait/paysage |
|---|---|---|---|---|
| `low` | 272 tok | 408 / 400 tok | **≈ 0,008 $** | ≈ 0,012 $ |
| `medium` | 1 056 tok | 1 584 / 1 568 tok | **≈ 0,032 $** | ≈ 0,047 $ |
| `high` | 4 160 tok | 6 240 / 6 208 tok | **≈ 0,125 $** | ≈ 0,187 $ |

Ordre de grandeur à retenir : **~1 centime (brouillon), ~3 centimes (défaut), ~13 centimes
(qualité maximale)**, jusqu'à ~19 centimes en portrait haute qualité. Les qualités `xhigh`/`max`
de 2.5/2.6 peuvent dépasser ces valeurs : à mesurer sur le premier appel réel via `usage`.

**À faire dès la phase 2** : journaliser `response.usage` (tokens image) sur chaque génération
et comparer au prix facturé dans la console OpenAI. Tant que ce n'est pas fait, le chiffre
ci-dessus est une **estimation documentée, pas une mesure**.

### 6.3 Ce que cela implique pour les formules (7 $ / 15 $)

Une image `medium` ≈ 0,032 $ ⇒ **~31 images par dollar**. Un plafond *quotidien* seul est
dangereux : 20 images/jour sur Plus = 600 images/mois = ~19 $ de coût pour 7 $ d'abonnement.

Proposition de plafonds (à valider) : **quota mensuel** comme garde-fou économique, **quota
journalier** comme garde-fou anti-rafale.

| Formule | Images / jour | Images / mois | Coût max (`medium`) | % du prix |
|---|---|---|---|---|
| Découverte | 1 | 3 (essai) | ~0,10 $ | offre d'appel |
| Plus (7 $) | 3 | 30 | ~0,96 $ | **14 %** |
| Pro (15 $) | 6 | 100 | ~3,20 $ | **21 %** |

À 10 images/jour sur Pro en `medium` : 300/mois ≈ 9,6 $ = 64 % du prix → **trop**. Le plafond
mensuel est donc la vraie protection, pas le plafond journalier.
Si la qualité `high` est offerte, diviser ces plafonds par 4 (~0,125 $/image).

---

## 7. Architecture recommandée

### 7.1 Flux cible

```
1. useChat détecte l'intention (comme aujourd'hui, inchangé)
2. POST /api/image   Authorization: Bearer <jwt>
      body: { prompt, width, height, model? }        ← seed ignoré, model imposé
   │
   ├─ a. authorizeRequest()        → même décision que /api/chat (jamais un 2ᵉ auth)
   ├─ b. validation stricte        → prompt ≤ 500 car., dimensions ∈ table, refus sinon
   ├─ c. plan → imagesPerDay/Month → refus 403 plan_required si 0
   ├─ d. RPC image_claim()         → Postgres, atomique, fail-closed (503)
   ├─ e. POST /v1/images/generations
   │       model: gpt-image-2.6-flare · size: 1024x1024|1536x1024|1024x1536
   │       quality: medium · output_format: "webp" · moderation: "auto"
   │       safety_identifier: quotaKey(userId)
   ├─ f. upload bucket `generated-images` (service role, jamais exposée)
   │       chemin: <user_id>/<uuid>.webp
   ├─ g. URL signée (ou publique)  ← à trancher, cf. § 8.2
   └─ h. 200 { url, usage: { image_tokens, estimated_cost_usd } }
3. Le client persiste le bloc ```veyvro-image (comportement actuel, inchangé)
```

**Pourquoi l'upload Storage est obligatoire** : une image 1024×1024 en PNG base64 pèse
souvent 2-6 Mo. Vercel limite le corps de réponse (~4,5 Mo) et `imageService.js` attend une
**URL** (`/^https?:\/\//`), pas du base64 **[lu]**. Le webp (`output_format: "webp"`,
`output_compression: 80`) divise le poids par 3-5 **[docs]**.

### 7.2 Erreurs → codes, alignés sur l'existant

| Cause upstream | Statut | `code` | Message utilisateur |
|---|---|---|---|
| clé absente | 503 | `missing_api_key` | « la génération n'est pas configurée » |
| clé rejetée (401) | 502 | `invalid_api_key` | « le fournisseur a rejeté la clé » |
| pas d'accès au modèle (403/404) | 502 | `model_unavailable` | « modèle indisponible pour ce compte » |
| crédit épuisé | 429 | `insufficient_quota` | « compte fournisseur sans crédit » |
| rate limit (429) | 429 | `rate_limited` + `Retry-After` | « réessayez dans un instant » |
| `moderation_blocked` (400) | 422 | `moderation_blocked` | « demande refusée par la modération » (message **générique**, catégories en **log** seulement **[docs]**) |
| `image_generation_user_error` | 422 | `prompt_rejected` | « reformulez la demande » |
| timeout | 504 | `timeout` | « la génération a dépassé le temps imparti » |
| Supabase injoignable | 503 | `store_unavailable` | **fail-closed**, aucun appel facturé |
| quota atteint | 429 | `daily_limit_reached` / `monthly_limit_reached` | format déjà géré par le client **[lu]** |

**Ne jamais réessayer** : 401, 403, quota, `moderation_blocked`, `*_user_error` **[docs]**.
Réessayer une fois avec backoff : 429 et 5xx.

### 7.3 Quota durable : quoi créer, et ce qu'il ne faut pas toucher

| Option | Verdict |
|---|---|
| `server/quotas.ts` (mémoire) | ❌ une image coûte ~50 messages ; un cold start rend le plafond décoratif |
| `ai_usage_daily` (existe en base) | ❌ consommerait des **messages de chat** — refusé par principe (précédent documenté : `docs/migration-preview-usage-proposition.md`) |
| **Nouvelle table `image_usage` + RPC `image_claim`** | ✅ 100 % additif, calqué sur `preview_usage`/`preview_claim` |

La migration doit : ne **rien** modifier d'existant (`voice_*`, `preview_usage`, `subscriptions`),
créer `image_usage (user_id, usage_day, used)`, un compteur **mensuel**
(`image_usage_monthly` ou `used_month`), la RPC `image_claim(p_user_id, p_day_limit,
p_month_limit, p_now)` atomique en une seule instruction, et le bucket Storage.

### 7.4 Règle de dégradation

Si le compteur est illisible → **503, aucun appel OpenAI**. Une image non comptée est une
facture ouverte ; c'est exactement la décision déjà prise pour `preview_claim` et
`voice_reserve` **[lu]**.

---

## 8. Points à trancher avant d'écrire du code

### 8.1 Divergences **base réelle** vs **dépôt** (constat, non corrigé)

Interrogé le 2026-12-08 **[vérifié en base]** :

| | Preview (`jpxiextqorlsfmilctpc`) | Production (`lzssvmpvqazhlrrmltct`) | Dépôt |
|---|---|---|---|
| `ai_usage_daily`, `ai_usage_events`, RPC `ai_usage_*` | présents | présents | **aucun fichier** (ni code, ni migration) |
| `preview_usage` + `preview_claim` | présent | présent | migration `20261205140000_preview_usage.sql` |
| `voice_usage_daily` | présent | présent | migration `20261125164744_voice_usage.sql` |
| `avatar_url` / bucket `avatars` | bucket présent | bucket présent | migration `avatars_storage` |
| Bucket pour images générées | **absent** | **absent** | — |

Autrement dit : **un système de quota durable `ai_usage_*` existe en base et n'est appelé par
aucun code du dépôt.** Je ne le réutilise pas et je ne le supprime pas — mais il faudra décider
un jour s'il est l'avenir du quota de chat (auquel cas `consumeQuota` en mémoire devrait
migrer dessus) ou un vestige à archiver. **Ce n'est pas dans le périmètre de cette PR.**

### 8.2 Décisions qui t'appartiennent

1. **Bucket privé + URL signée** (7 jours, régénération au chargement) ou **bucket public +
   UUID non devinable** ? Le privé est plus propre mais casse les images des conversations
   locales après expiration ; le public est simple et durable. *Recommandation : privé + URL
   signée longue, avec régénération côté client sur erreur de chargement.*
2. **Rétention** : purge des images à 90 jours ? (sinon le Storage devient le poste de coût
   dominant à long terme)
3. **Plafonds** du § 6.3 : à valider ou à ajuster.
4. **Qualité par défaut** : `medium` (recommandé) ou `low` sur Découverte ?
5. **Retrait du rewrite `/img-gen`** : je propose de le **retirer** (proxy ouvert, aucun auth,
   aucun quota). Le garder comme repli laisse une porte facturée par un tiers inconnu.
6. **Vercel** : le connecteur refuse les lectures. Confirme que la clé `VEYVRO_AI_API_KEY` est
   aussi présente en **Preview** (sinon la fonctionnalité ne marchera pas avant la Production).

---

## 9. Plan d'implémentation (aucune étape avant ta validation)

**Phase 0 — preuves (aucun code, 15 min)**
`npm run ai:models` avec la clé de déploiement → confirmer que `gpt-image-2.6-flare` est bien
dans `/v1/models` pour ce compte. Sans cette ligne, les phases suivantes sont théoriques.

**Phase 1 — socle serveur, sans effet utilisateur**
`server/image/catalog.ts`, `server/image/provider.ts`, `api/image.ts` avec auth + validation +
erreurs, **sans** quota ni Storage : la route répond `404 not_configured` tant que la clé
`VEYVRO_IMAGE_MODEL` n'est pas posée. Tests unitaires réseau stubbé.

**Phase 2 — persistance**
Migration `image_usage` + `image_claim` + bucket ; `server/image/quota.ts` et `store.ts`.
Tests SQL sans base (`scripts/sql/`, précédent : `voice-usage.sql.test.mjs`).

**Phase 3 — bascule du frontend**
`imageService.js` : défaut `backend`, `seed` retiré, `model` ignoré ; `imageIntent.js` : modèle
OpenAI. `planLimits.ts` : `imagesPerDay`/`imagesPerMonth`. Pollinations conservé derrière
`VITE_IMAGE_PROVIDER=pollinations` pour un retour arrière immédiat.

**Phase 4 — nettoyage**
Suppression du rewrite `/img-gen`, mise à jour `.env.example`, `docs/image-generation.md`,
`vercel.json` (`maxDuration`).

Chaque phase est **indépendamment revertsable** et **ne touche ni le chat ni la voix**.

---

## 10. Plan de tests

### 10.1 Tests automatisés (style du dépôt : `node:assert`, `fetch` stubbé, zéro réseau)

| # | Ce qui est prouvé |
|---|---|
| 1 | `POST /api/image` sans `Authorization` → **401**, **aucun** appel réseau |
| 2 | token invalide → 401 ; Supabase injoignable → **503 fail-closed** |
| 3 | clé fournisseur absente → 503 `missing_api_key`, prompt non transmis |
| 4 | plan sans droit image → 403 `plan_required`, aucun appel facturé |
| 5 | quota journalier/mensuel atteint → 429 avec `used`/`limit`/`retry_after` |
| 6 | compteur Postgres injoignable → **503, l'API OpenAI n'est pas appelée** |
| 7 | `1024×576` → `size: "1536x1024"` ; `576×1024` → `"1024x1536"` ; `1024×1024` conservé |
| 8 | `seed` et `model` envoyés par le client → **absents** du corps OpenAI |
| 9 | `moderation_blocked` → 422 message **générique**, catégories en log, jamais au client |
| 10 | 429 OpenAI → **un** réessai ; 401/403/quota → **zéro** réessai |
| 11 | réponse OpenAI sans donnée image → 502 explicite, pas un 200 vide |
| 12 | corps de réponse < ~40 Ko (URL, pas base64) |
| 13 | **aucune** trace de la clé ni du JWT dans le corps, les en-têtes ou les logs |
| 14 | le contrat client (`{ url }` https) est respecté — test avec le vrai `validateImageBlock` |
| 15 | schéma : `image_usage`/`image_claim` cohérents SQL ↔ TypeScript (comme `schema-alignment.test.mjs`) |

### 10.2 Vérifications manuelles (après déploiement Preview)

1. `GET /api/voice-readiness` → la clé est toujours là (non-régression).
2. Un message de chat normal → **streaming identique** (contrat SSE intact).
3. Un aperçu vocal → **inchangé**.
4. « Génère une image de BMW M3 E46 » → image réelle, URL servie, quota décrémenté.
5. Deux générations simultanées → **une seule** consommée si le quota restant est 1.
6. Prompt interdit → message générique, pas de fuite de catégorie.
7. Après redéploiement : l'image d'une ancienne conversation s'affiche encore.

### 10.3 Avertissement sur `npm test`

`npm test` **ne peut pas** servir de porte d'acceptation en l'état : trois suites importent des
modules **absents du dépôt** — `../src/lib/entitlement.ts` (×2), `auth.ts`, `supabaseClient.ts`,
`paddlePlanChange.ts`, `purchaseGuard.ts`. Elles échoueront indépendamment de mon travail.
Je propose de valider avec `npm run test:image` + `npm run test:voice` + `npm run test:schema` +
`npm run typecheck`, et de traiter la dette des suites manquantes dans un lot séparé.

---

## 11. Ce que je n'ai pas vérifié (liste exhaustive, pour ne rien laisser croire)

1. Les variables d'environnement **du projet Vercel** (connecteur refusé).
2. La présence de la clé en environnement **Preview** (seule la Production est prouvée).
3. Les **modèles réellement accessibles** à ce compte (nécessite `npm run ai:models` avec la clé).
4. La **vérification d'organisation** OpenAI, prérequis possible des modèles GPT Image **[docs]**.
5. Les **tokens image exacts** de 2.5/2.6 (non publiés ; estimation basée sur gpt-image-2, même tarif).
6. La latence réelle de mon compte (annoncée jusqu'à 2 min **[docs]**).

**Aucune ligne de code n'a été modifiée. Aucune migration n'a été appliquée. Rien n'a été déployé.**
