# Limitation des aperçus vocaux — SQL et plan d'intégration

**Statut : VALIDÉ ET INTÉGRÉ dans la PR #16. Non appliqué sur Supabase.**

- Migration versionnée : `supabase/migrations/20261205140000_preview_usage.sql`
- Aucune requête d'écriture envoyée à Supabase, aucune donnée distante modifiée
- Aucun déploiement, aucun quota Voice Live touché, PR #16 **non fusionnée**

Trois décisions du propriétaire appliquées à la lettre :

| Décision | Mise en œuvre |
|---|---|
| Migration autorisée et intégrée | fichier versionné, horodatage postérieur à toutes les migrations existantes |
| Fail-closed obligatoire, HTTP 503 | `limiter_unavailable` → 503, **avant** tout appel OpenAI (testé) |
| 40 nouveaux aperçus / compte / jour | `PREVIEW_DAILY_LIMIT = 40`, fenêtre mémoire alignée sur 24 h |

Le SQL est dans la migration. Ce document explique chaque objet et chaque
décision d'intégration.

---

## 0. Le défaut, mesuré et non supposé

`server/previewLimit.ts` compte les aperçus en mémoire, par instance. J'ai
mesuré ce que cela donne avec **8 processus distincts** (ce que Vercel fait) et
un seul compte :

```
8 processus × 40 crédits = 320 crédits accordés pour un plafond annoncé de 40
```

**8× le plafond.** Et le nombre d'instances n'est borné par aucune configuration
Vercel : le multiplicateur est arbitraire. À 0,005 $ l'aperçu, 1 000 comptes
robotisés sur 20 instances font **4 000 $/h**.

C'est ce que la migration ferme.

---

## 1. La table `preview_usage`

```sql
create table if not exists public.preview_usage (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  usage_day  date        not null,
  used       integer     not null default 0,
  updated_at timestamptz not null default now(),
  constraint preview_usage_pkey primary key (user_id, usage_day),
  constraint preview_usage_used_non_negative check (used >= 0)
);
```

| Colonne / contrainte | Rôle | Pourquoi ce choix |
|---|---|---|
| `user_id` → `auth.users` `on delete cascade` | isole le compteur par compte | Supprimer un compte ne laisse pas d'orphelin (vérifié). Un `user_id` inexistant est **rejeté** par la clé étrangère plutôt que de créer une ligne inexploitable. |
| `usage_day` | jour **UTC** | Un seul minuit pour tous, quel que soit le fuseau. Sinon un utilisateur pourrait obtenir deux fois son quota en changeant de fuseau. |
| `used` | aperçus consommés ce jour | C'est un compteur d'**appels**, pas de secondes. Le temps reste mesuré par `voice_settle`, non modifié. |
| `updated_at` | audit et diagnostic | Ne sert **jamais** à décider — même parti pris que `voice_sessions.created_at`. |
| `primary key (user_id, usage_day)` | **le cœur technique** | C'est cette contrainte qui rend l'incrément atomique (§3). Sans elle, pas d'`on conflict`. |
| `check (used >= 0)` | garde-fou | Un compteur ne doit pas pouvoir reculer, même par erreur de code. |

### Aucun index supplémentaire — et c'est un choix, pas un oubli

La clé primaire composite **est déjà** un B-tree. Tous les accès passent par son
préfixe exact :

- `preview_claim` → `insert … on conflict (user_id, usage_day)`
- une future lecture « combien reste-t-il » → `where user_id = … and usage_day = …`

