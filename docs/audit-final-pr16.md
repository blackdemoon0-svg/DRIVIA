# Audit indépendant — PR #16, commits `499f580` puis `2cf6ec4`

Audit réalisé sans se fier aux compteurs du rapport : les tests ont été relus et
réexécutés, la migration a été exécutée sur un **vrai PostgreSQL 19**, et les
droits ont été relus dans les catalogues système, pas dans la documentation.

**Verdict : un défaut réel trouvé et corrigé. Le reste tient.**

---

## 1. Droits SQL effectifs de `preview_claim`

Migration `20261205140000_preview_usage.sql` exécutée telle quelle sur
PostgreSQL 19, puis inspection via `pg_proc`, `aclexplode` et
`has_function_privilege`.

| Contrôle | Résultat |
|---|---|
| Propriétaire | `postgres` — identique aux 10 fonctions `voice_*` |
| `SECURITY DEFINER` | actif (sans lui, la RPC ne pourrait pas écrire) |
| `search_path` | figé à `public` — empêche le détournement par un schéma malveillant |
| Volatilité | `VOLATILE` (attendu : elle écrit) |
| ACL réelle | `{postgres=X/postgres, service_role=X/postgres}` |
| `service_role` peut exécuter | **oui** |
| `authenticated` peut exécuter | **non** — vérifié aussi par un appel réel en `SET ROLE` → `permission denied` |
| `anon` peut exécuter | **non** — idem |
| `PUBLIC` (grantee 0) | **aucun privilège** |
| Table : RLS | activée, **zéro politique** |
| Table : `authenticated` / `anon` en SELECT | **aucun privilège** |

`preview_claim` suit **exactement** le modèle des dix fonctions `voice_*`
(secdef, même owner, `search_path` figé, `authenticated` exclu). Aucune
divergence de style ni de sécurité.

---

## 2. Journée de quota en UTC

| Contrôle | Résultat |
|---|---|
| `usage_day` est de type `DATE` | oui — pas de dérive horaire possible |
| 23h30 UTC puis 00h30 UTC | **deux journées distinctes** : le fuseau local n'influe pas |
| Colonnes produites | `2026-12-05`, `2026-12-06` (dates UTC pures) |
| `reset_at` | `2026-12-06T00:00:00.000Z` — minuit UTC exact |

Le calcul `(p_now at time zone 'utc')::date` est correct et ne dépend pas du
`TimeZone` de la session.

---

## 3. La réservation précède tout appel OpenAI

Ordre vérifié dans `api/voice-preview.ts`, par positions dans le fichier **et**
par un test de bout en bout :

```
identité (authorizeRequest) → rideau mémoire → base (claimPreview) → OpenAI
```

Le test d'intégration appelle le handler réel : au plafond atteint, **0 appel
OpenAI** ; base injoignable, **0 appel OpenAI**. Les deux sont des assertions
sur un compteur d'appels, pas sur une intention.

---

## 4. Aucune panne Supabase ne contourne le plafond

Cinq formes de panne testées, toutes → `store_unavailable` → **503**, jamais un
crédit accordé :

- erreur HTTP (500) ; réseau coupé ; dépassement de délai ;
- corps vide, `null`, `{}`, `[]` ;
- `ok: false` **sans** `kind` reconnu → traité comme une panne, jamais comme un
  accord (c'est le sens de lecture le plus sûr).

Trois mutations injectées puis retirées le confirment : passer le module en
fail-open, ou la route, fait échouer un test nommé.

---

## 5. Cache audio — **un défaut trouvé, corrigé**

Les contrôles statiques de `voice.test.mjs` vérifiaient que `recordingsRef`
existe. Ils ne pouvaient pas voir que **la branche de rejeu n'était jamais
atteinte**. Un test exécuté avec le hook React **réel** (navigateur simulé) l'a
montré :

```
avant  : après l'écoute, playingId = "brise"   ← le bouton affiche ■ Arrêter
         1er clic sur ▶ → playingId = null, AUCUN lecteur créé, 0 son
         2e clic        → le son se joue enfin
après  : après l'écoute, playingId = null
         1er clic sur ▶ → lecteur sur blob:, son joué, 0 appel réseau
```

**Cause** : `commit()` posait `playingId = voiceId` dès que l'échantillon était
en cache, alors que la session venait d'être fermée. Le clic suivant prenait
donc la branche « déjà en lecture → arrêter ».

**Gravité** : aucune facturation supplémentaire (le compteur réseau restait à 1
appel), mais l'interaction était cassée — il fallait deux clics pour réécouter,
et le premier ne produisait rien. C'est précisément ce que la fonctionnalité
promet de rendre gratuit et immédiat.

**Correction** : `commit()` ne prétend plus être en lecture. La pastille du
cache signale l'échantillon et rend le clic suivant gratuit. Commit `2cf6ec4`.

**Non-régression** : `scripts/preview-cache.test.mjs` (8 contrôles) vérifie que
dix réécoutes consécutives ne provoquent **qu'une seule** session facturée, et
il **échoue** si la régression est réintroduite (vérifié).

**Cas limite vérifié** : sans `MediaRecorder` (navigateur ancien, refus), la
session WebRTC est bien fermée et l'interface ne reste pas bloquée en
chargement.

### Ce que ce test ne prouve pas

Il simule `RTCPeerConnection`, `Audio`, `MediaRecorder` et `fetch`. Il prouve
la **gratuité** d'une réécoute et le **bon lecteur** ; il ne prouve **pas**
l'audibilité. Le son réel reste à vérifier par
`docs/test-audio-navigateur.md`, qui n'a **pas** été exécuté.

---

## 6. Rien de hors périmètre n'a été modifié

`git diff a1d3a94..HEAD` sur `supabase/migrations/20261125164744_voice_usage.sql`,
`server/voiceUsage.ts`, `server/quotas.ts`, `server/planChangeGuard.ts`,
`api/paddle-webhook.ts` → **vide**.

- Aucune migration appliquée : le fichier est versionné, marqué « non appliqué »,
  et aucun `supabase db push --linked` n'a été exécuté (aucune occurrence dans
  le code).
