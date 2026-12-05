# Tour 2 — rapport

Deux volets demandés avant fusion de la PR #16 : **la limitation globale des
aperçus** et **un test audio en vrai navigateur**. Voici, sans arrondi, ce qui a
été réellement testé et ce qui ne l'a pas été.

## En une phrase

La limitation globale est **résolue sur le papier et le SQL est vérifié par
exécution** (13 contrôles, dont un test de concurrence) ; le test audio en
navigateur **n'a pas été exécuté** — l'environnement ne peut pas ouvrir de
session GPT-Live, et je ne prétends pas le contraire.

---

## 1. La limitation globale — étude terminée, SQL vérifié

### Le défaut

`server/previewLimit.ts` compte les aperçus **en mémoire, par instance**. Or
Vercel ne borne pas le nombre d'instances. Le plafond actuel n'en est donc pas un.

À 0,05 $/minute et 6 secondes par aperçu (0,005 $ pièce) :

| Compte | 1 instance | 5 instances | 20 instances |
|---|---|---|---|
| 1 utilisateur → 40 aperçus/h | 0,20 $ | — | — |
| 1 000 comptes robotisés | **200 $/h** | **1 000 $/h** | **4 000 $/h** |

Tant que l'inscription reste fermée c'est théorique. **Le jour de l'ouverture
publique, c'est une fuite directe.**

### Pourquoi je ne l'ai pas corrigé d'office

Deux fichiers du projet ont déjà tranché cette question, en toutes lettres :

- `server/quotas.ts` l.7-19 — « a durable counter needs a shared store … which
  means a migration: that is a separate, owner-approved step »
- `server/planChangeGuard.ts` l.8-15 — même raisonnement

Une migration est une décision de propriétaire, pas un effet de bord d'une PR.
**Aucune migration n'a été créée ni appliquée.** Le SQL complet est proposé dans
`docs/migration-preview-usage-proposition.md`.

### Ce qui a été vérifié, et comment

Le SQL proposé n'est pas resté théorique : je l'ai **exécuté** dans un
PostgreSQL 17 local (PGlite, en mémoire), sans aucune connexion à Supabase,
donc **sans toucher une seule donnée distante**. 13 contrôles :

| # | Contrôle | Résultat |
|---|---|---|
| 1-2 | S'applique, puis se rejoue sans erreur (idempotence) | ✅ |
| 3-4 | 3 crédits accordés, le 4ᵉ refusé avec `kind: "preview_limit"` | ✅ |
| 5 | Un refus **ne consomme rien** | ✅ |
| **6** | **20 requêtes concurrentes, limite 3 → exactement 3 accordées** | ✅ |
| 7-8 | Lendemain UTC = compteur neuf ; comptes isolés | ✅ |
| 9-11 | `anon` ne peut ni lire, ni écrire, ni appeler la RPC | ✅ refusé |
| 12-13 | `service_role` fonctionne ; suppression du compte → cascade sans orphelin | ✅ |

**Le contrôle 6 est la démonstration centrale** : c'est exactement le défaut du
compteur par instance, où 20 requêtes simultanées ouvrent 20 crédits. Ici,
elles en ouvrent 3. Le plafond tient.

L'exécution a d'ailleurs révélé deux détails absents de ma première rédaction :
la clé étrangère rejette un `user_id` inexistant (la route devra traduire en
`500`), et `p_limit <= 0` doit lever une exception sous peine de refus muet en
boucle. Les deux sont consignés.

### Recommandation

**Migration additive `preview_usage` + RPC `preview_claim`**, le compteur
mémoire restant en **premier rideau** (arrête les boucles locales sans
aller-retour réseau), la RPC devenant le compteur autoritaire. Fenêtre proposée :
**40 par jour** et non par heure — le cache rendant les réécoutes gratuites, une
fenêtre horaire punirait un usage légitime. **Fail-closed** (503) si la base est
injoignable, comme `voice_reserve` le fait déjà.