Un index sur `user_id` seul serait **redondant** (c'est un préfixe de la PK) et
coûterait une écriture à chaque aperçu. J'ai vérifié qu'il n'y en a qu'un :

```
PASS  un seul index, celui de la PK (preview_usage_pkey) — aucun index superflu
```

Pas de purge automatique pour l'instant : une ligne par compte actif et par
jour, la table reste minuscule. Une purge à 90 jours pourra venir plus tard,
séparément, quand le volume le justifiera — pas avant, pas « au cas où ».

---

## 2. La politique RLS — **aucune**, volontairement

```sql
alter table public.preview_usage enable row level security;
revoke all on public.preview_usage from public, anon, authenticated;
grant all on public.preview_usage to service_role;
```

**Trois verrous, pas un** :

1. **RLS activée sans aucune politique** → refus par défaut pour tous les rôles
   non privilégiés.
2. **`revoke all` sur la table** → même si quelqu'un ajoutait une politique par
   erreur plus tard, le privilège manquerait encore.
3. **Aucun `grant select`** → le navigateur n'a aucun chemin de lecture.

Vérifié sur PostgreSQL réel :

```
PASS  authenticated ne peut pas lire la table (privilège révoqué + RLS)
PASS  authenticated ne peut PAS appeler preview_claim (pas d'auto-crédit)
```

### Correction d'une affirmation de mon document précédent

J'avais écrit « RLS sans politique, **comme `voice_usage_daily`** ». C'est
**faux** : `voice_usage_daily` a une politique `select` pour `authenticated`
(migration `20261125164744_voice_usage.sql` l.241-244), parce que l'interface
affiche les minutes restantes.

Ici, la différence est assumée et justifiée : le solde d'aperçus est renvoyé par
la route (`previewsLeft`) au moment de l'appel ; aucune interface ne lit cette
table. Tant que ce n'est pas le cas, **ne rien exposer est strictement plus
sûr**. Si un affichage « X aperçus restants » est ajouté un jour, il suffira de
deux instructions additives, documentées dans le fichier SQL.

---

## 3. La fonction `preview_claim` — l'atomicité

```sql
create or replace function public.preview_claim(
  p_user_id uuid,
  p_limit   integer,
  p_now     timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_day  date := (p_now at time zone 'utc')::date;
  v_used integer;
begin
  -- … garde-fous …
  insert into public.preview_usage as pu (user_id, usage_day, used, updated_at)
  values (p_user_id, v_day, 1, p_now)
  on conflict (user_id, usage_day) do update
    set used = pu.used + 1, updated_at = p_now
    where pu.used < p_limit
  returning pu.used into v_used;

  if v_used is null then … return refus … end if;
  return accord avec remaining et reset_at;
end;
$$;
```

### Pourquoi c'est atomique

Trois mécanismes se combinent, et **un seul** serait insuffisant :

| Mécanisme | Ce qu'il apporte |
|---|---|
| `on conflict (user_id, usage_day) do update` | L'incrément et le test sont **une seule instruction**. Il n'existe aucun instant où le code « lit puis décide puis écrit ». |
| `where pu.used < p_limit` sur le `do update` | Quand le plafond est atteint, l'`update` **ne s'applique pas** → `returning` ne renvoie rien → `v_used` reste `null` → refus. **Le refus n'écrit rien.** |
| Verrou de ligne implicite pris par `on conflict do update` | Les requêtes concurrentes sur la même ligne se **sérialisent** : la deuxième attend, puis voit la valeur incrémentée par la première. |

### Preuve : le harnais sait échouer

Un test qui passe ne prouve rien s'il ne peut pas échouer. J'ai donc écrit la
version **naïve** (deux instructions : `select` puis `update`) et je l'ai passée
au même harnais :

```
TÉMOIN naïf : 38 crédits accordés pour une limite de 10
→ sur-attribution de 280 %
```

Puis le SQL proposé, mêmes conditions (40 connexions TCP distinctes, 40
transactions réellement simultanées) :

```
limite   1 ·  50 connexions simultanées →   1 accordé,  used=1    (144 ms)
limite  10 ·  40 connexions simultanées →  10 accordés, used=10   ( 98 ms)
limite  40 ·  80 connexions simultanées →  40 accordés, used=40   (201 ms)
limite 100 · 100 connexions simultanées → 100 accordés, used=100  (277 ms)
```

**Le témoin sur-attribue de 280 %, le SQL proposé ne dépasse jamais le
plafond.** C'est la démonstration que la course était réelle et qu'elle est
fermée.

> **Correction d'honnêteté sur le tour 2** : mon test précédent utilisait PGlite,
> qui est **mono-connexion** — les « 20 requêtes concurrentes » étaient donc
> exécutées en séquence et ne prouvaient rien sur la concurrence. Les chiffres
> ci-dessus viennent d'un **vrai PostgreSQL 19** (binaire `@embedded-postgres`,
> 40 à 100 connexions TCP réelles). La conclusion est la même, la preuve est
> enfin valable.