- Aucune donnée distante modifiée. Les suites qui touchent Supabase échouent
  **préexistantes** (`ERR_MODULE_NOT_FOUND`), donc aucune écriture n'a eu lieu.
- Aucun quota Voice Live, aucun abonnement, aucun paiement touché.
- `package.json` : une ligne de script ; `package-lock.json` **non modifié**
  (`react-test-renderer` installé avec `--no-save --no-package-lock`).

---

## 7. Tests : réellement exécutés vs simulés

| Suite | Nature | Résultat |
|---|---|---|
| `test:voice-sql` (34) | **vraie migration voix** dans PostgreSQL (PGlite) | PASS |
| `test:preview-sql` (14) | **vraie migration aperçus** dans PostgreSQL (PGlite) | PASS |
| `test:voice` (156) | handler réel, faux HTTP Supabase/OpenAI | PASS |
| `test:preview-cache` (8) | **hook React réel**, navigateur simulé | PASS |
| `test:access` / `quotas` / `avatar` / `chat-access` / `ai` | unitaires | 21 / 16 / 10 / 20 / 16 |
| `typecheck` / `build` | — | 0 erreur / vert |

**Hors dépôt, exécuté pendant l'audit** : la migration sur **PostgreSQL 19 réel**
(20 contrôles de droits et d'UTC), et une **course de 40 à 100 connexions TCP
simultanées** (1/10/40/100 crédits sous 50/40/80/100 connexions → jamais un
crédit de trop ; un témoin non atomique sur-attribuait de 280 %).

**Jamais exécuté, et déclaré comme tel** : une session GPT-Live réelle, un son
audible, un vrai navigateur. L'environnement ne le permet pas (pas de clé
fournisseur, pas de binaire de navigateur installable).

---

## 8. Risques restants

| Risque | Gravité | Statut |
|---|---|---|
| Le cache est en **mémoire de page** : un rechargement perd les échantillons et une nouvelle écoute coûte un crédit | moyenne | **assumé**, volontaire (le brief interdit de stocker des échantillons ailleurs sans validation). La limite de 40/jour l'absorbe. |
| Le cache survit à la **déconnexion** du compte dans le même onglet | faible | les blobs restent en mémoire JS ; aucune donnée persistée, rien à nettoyer au rechargement. |
| **Pas de purge** de `preview_usage` | faible | 1 ligne/compte/jour. Une purge à 90 jours est documentée, à ajouter quand le volume le justifiera. |
| Une panne prolongée de Supabase rend les aperçus indisponibles | assumé | c'est le **fail-closed** demandé ; le reste de l'application est de toute façon indisponible. |
| Un échec fournisseur consomme un crédit sur 40 | faible | **décision assumée** et documentée : rembourser ouvrirait la porte au rejeu infini d'une requête qui échoue tard. |
| Audibilité non vérifiée | **réelle** | protocole manuel à exécuter. Aucun test automatisé ne peut la couvrir ici. |

---

## 9. Verdict

| Point demandé | Verdict |
|---|---|
| Droits de `preview_claim`, propriétaire, `search_path`, `service_role` | **conformes**, relus dans les catalogues |
| Journée de quota en UTC | **correcte**, testée au passage de minuit |
| Réservation avant OpenAI | **garantie**, testée par compteur d'appels |
| Panne Supabase non contournable | **garantie**, 5 formes de panne + 3 mutations |
| Cache audio sans appel API à la réécoute | **corrigé** (défaut réel) et verrouillé par un test |
| Aucun fichier / quota / abonnement / donnée Production modifié | **vérifié** |

**La PR #16 peut être fusionnée après** exécution du protocole audio manuel.
Le seul défaut trouvé était dans l'interface de réécoute, et il est corrigé.
