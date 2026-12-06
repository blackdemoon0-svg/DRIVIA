-- =====================================================================
-- VEYVRO — 0005 : compteur d'aperçus vocaux PARTAGÉ entre instances
-- =====================================================================
-- Versionnée dans le dépôt, PAS appliquée sur Supabase.
-- Validation propriétaire : limite 40/jour/compte, fail-closed si la base
-- est injoignable, quota Voice Live strictement intouché.
--
-- Application (à faire par le propriétaire, hors de cette PR) :
--   supabase db push --linked        # applique les migrations en attente
--   ou l'éditeur SQL du tableau de bord, en collant ce fichier en entier
--
-- ─────────────────────────────────────────────────────────────────────
--  LE DÉFAUT QUE CETTE MIGRATION FERME
-- ─────────────────────────────────────────────────────────────────────
-- `server/previewLimit.ts` compte les aperçus en MÉMOIRE, par instance.
-- Vercel ne borne pas le nombre d'instances : le plafond réel vaut
-- `limite × nombre d'instances`. Mesuré : 8 processus → 320 crédits
-- pour un plafond de 40, soit 8× la limite annoncée.
--
-- Un aperçu ouvre une vraie session GPT-Live facturée à la seconde.
-- Sans plafond réel, la route est une facture ouverte.
--
-- ─────────────────────────────────────────────────────────────────────
--  CE QUE CETTE MIGRATION EST
-- ─────────────────────────────────────────────────────────────────────
-- 100 % ADDITIVE. Elle crée une table et une fonction, rien d'autre.
--
--   ❌ Ne touche pas voice_usage_daily  → quota Voice Live intact
--   ❌ Ne touche pas voice_sessions     → réservations intactes
--   ❌ Ne touche pas subscriptions      → abonnements intacts
--   ❌ Aucun DROP, aucun ALTER d'une table existante
--   ❌ N'accorde aucune minute vocale, ne facture rien
--
-- Elle compte des APPELS, pas des secondes. Le temps consommé reste
-- mesuré par `voice_settle`, qui n'est pas modifié.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. La table des compteurs
-- ---------------------------------------------------------------------
-- Une ligne par compte et par JOUR UTC.
--
-- Clé primaire composite (user_id, usage_day) : c'est elle qui rend
-- l'incrément atomique. `on conflict (user_id, usage_day)` s'appuie
-- dessus pour transformer « lire puis écrire » en une instruction
-- indivisible. Sans elle, deux requêtes simultanées liraient la même
-- valeur et écriraient la même valeur + 1 → crédits perdus ou doublés.
create table if not exists public.preview_usage (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  -- Jour UTC, jamais le fuseau de l'utilisateur : un seul minuit, partout.
  usage_day  date        not null,
  -- Aperçus consommés ce jour. `check` : un compteur ne recule pas.
  used       integer     not null default 0,
  -- Pour l'audit et le diagnostic uniquement. Ne sert jamais à décider.
  updated_at timestamptz not null default now(),
  constraint preview_usage_pkey primary key (user_id, usage_day),
  constraint preview_usage_used_non_negative check (used >= 0)
);

comment on table public.preview_usage is
  'Compteur d''aperçus vocaux par compte et par jour UTC. Écrit uniquement par public.preview_claim (service role). Aucun rapport avec le quota Voice Live.';

comment on column public.preview_usage.used is
  'Nombre d''aperçus ouverts ce jour-là. Un refus n''incrémente jamais.';

-- ---------------------------------------------------------------------
-- 2. Aucun index supplémentaire : la clé primaire suffit
-- ---------------------------------------------------------------------
-- La PK (user_id, usage_day) est déjà un B-tree. Toutes les lectures et
-- l'upsert passent par ce préfixe exact (user_id, puis usage_day) :
--   • preview_claim       → insert/on conflict sur (user_id, usage_day)
--   • futur « combien reste-t-il » → select where user_id = … and usage_day = …
-- Un index sur user_id seul serait redondant (préfixe de la PK) et
-- coûterait de l'écriture à chaque aperçu. Aucun autre accès n'existe.
--
-- PAS de purge automatique pour l'instant : à 1 ligne par compte actif et
-- par jour, la table reste minuscule. Une purge `delete … where usage_day
-- < current_date - interval '90 days'` pourra être ajoutée plus tard,
-- séparément, quand le volume le justifiera.

