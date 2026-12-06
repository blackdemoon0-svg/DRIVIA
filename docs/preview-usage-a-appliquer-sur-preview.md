# Aperçus vocaux — SQL exact à appliquer sur **Preview** uniquement

> **Rien n'a été appliqué.** Ce document prépare l'opération ; la décision
> d'exécuter vous revient. Aucune écriture n'a été faite sur `veyvro-preview`,
> et rien n'a été touché sur `veyvro-production`.

## 1. Le symptôme, et sa cause vérifiée

Cliquer sur une voix dans le sélecteur ouvrait l'aperçu, puis :

> « Impossible de vérifier votre solde d'aperçus pour le moment. »

Ce message est le code `limiter_unavailable`, renvoyé en **503** par
`api/voice-preview.ts` quand le compteur partagé est illisible. La route est
**FAIL-CLOSED** : elle refuse d'ouvrir une session facturée qu'elle ne pourrait
pas compter. Ce comportement est voulu.

**État constaté en lecture seule sur `veyvro-preview` (`jpxiextqorlsfmilctpc`) :**

| Vérification | Résultat |
|---|---|
| `information_schema.tables` (préfixes `preview`/`voice`) | `voice_sessions`, `voice_usage_daily` |
| `pg_proc` → `preview_claim` | **0 ligne** |
| `list_migrations` | `avatars_storage`, `voice_usage` |
| `auth.users` | 3 comptes |
| rôles `anon` / `authenticated` / `service_role` | présents |

**Conclusion :** la table `public.preview_usage` et la fonction
`public.preview_claim` **n'existent pas** sur le projet Preview. La migration
`supabase/migrations/20261205140000_preview_usage.sql` est versionnée dans le
dépôt mais **n'a jamais été appliquée** — son propre en-tête le dit
(« Versionnée dans le dépôt, PAS appliquée sur Supabase »). Ce n'est pas un bug
de code : c'est un état de base manquant.

Conséquence en chaîne : `claimPreview` appelle `POST /rest/v1/rpc/preview_claim`,
PostgREST répond **404**, la route refuse en 503, et l'utilisateur voit le
message ci-dessus au lieu d'entendre une voix.

## 2. Le SQL exact

C'est le contenu de la migration, sans modification. Elle est **100 % additive** :
aucun `DROP`, aucun `ALTER` sur une table existante.

```sql
begin;

create table if not exists public.preview_usage (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  usage_day  date        not null,
  used       integer     not null default 0,
  updated_at timestamptz not null default now(),
  constraint preview_usage_pkey primary key (user_id, usage_day),
  constraint preview_usage_used_non_negative check (used >= 0)
);

comment on table public.preview_usage is
  'Compteur d''aperçus vocaux par compte et par jour UTC. Écrit uniquement par public.preview_claim (service role). Aucun rapport avec le quota Voice Live.';

comment on column public.preview_usage.used is
  'Nombre d''aperçus ouverts ce jour-là. Un refus n''incrémente jamais.';

alter table public.preview_usage enable row level security;

revoke all on public.preview_usage from public, anon, authenticated;
grant all on public.preview_usage to service_role;

create or replace function public.preview_claim(
  p_user_id uuid,
  p_limit   integer,
  p_now     timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day  date := (p_now at time zone 'utc')::date;
  v_used integer;
begin
  if p_user_id is null then
    raise exception 'preview_claim: p_user_id is required';
  end if;
  if p_limit is null or p_limit <= 0 then
    raise exception 'preview_claim: p_limit must be positive';
  end if;

  insert into public.preview_usage as pu (user_id, usage_day, used, updated_at)
  values (p_user_id, v_day, 1, p_now)
  on conflict (user_id, usage_day) do update
    set used       = pu.used + 1,
        updated_at = p_now
    where pu.used < p_limit
  returning pu.used into v_used;

  if v_used is null then
    select used into v_used
    from public.preview_usage
    where user_id = p_user_id and usage_day = v_day;

    return jsonb_build_object(
      'ok',        false,
      'kind',      'preview_limit',
      'used',      coalesce(v_used, p_limit),
      'limit',     p_limit,
      'reset_at',  ((v_day + 1)::timestamp at time zone 'utc')
    );
  end if;

  return jsonb_build_object(
    'ok',        true,
    'used',      v_used,
    'limit',     p_limit,
    'remaining', greatest(0, p_limit - v_used),
    'reset_at',  ((v_day + 1)::timestamp at time zone 'utc')
  );
end;
$$;

comment on function public.preview_claim(uuid, integer, timestamptz) is
  'Réclame un aperçu vocal de façon atomique. Incrémente et teste dans la même instruction : deux requêtes concurrentes ne peuvent pas obtenir le même dernier crédit. Retourne ok=false avec kind=preview_limit quand le plafond du jour est atteint.';

revoke all on function public.preview_claim(uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.preview_claim(uuid, integer, timestamptz)
  to service_role;

commit;
```