### Pourquoi `security definer` + `revoke`

Sans le `revoke`, un compte authentifié pourrait appeler la RPC avec
`p_limit = 100000` et **s'auto-créditer**. C'est le modèle exact des dix
fonctions `voice_*` déjà en place (migration voix, l.947-967).

Le `set search_path = public` est obligatoire avec `security definer` : sans lui,
un schéma malveillant dans le `search_path` de l'appelant pourrait détourner les
objets référencés par la fonction.

### Les garde-fous d'entrée

| Entrée | Comportement | Pourquoi |
|---|---|---|
| `p_user_id` null | exception explicite | Sinon une ligne inexploitable |
| `p_limit <= 0` | exception explicite | Sinon `where pu.used < p_limit` refuserait en boucle **sans explication** |
| `p_now` injectable | défaut `now()` | Permet de tester le passage de minuit sans attendre |

---

## 4. Ce que la réponse contient

```jsonc
// accordé
{ "ok": true,  "used": 1, "limit": 40, "remaining": 39, "reset_at": "2026-12-06T00:00:00+00:00" }
// refusé
{ "ok": false, "kind": "preview_limit", "used": 40, "limit": 40, "reset_at": "2026-12-06T00:00:00+00:00" }
```

`reset_at` permet à la route de calculer un `Retry-After` **exact** au lieu d'un
`3600` arbitraire. Le refus n'écrit rien, donc le compteur reste honnête.

---

## 5. Persistance et partage entre instances — vérifié

| Contrôle | Résultat |
|---|---|
| 2 crédits consommés, puis relus depuis une **nouvelle connexion** | `PASS  used=2` |
| **8 connexions distinctes** lisent le compteur | `PASS  les 8 lisent la MÊME valeur` |
| Nouveau jour UTC | `PASS  compteur neuf` |
| 10 refus consécutifs | `PASS  used reste 3` |

En mémoire : 8 instances = 8 compteurs = **320 crédits**.
En base : 8 instances = 1 ligne = **40 crédits**. C'est tout l'objet de la
migration.

---

## 6. Isolement des comptes — vérifié

| Attaque / cas | Résultat |
|---|---|
| 3 comptes consomment en parallèle | `PASS` chacun son compteur, indépendants |
| A épuisé, B demande | `PASS` B n'est **pas** affecté par le refus de A |
| Rejouer l'id d'un compte épuisé | `PASS` refusé, aucun crédit rendu |
| Requête visant A | `PASS` le compteur de B n'est pas touché |
| `authenticated` appelle la RPC avec `p_limit=100000` | `PASS` **permission denied** |
| Suppression du compte | `PASS` cascade, aucun orphelin |

Le seul chemin d'écriture est la RPC, réservée au `service_role`. Et la route
appelle la RPC avec `access.userId`, tiré du **jeton vérifié** par
`authorizeRequest` — jamais du corps de la requête. Un client ne peut donc pas
nommer le compte dont il consomme les crédits.

---

## 7. Plan d'intégration dans `api/voice-preview.ts`

**Aucun fichier de code n'est modifié à ce stade.** Voici le changement exact,
pour validation.

### 7.1 Nouveau module `server/previewStore.ts` (~70 lignes)

Calqué sur `api/paddle-webhook.ts` l.290-300 (`supabaseRequest`, service role) :

```ts
export type PreviewClaim =
  | { ok: true; remaining: number; resetAt: string }
  | { ok: false; kind: "preview_limit"; resetAt: string }
  | { ok: false; kind: "store_unavailable" };

export async function claimPreview(
  env: AccessEnv, userId: string, limit: number, nowMs = Date.now(),
): Promise<PreviewClaim> {
  // POST {url}/rest/v1/rpc/preview_claim  { p_user_id, p_limit, p_now }
  // apikey + Authorization: Bearer <service role>   ← jamais transmis au client
  // timeout 5 s (AbortController) → store_unavailable
}
```

Points de conception :

- **Le `service_role` key ne quitte jamais le serveur.** Elle est lue par
  `readAccessEnv()`, déjà présent.
- **Timeout court (5 s)** : c'est un compteur, pas une conversation. Une base
  lente ne doit pas faire attendre l'utilisateur 20 s.