-- ---------------------------------------------------------------------
-- 3. RLS : refus par défaut, pour tout le monde sauf le service role
-- ---------------------------------------------------------------------
alter table public.preview_usage enable row level security;

-- AUCUNE politique n'est créée, volontairement.
--
-- Différence assumée avec `voice_usage_daily`, qui a une politique
-- `select` pour `authenticated` parce que l'interface affiche les minutes
-- restantes. Ici, le solde est renvoyé par la route (`previewsLeft`) au
-- moment de l'aperçu ; aucune interface ne lit cette table. Tant que ce
-- n'est pas le cas, ne rien exposer est strictement plus sûr.
--
-- Si un jour un affichage « X aperçus restants » est ajouté, il suffira
-- de deux instructions additives :
--   create policy "preview_usage_own_read" on public.preview_usage
--     for select to authenticated using (user_id = auth.uid());
--   grant select on public.preview_usage to authenticated;
--
-- Le service role contourne la RLS : la fonction ci-dessous fonctionne.

-- Aucun privilège direct : le navigateur ne lit ni n'écrit cette table.
revoke all on public.preview_usage from public, anon, authenticated;
grant all on public.preview_usage to service_role;

-- ---------------------------------------------------------------------
-- 4. La fonction RPC d'atomicité
-- ---------------------------------------------------------------------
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
  -- Garde-fous. Sans eux, p_limit <= 0 ferait refuser en boucle sans
  -- explication, et p_user_id null créerait une ligne inexploitable.
  if p_user_id is null then
    raise exception 'preview_claim: p_user_id is required';
  end if;
  if p_limit is null or p_limit <= 0 then
    raise exception 'preview_claim: p_limit must be positive';
  end if;

  -- ═══ LE CŒUR ═══════════════════════════════════════════════════════
  -- Une SEULE instruction fait trois choses : insérer la ligne du jour
  -- si elle n'existe pas, incrémenter si le plafond n'est pas atteint,
  -- et renvoyer la nouvelle valeur.
  --
  -- `where pu.used < p_limit` est la condition d'arrêt. Quand elle est
  -- fausse, `do update` ne s'applique PAS et `returning` ne renvoie
  -- aucune ligne → `v_used` reste null → refus. Le refus n'écrit donc
  -- rien, et le compteur ne peut pas dépasser p_limit.
  --
  -- Le verrou de ligne pris par `on conflict do update` sérialise les
  -- requêtes concurrentes sur la MÊME ligne : la deuxième attend, puis
  -- voit la valeur incrémentée par la première.
  -- ═══════════════════════════════════════════════════════════════════
  insert into public.preview_usage as pu (user_id, usage_day, used, updated_at)
  values (p_user_id, v_day, 1, p_now)
  on conflict (user_id, usage_day) do update
    set used       = pu.used + 1,
        updated_at = p_now
    where pu.used < p_limit
  returning pu.used into v_used;

  if v_used is null then
    -- Plafond atteint : on relit pour informer l'appelant, sans écrire.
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

-- ---------------------------------------------------------------------
-- 5. Privilèges de la fonction
-- ---------------------------------------------------------------------
-- Même modèle que les dix fonctions voice_* : personne sauf le serveur.
-- Sans ce revoke, un compte authentifié pourrait s'auto-créditer en
-- appelant la RPC avec p_limit = 100000.
revoke all on function public.preview_claim(uuid, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.preview_claim(uuid, integer, timestamptz)
  to service_role;

commit;
