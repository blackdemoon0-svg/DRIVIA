# Aperçus vocaux — limitation globale persistante

> **Statut : PROPOSITION. Rien n'est appliqué.** Aucune migration n'a été exécutée,
> aucun fichier de `supabase/migrations/` n'a été créé. Ce document existe pour
> être validé avant toute écriture en base.

---

## 1. Le problème, chiffré

`server/previewLimit.ts` (commit `12252c4`) limite les aperçus à **40 par compte
et par heure**. Le compteur vit dans la mémoire de **l'instance serverless**.

| Scénario (fenêtre d'une heure) | Coût |
|---|---|
| Un utilisateur qui reclique | 0,20 $ |
| Un curieux qui parcourt les 28 voix | 0,14 $ |
| 10 comptes automatisés | 2,00 $ |
| **1 000 comptes gratuits** | **200,00 $** |

Et le découpage par instance multiplie ce plafond :

| Instances actives | Plafond réel (1 000 comptes) |
|---|---|
| 1 | 200 $ / h |
| 5 | **1 000 $ / h** |
| 20 | **4 000 $ / h** |

**Le nombre d'instances n'est borné par aucune configuration** : Vercel monte en
parallèle avec le trafic, et chaque instance froide repart de zéro.

État réel en Production aujourd'hui : **3 comptes**, **0 abonnement**, tous les
journaux vides. Le risque est donc **théorique tant que l'inscription reste
fermée à 3 personnes**. Il devient réel dès l'ouverture publique.

---

## 2. Le projet a déjà tranché cette question — deux fois

`server/quotas.ts` et `server/planChangeGuard.ts` portent le même choix, avec le
même raisonnement :

> « They are explicitly NOT a billing meter and NOT an abuse-proof quota. A
> durable counter needs a shared store (a table with a dated row per account, or
> Redis), which means a migration: that is a separate, owner-approved step. »

Ce document **est** cette étape séparée. La cohérence avec l'existant plaide pour
le même remède : une table.

---

## 3. Options examinées

| Option | Disponible ici ? | Verdict |
|---|---|---|
| **Redis / Upstash / Vercel KV** | ❌ aucune dépendance, aucun secret en place ; ajouter un service externe pour un compteur | Écarté : nouvelle dépendance + nouveau secret + nouveau point de panne, pour un besoin que Postgres couvre déjà |
| **Migration Supabase (table + RPC)** | ✅ Postgres déjà là, accès `service_role` déjà utilisé par `api/paddle-webhook.ts` | ✅ **Retenu** |
| **Réutiliser `voice_usage_daily`** | ✅ existe | ❌ **Refusé** : écrire là consommerait le quota Voice Live. Un compte Découverte n'en a aucun → l'aperçu serait refusé, ou pire, le quota vocal serait corrompu. Interdit par la consigne. |
| **Réutiliser `ai_usage_daily`** | ✅ existe | ❌ **Refusé** : c'est le quota du **chat**. Un aperçu vocal consommerait des messages de chat. Semantiquement faux. |
| **Réutiliser `voice_sessions`** | ✅ existe | ❌ Impossible sans consommer : `voice_reserve` refuse une session si `allowance_seconds <= 0`, donc un compte Découverte ne pourrait jamais écouter. |
| **Garder le compteur en mémoire** | ✅ déjà en place | ⚠️ Insuffisant seul — mais **utile en premier rideau** (voir §6) |

---

## 4. Proposition — un seul fichier de migration, additif

### `supabase/migrations/20261205120000_preview_usage.sql`

```sql
-- =====================================================================
-- VEYVRO — Limitation globale des aperçus vocaux
-- =====================================================================
-- Un aperçu ouvre une vraie session GPT-Live facturée. Le compteur en
-- mémoire (server/previewLimit.ts) ne protège que l'instance qui l'a vu :
-- ce compteur-ci est partagé par toutes les instances.
--
-- Strictement ADDITIF : une table, une fonction, aucun DROP, aucune
-- modification d'une table existante.
-- =====================================================================

begin;

create table if not exists public.preview_usage (
  user_id     uuid    not null references auth.users (id) on delete cascade,
  usage_day   date    not null,
  used        integer not null default 0,
  updated_at  timestamptz not null default now(),
  constraint preview_usage_pkey primary key (user_id, usage_day)
);

comment on table public.preview_usage is
  'Aperçus vocaux consommés par compte et par jour (UTC). Écrit uniquement par preview_claim (service role).';

alter table public.preview_usage enable row level security;
-- Aucune politique : même un utilisateur authentifié ne lit ni n'écrit cette
-- table directement. Seul le service role y accède, via la fonction ci-dessous.

-- ---------------------------------------------------------------------
-- Réclame un aperçu de façon ATOMIQUE.
--
-- L'incrément et le test sont une seule instruction : deux requêtes
-- concurrentes ne peuvent pas toutes les deux obtenir le dernier crédit.
-- Retourne JSON pour que l'appelant distingue « accordé », « épuisé ».
-- ---------------------------------------------------------------------
create or replace function public.preview_claim(
  p_user_id  uuid,
  p_limit    integer,
  p_now      timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day     date := (p_now at time zone 'utc')::date;
  v_used    integer;
begin
  if p_user_id is null then
    raise exception 'preview_claim: p_user_id is required';
  end if;
  if p_limit is null or p_limit <= 0 then
    raise exception 'preview_claim: p_limit must be positive';
  end if;

  -- Upsert conditionnel : l'UPDATE ne touche la ligne que si la limite
  -- n'est pas atteinte, donc l'incrément et le plafond sont indivisibles.
  insert into public.preview_usage as pu (user_id, usage_day, used, updated_at)
  values (p_user_id, v_day, 1, p_now)
  on conflict (user_id, usage_day) do update
    set used = pu.used + 1,
        updated_at = p_now
    where pu.used < p_limit
  returning pu.used into v_used;

  -- Aucune ligne retournée : la limite était déjà atteinte.
  if v_used is null then
    select used into v_used
    from public.preview_usage
    where user_id = p_user_id and usage_day = v_day;
    return jsonb_build_object(
      'ok', false, 'kind', 'preview_limit',
      'used', coalesce(v_used, p_limit), 'limit', p_limit
    );
  end if;

  return jsonb_build_object(
    'ok', true, 'used', v_used, 'limit', p_limit,
    'remaining', greatest(0, p_limit - v_used)
  );
end;
$$;

comment on function public.preview_claim(uuid, integer, timestamptz) is
  'Réclame un aperçu vocal de façon atomique. Réservé au service role.';

-- Fonctions et tables ne sont PAS accessibles au navigateur.
revoke all on function public.preview_claim(uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.preview_claim(uuid, integer, timestamptz) to service_role;

revoke all on public.preview_usage from public, anon, authenticated;

commit;
```

### Pourquoi cette forme

| Choix | Raison |
|---|---|
| `create table if not exists` | rejouable, non destructif — la leçon de `voice_usage.sql` v3 |
| `insert … on conflict … where pu.used < p_limit` | l'incrément et le test sont **une seule instruction** : pas de course entre deux requêtes |
| `security definer` + `revoke … from anon, authenticated` | même modèle que les 10 fonctions `voice_*` déjà en place |
| `p_now` injectable | testable sans attendre minuit |
| RLS activée **sans politique** | refus par défaut, comme `voice_usage_daily` |
| Aucun `DROP`, aucun `ALTER` d'une table existante | rejouable sans perte |

### Ce que la migration ne fait PAS

- ❌ Ne touche pas `voice_usage_daily`, `voice_sessions`, `subscriptions`
- ❌ Ne crée aucun abonnement, n'accorde aucune minute vocale
- ❌ Ne modifie aucun quota existant

### Le SQL proposé a été exécuté et vérifié (13 contrôles, hors Supabase)

> ⚠️ **Correction (tour 3)** : ces 13 contrôles utilisaient PGlite, qui est
> **mono-connexion** — la « concurrence » y était donc séquentielle. Ils restent
> valables pour le comportement, pas pour l'atomicité. La preuve d'atomicité
> réelle (40-100 connexions TCP sur PostgreSQL 19, avec témoin naïf qui
> sur-attribue de 280 %) est dans `docs/integration-preview-usage.md` §3, sur le
> SQL final de `docs/migration-preview-usage.sql`.

Ce SQL n'est **pas** resté théorique. Il a été exécuté dans un PostgreSQL 17
local (PGlite, en mémoire), **sans aucune connexion à Supabase** — aucune donnée
distante n'a été touchée. Les 13 contrôles passent :

| # | Contrôle | Résultat |
|---|---|---|
| 1 | La migration s'applique | ✅ |
| 2 | Rejouable une 2ᵉ fois sans erreur (idempotence) | ✅ |
| 3 | 3 crédits accordés séquentiellement (`used` = 1, 2, 3) | ✅ |
| 4 | 4ᵉ appel refusé : `{ok:false, kind:"preview_limit", used:3}` | ✅ |
| 5 | Un refus **ne consomme rien** (`used` reste 3) | ✅ |
| 6 | **20 requêtes concurrentes, limite 3 → exactement 3 accordées** | ✅ |
| 7 | Lendemain UTC → compteur neuf | ✅ |
| 8 | Les comptes sont isolés | ✅ |
| 9 | `anon` ne peut pas **lire** la table | ✅ refusé |
| 10 | `anon` ne peut pas **écrire** la table | ✅ refusé |
| 11 | `anon` ne peut pas **appeler** la RPC | ✅ refusé |
| 12 | `service_role` appelle la RPC normalement | ✅ |
| 13 | Suppression du compte → cascade, **aucun orphelin** | ✅ |

Le contrôle 6 est le plus important : c'est celui qui prouve que le plafond
résiste à la concurrence — le défaut même du compteur par instance, où 20
requêtes simultanées sur 20 instances ouvrent 20 crédits au lieu de 3.

Deux comportements révélés par l'exécution, absents de la rédaction initiale :

- La clé étrangère vers `auth.users` **rejette un `user_id` inexistant** — donc
  la RPC échoue bruyamment plutôt que de créer une ligne orpheline. C'est le
  comportement voulu, mais la route doit traduire cette erreur en `500`, pas la
  laisser remonter brute.
- `p_limit <= 0` doit lever une exception, sinon `where pu.used < p_limit`
  refuserait silencieusement en boucle. Garde-fou à conserver dans le SQL final.

---

## 5. Changement de code associé (~40 lignes, après validation)

`server/previewLimit.ts` deviendrait un **premier rideau** (arrête les boucles
dans la même instance, sans aller-retour réseau), et la route appellerait
`preview_claim` pour le compteur **autoritaire** :

```ts
// api/voice-preview.ts, après authorizeRequest
const memoire = consumePreviewCredit(access.userId);   // premier rideau, instantané
if (!memoire.ok) return response.status(429).json(…);

const partage = await claimPreview(storeEnv, access.userId, PREVIEW_LIMIT_DEFAULT);
if (!partage.ok) {
  response.setHeader?.("Retry-After", "3600");
  return response.status(429).json({ code: "preview_rate_limited", … });
}
```

**Si la base est injoignable** : fail-closed (503), jamais un aperçu gratuit
accordé par accident — le même choix que `voice_reserve`.

---

## 6. Risques comparés

| | Mémoire seule (actuel) | + Table partagée (proposé) |
|---|---|---|
| Plafond global | ❌ **non borné** (× instances) | ✅ **40/compte/jour, exact** |
| Résistance au contournement | ❌ instance froide = compteur neuf | ✅ un compte ne peut pas dépasser |
| Latence par aperçu | 0 ms | +1 aller-retour Postgres (~10–30 ms) |
| Nouvelle dépendance | aucune | aucune (Postgres déjà là) |
| Nouveau secret | aucun | aucun (`service_role` déjà utilisé) |
| Migration requise | non | **oui** — 1 table, 1 fonction, additive |
| Point de panne ajouté | aucun | la base — déjà critique pour la voix |
| Coût d'exploitation | 0 | négligeable (1 ligne/compte/jour) |
| Rejouable | — | ✅ `if not exists`, aucun DROP |

### Effet sur le coût réel

| | Aujourd'hui | Avec la table |
|---|---|---|
| 1 000 comptes, 1 h | jusqu'à **4 000 $** | **200 $** max |
| Pire cas non borné | ✅ possible | ❌ impossible |

Le gain n'est pas la limite elle-même, c'est qu'elle **cesse d'être
multiplicative**.

---

## 7. Recommandation

**Appliquer la migration, puis brancher `preview_claim`.**

Raisons :

1. C'est le seul remède qui rend le plafond **réel** — les autres options
   déplacent le problème ou créent une dépendance externe.
2. Le projet a déjà choisi Postgres pour `voice_usage_daily` ; ajouter Redis
   pour un compteur serait incohérent.
3. La migration est **strictement additive** et rejouable.
4. Le compteur mémoire reste utile comme premier rideau : il absorbe les
   rafales sans toucher la base.

**Si tu préfères ne rien appliquer maintenant** : garde le compteur mémoire et
**n'ouvre pas l'inscription publique** avant de l'avoir fait. Avec 3 comptes
fermés, le risque chiffré est nul. C'est l'option honnête, à condition d'être
consciente.

---

## 8. Ce qui reste à décider

| # | Question | Ma position |
|---|---|---|
| 1 | Appliquer la migration ? | **Oui** — dis-moi quand, je prépare le fichier et le code |
| 2 | Fenêtre : 40/**jour** ou 40/**heure** ? | **Jour** : un aperçu n'est pas réutilisable au-delà du cache, et le cache rend les réécoutes gratuites. 40/jour suffit largement. |
| 3 | Ajouter une purge des vieilles lignes ? | Pas nécessaire : 1 ligne/compte/jour, négligeable. Un `delete` périodique serait du travail pour rien. |