- **Aucun corps d'erreur Supabase renvoyé au client** — même règle que
  `provider_rejected`.

### 7.2 Modification de `api/voice-preview.ts` (3 endroits)

**a) L'import**

```ts
import { claimPreview } from "../server/previewStore.js";
```

**b) Après `authorizeRequest`, remplacer le bloc l.144-155**

```ts
// ── 2. Budget : mémoire (premier rideau) puis base (autoritaire) ─────────
const memory = consumePreviewCredit(access.userId);
if (!memory.ok) {
  response.setHeader?.("Retry-After", String(memory.retryAfterSeconds));
  return response.status(429).json({ code: "preview_rate_limited", … });
}

const claim = await claimPreview(accessEnv, access.userId, PREVIEW_LIMIT_DEFAULT);
if (!claim.ok) {
  if (claim.kind === "store_unavailable") {
    // FAIL-CLOSED : sans compteur partagé, on n'ouvre pas de session facturée.
    return response.status(503).json({ code: "limiter_unavailable", … });
  }
  const retry = Math.max(1, Math.ceil((Date.parse(claim.resetAt) - Date.now()) / 1000));
  response.setHeader?.("Retry-After", String(retry));
  return response.status(429).json({ code: "preview_rate_limited", … });
}
```

**c) La réponse 200, l.256**

```ts
previewsLeft: claim.remaining,   // ← au lieu de credit.remaining
```

### 7.3 Pourquoi garder les deux rideaux

| Rideau | Coût | Rôle |
|---|---|---|
| Mémoire | 0 réseau | Arrête une boucle serrée dans **la même** instance avant tout aller-retour. C'est la majorité des abus réels. |
| Base | 1 requête | Plafond **réel**, commun à toutes les instances. |

Retirer le rideau mémoire ferait payer un aller-retour Supabase à chaque aperçu
d'une rafale locale. Les deux ensemble coûtent moins cher que l'un ou l'autre
seul.

### 7.4 Décision à valider : le comportement en cas de panne

**Je propose fail-closed (503)**, par cohérence avec `voice_reserve`, qui refuse
déjà une session si la base est injoignable. Un compteur indisponible ne doit
pas devenir un budget illimité. Le coût : pendant une panne Supabase, les
aperçus sont indisponibles — mais **le reste de l'application aussi**, donc la
gêne est cohérente, pas nouvelle.

L'alternative (fail-open) laisserait la facture ouverte exactement quand plus
rien ne la surveille. **Je la déconseille.**

### 7.5 La fenêtre : 40 par jour, pas 40 par heure

`PREVIEW_LIMIT_DEFAULT` reste 40, mais la fenêtre passe d'heure à jour.

Raison : le cache `recordingsRef` rend les réécoutes **gratuites**. Une fenêtre
horaire punirait un utilisateur légitime qui explore le catalogue en profondeur
le matin puis y revient l'après-midi. Une fenêtre journalière de 40 couvre
largement 28 voix + quelques réécoutes, et divise par 24 le risque d'abus.

### 7.6 Tests à faire évoluer (jamais affaiblir)

`scripts/voice.test.mjs` (134 contrôles) devra recevoir :

- ✚ RPC accordée → 200, `previewsLeft` décrémenté
- ✚ RPC refusée → 429, `Retry-After` calculé depuis `reset_at`
- ✚ RPC injoignable → 503 `limiter_unavailable`, **aucun appel fournisseur**
- ✚ vérifier que `claimPreview` **ne transmet jamais** la clé de service au client
- ✚ la limite mémoire reste testée (premier rideau)

Aucune assertion existante n'est supprimée : les cas « limite mémoire atteinte »
restent valides, ils testent le premier rideau.

---

## 8. Coût et risques de cette migration

| Élément | Coût |
|---|---|
| Nouvelle table | ~40 octets par compte actif et par jour |
| Nouvelle fonction | négligeable |
| Aller-retour supplémentaire par aperçu | ~10-30 ms sur une route qui en prend déjà des milliers |
| Nouvelle dépendance | **aucune** |
| Nouveau secret | **aucun** (service role déjà présente) |
| Nouveau point de panne | Supabase — déjà critique pour l'authentification |