### Ce qu'elle ne touche pas

| Interdit | Vérifié |
|---|---|
| `voice_usage_daily` (quota voix) | jamais citée, hors commentaires |
| `voice_sessions` | jamais citée |
| `subscriptions` (abonnements) | jamais citée |
| Tables existantes | aucun `ALTER`, aucun `DROP` |
| Crédit de minutes vocales | aucun — ne compte que des appels d'aperçu |

### Points de sécurité, explicités

- **RLS activée, aucune politique.** Personne (ni `anon`, ni `authenticated`) ne
  lit cette table. Le service role la contourne, et c'est lui seul qui écrit.
- **`security definer` + `search_path` figé.** Sans cela, `preview_claim`
  s'exécuterait avec les droits de l'appelant et serait détournable.
- **`revoke … from anon, authenticated`.** Sans ce retrait, un compte connecté
  pourrait appeler la RPC avec `p_limit = 100000` et s'auto-créditer. Même
  modèle que les dix fonctions `voice_*`.
- **PK `(user_id, usage_day)`.** C'est elle qui rend l'incrément atomique :
  deux requêtes simultanées ne peuvent pas obtenir le même dernier crédit.

## 3. Comment l'appliquer (Preview seulement)

Trois voies, au choix. **La cible doit être `jpxiextqorlsfmilctpc`
(`veyvro-preview`)** — jamais `lzssvmpvqazhlrrmltct` (`veyvro-production`).

**A. Tableau de bord Supabase (le plus simple, sans CLI)**

1. Ouvrir le projet **veyvro-preview**.
2. *SQL Editor* → *New query*.
3. Coller le bloc SQL ci-dessus **en entier**, y compris `begin;` et `commit;`.
4. *Run*. Le résultat attendu est `Success. No rows returned`.

**B. CLI Supabase, liée au projet Preview**

```bash
supabase link --project-ref jpxiextqorlsfmilctpc   # vérifier la ref affichée
supabase db push                                    # applique la migration en attente
```

**C. Via le connecteur de cette conversation**

Je peux exécuter exactement ce SQL sur `jpxiextqorlsfmilctpc` si vous le
demandez explicitement. Le connecteur n'offre aucune protection contre une
mauvaise cible : **c'est pourquoi je ne l'exécute pas de moi-même.**

## 4. Vérification après application (lecture seule)

```sql
-- 1. La table et la fonction existent
select table_name from information_schema.tables
 where table_schema = 'public' and table_name = 'preview_usage';

select p.proname, p.prosecdef as security_definer
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'preview_claim';

-- 2. Personne hors service_role ne peut l'appeler
select has_function_privilege('authenticated', 'public.preview_claim(uuid,integer,timestamptz)', 'execute') as authenticated_peut_appeler,
       has_function_privilege('anon',          'public.preview_claim(uuid,integer,timestamptz)', 'execute') as anon_peut_appeler;
-- attendu : false, false

-- 3. Le quota vocal est intact
select count(*) from public.voice_usage_daily;
```

Le test de bout en bout de la migration elle-même est déjà versionné et passe
sur un vrai PostgreSQL :

```bash
npm run test:preview-sql    # 14 contrôles (PGlite, sans réseau)
```

## 5. Retour arrière

Additif, donc réversible sans perte de données existantes :

```sql
begin;
revoke all on function public.preview_claim(uuid, integer, timestamptz) from public, anon, authenticated, service_role;
drop function if exists public.preview_claim(uuid, integer, timestamptz);
drop table if exists public.preview_usage;
commit;
```

⚠️ Ce retour arrière **supprime les compteurs du jour** (au plus une ligne par
compte actif). Il ne touche ni au quota vocal, ni aux abonnements, ni aux
sessions.

## 6. Ce qu'il restera à vérifier après application

Le SQL lève le blocage du **budget**. Il ne prouve pas que l'aperçu **sonne** :
l'étape suivante appelle réellement le fournisseur, et je n'ai aucun accès à
`api.openai.com` depuis mon environnement. Le parcours complet — cliquer sur une
voix et l'entendre — doit donc être constaté dans votre navigateur.

Si l'aperçu échoue **après** l'application du SQL, le message aura changé de
nature et désignera l'étape suivante : `provider_rejected`,
`provider_misconfigured`, `missing_api_key`. Ce ne sera plus le budget.