Coût : une table, une fonction, ~40 lignes de code. Pas de nouvelle dépendance,
pas de nouveau secret, pas de nouveau service.

**Décision attendue de ta part** : appliquer cette migration ou rester en
compteur par instance en assumant le risque chiffré ci-dessus.

---

## 2. Le test audio — **non exécuté**, et voici pourquoi

Je n'ai pas pu le faire, et je ne vais pas l'habiller.

| Obstacle | Vérifié comment | Conséquence |
|---|---|---|
| Aucune clé fournisseur | `VEYVRO_AI_API_KEY`, `OPENAI_API_KEY` **absentes** (noms seulement) | Aucune session GPT-Live ouvrable |
| Aucun navigateur installé | `chromium`, `firefox`, `playwright` absents | Pas de moteur WebRTC |
| Bibliothèques système manquantes | Chromium s'installe (75 M) et lance → `exit 127`, `libnspr4.so` / `libnss3.so` / `libnssutil3.so` introuvables | Le binaire ne démarre pas |
| Aucune source de secours | `apt` Debian, `cdn.playwright.dev`, `azureedge`, `googleapis` → **tous injoignables** ; seul `registry.npmjs.org` répond | Rien à installer |

**Aucun son n'a été entendu. Aucune session réelle n'a été ouverte. Aucun test
n'est déclaré réussi.**

### Ce qui reste démontré malgré tout

- Le **vrai handler** s'exécute : statuts, en-têtes, ordre des verrous, refus
  d'un jeton absent ou trop court. 30 contrôles hors dépôt (t1 4/4, t2 7/7,
  t3 6/6, t4 13/13).
- L'ordre asynchrone `stop() → ondataavailable → onstop → Blob` est **mesuré**,
  et le cache évite bien l'appel réseau (logique de décision vérifiée).
- **Non démontré** : une session WebRTC réelle, l'audibilité, le comportement
  d'un vrai navigateur, la forme des chunks d'un `MediaRecorder` réel.

### Le protocole pour le faire réellement

`docs/test-audio-navigateur.md` — 7 étapes, avec pour chacune l'attendu, les
codes d'erreur et leur signification, et deux vérifications objectives à coller
dans la console :

1. **Étape 4 (décisive)** : entendre Brise, et confirmer par
   `srcObject.getAudioTracks()` que la piste est `muted: false, state: "live"` —
   une interface qui *prétend* jouer ne prouve rien.
2. **Étape 6 (décisive)** : rejouer et vérifier que
   `performance.getEntriesByType('resource')` sur `/api/voice-preview` **ne
   bouge pas**. Si le compteur augmente, le cache est mort et chaque écoute est
   refacturée.

C'est le second point qui répond à ta vraie question : « le rejeu est-il
vraiment gratuit ? ». Le protocole le mesure au lieu de l'affirmer.

---

## 3. Ce que je n'ai pas fait

- ❌ Pas de migration créée ni appliquée — proposition seulement
- ❌ Pas de déploiement Production
- ❌ Aucune donnée Supabase modifiée (lecture seule : 3 comptes, tables d'usage vides)
- ❌ Aucun quota, abonnement, paiement touché — `voice_usage_daily` intact
- ❌ Pas de simulation d'OpenAI
- ❌ Pas de fusion de la PR #16

## 4. État

Deux documents ajoutés, aucun code modifié ce tour :

- `docs/migration-preview-usage-proposition.md` — proposition + preuves d'exécution
- `docs/test-audio-navigateur.md` — protocole exécutable par toi

La PR #16 reste **ouverte**, non fusionnée. Elle contient les correctifs du
tour 1 (route authentifiée, rejeu gratuit) dont les suites passent : `test:voice`
134, `test:voice-sql` 34, `typecheck` 0, `build` vert.

**Deux choses t'attendent** : ta décision sur la migration, et l'exécution du
protocole audio sur un poste réel. Je ne fusionne pas avant.