| Risque | Parade |
|---|---|
| Rejouer la migration | `if not exists` + `create or replace`, aucun `DROP` — vérifié |
| Panne Supabase | 503 fail-closed, aperçus indisponibles pendant la panne |
| Croissance de la table | 1 ligne/compte/jour ; purge à 90 jours ajoutable plus tard |
| Oubli d'index | Aucun nécessaire : la PK couvre tous les accès (vérifié) |

**Ce que la migration ne fait pas** : aucun `DROP`, aucun `ALTER` de table
existante, aucune modification de `voice_usage_daily`, `voice_sessions`,
`subscriptions`. Aucune minute vocale accordée, rien de facturé.

---

## 9. Ce qu'il reste à décider

1. **Appliquer la migration ?** — c'est ta décision, le SQL est prêt.
2. **Fail-closed (503) ou fail-open ?** — je recommande fail-closed.
3. **40 par jour, ou une autre valeur ?** — 40 couvre 28 voix + réécoutes.

Après accord : créer `supabase/migrations/<timestamp>_preview_usage.sql`,
intégrer le code (§7), faire évoluer les tests, puis rejouer toute la suite.

---

## 10. État livré : résultats mesurés

Tout ce qui suit a été exécuté, pas seulement écrit.

| Suite | Avant | Après |
|---|---|---|
| `test:voice` | 134 | **156** |
| `test:voice-sql` | 34 | 34 |
| `test:preview-sql` | — | **14** (nouveau) |
| `test:access` / `quotas` / `avatar` / `chat-access` / `ai` | 21 / 16 / 10 / 20 / 16 | inchangés |
| `typecheck` | 0 | **0** |
| `build` | vert | **vert** |

### Les tests savent échouer — mutations vérifiées

Un test qui passe ne prouve rien s'il ne peut pas échouer. Cinq mutations ont
été injectées dans le code livré, puis retirées :

| Mutation | Test qui l'attrape |
|---|---|
| Panne réseau → accorde un crédit (fail-open) | « une base injoignable refuse l'aperçu » |
| Plafond confondu avec une panne | « le plafond atteint est distingué d'une panne » |
| `p_user_id` remplacé par une constante | « p_user_id vient du compte vérifié » |
| La route saute le compteur partagé | « la route interroge le compteur partagé » |
| Fail-open dans la route elle-même | « base injoignable → 503 » (reçue 429) |

### Ce qui est vérifié de bout en bout dans la route

Le handler réel est appelé, avec un faux Supabase et un faux OpenAI :

- crédit accordé → **200**, fournisseur appelé **une fois**, `previewsLeft` = 39 (valeur de la base)
- plafond atteint → **429** `preview_daily_limit`, **0 appel OpenAI**
- Supabase injoignable → **503** `limiter_unavailable`, **0 appel OpenAI**
- `user_id` et `limit` envoyés dans le corps de la requête → **ignorés**
- erreur OpenAI après réservation → **502**, crédit **non remboursé**

### Application de la migration (par le propriétaire, hors de cette PR)

`supabase/migrations/20261205140000_preview_usage.sql` est **versionnée mais non
appliquée**. Aucune donnée distante n'a été touchée.

Ordre recommandé :

1. **Sauvegarde** : le tableau de bord Supabase fait un point de restauration
   avant toute migration. Noter son horodatage.
2. **Vérifier l'état** : `supabase migration list` → les trois migrations
   existantes doivent être « applied », la nouvelle « pending ».
3. **Appliquer** : `supabase db push --linked`. Le fichier est enveloppé dans un
   `begin; … commit;` : en cas d'erreur, **rien n'est appliqué**.
4. **Vérifier** : `select * from public.preview_usage;` → 0 ligne, et
   `select proname from pg_proc where proname = 'preview_claim';` → 1 ligne.
5. **Déployer le code** ensuite. Le code déployé *avant* la migration
   répondrait 503 à chaque aperçu (fail-closed) : c'est sans danger, mais
   inutile. **La migration d'abord, le déploiement ensuite.**

**Retour arrière** : la migration est purement additive. En cas de problème :
`drop function public.preview_claim(uuid, integer, timestamptz); drop table public.preview_usage;`
puis redéployer le code précédent. Aucune donnée d'un autre objet n'est en jeu.
