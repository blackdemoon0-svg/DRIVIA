-- =====================================================================
-- VEYVRO — 0006 : génération d'images OpenAI
-- =====================================================================
--
-- ADDITIVE UNIQUEMENT. Cette migration crée des objets neufs et ne touche
-- à AUCUNE table existante : ni ai_usage_*, ni voice_*, ni preview_usage,
-- ni subscriptions. Le chat et la voix ne lisent rien de ce qui suit.
--
-- Idempotente : rejouable sans erreur, sans perte. Aucun `drop table`,
-- aucun `alter table` sur un objet préexistant.
--
-- Le budget image est isolé par construction : seules les routes
-- /api/image* appellent les fonctions ci-dessous.
--
-- Application : une seule voie (CLI `supabase db push` ou SQL Editor),
-- un projet à la fois, après vérification de la référence du projet.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------

-- Quota utilisateur par jour UTC. `units` est la monnaie interne :
-- une image `low` coûte 1 unité, `medium` 4, `high` 16. Cela permet de
-- plafonner une dépense, pas un nombre d'images.
create table if not exists public.image_usage_day (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  usage_day  date        not null,
  units      integer     not null default 0,
  images     integer     not null default 0,
  updated_at timestamptz not null default now(),
  constraint image_usage_day_pkey primary key (user_id, usage_day),
  constraint image_usage_day_units_non_negative check (units >= 0 and images >= 0)
);

comment on table public.image_usage_day is
  'Quota de génération d''images par compte et par jour UTC. Écrit uniquement par public.image_claim / image_job_fail (service role). Sans aucun rapport avec ai_usage_daily, voice_usage_daily ou preview_usage.';

create table if not exists public.image_usage_month (
  user_id     uuid        not null references auth.users (id) on delete cascade,
  usage_month date        not null,
  units       integer     not null default 0,
  images      integer     not null default 0,
  updated_at  timestamptz not null default now(),
  constraint image_usage_month_pkey primary key (user_id, usage_month),
  constraint image_usage_month_units_non_negative check (units >= 0 and images >= 0)
);

comment on table public.image_usage_month is
  'Quota mensuel de génération d''images. usage_month vaut toujours le 1er du mois (UTC).';

-- Une génération = un job. Le job porte la réservation (units + USD) et
-- devient la preuve du coût réel après la réponse du fournisseur.
create table if not exists public.image_jobs (
  id               uuid           primary key default gen_random_uuid(),
  user_id          uuid           not null references auth.users (id) on delete cascade,
  request_id       uuid           not null,
  prompt           text           not null,
  size             text           not null,
  quality          text           not null,
  model            text           not null,
  cost_units       integer        not null,
  reserved_usd     numeric(10,6)  not null,
  status           text           not null default 'queued',
  attempts         integer        not null default 0,
  lease_expires_at timestamptz,
  storage_path     text,
  error_code       text,
  usage            jsonb,
  cost_usd         numeric(10,6),
  created_at       timestamptz    not null default now(),
  settled_at       timestamptz,
  purged_at        timestamptz,
  updated_at       timestamptz    not null default now(),
  constraint image_jobs_status_valid
    check (status in ('queued', 'running', 'ready', 'failed')),
  constraint image_jobs_request_unique unique (user_id, request_id)
);

comment on table public.image_jobs is
  'Une génération d''image. La contrainte (user_id, request_id) est ce qui rend un double-clic inoffensif : le second appel retrouve le premier job au lieu d''en créer un autre.';
comment on column public.image_jobs.purged_at is
  'Date de suppression de l''objet dans le stockage, après 90 jours de conservation.';

create index if not exists image_jobs_user_created_idx
  on public.image_jobs (user_id, created_at desc);

create index if not exists image_jobs_stale_idx
  on public.image_jobs (status, lease_expires_at)
  where status = 'running';

-- Sélection de la purge : les plus anciens d'abord.
create index if not exists image_jobs_purge_idx
  on public.image_jobs (settled_at)
  where status = 'ready' and purged_at is null;

-- BUDGET IMAGE PLATEFORME. Deux dimensions : montant consommé et montant
-- réservé (engagé mais pas encore régularisé). La réservation est ce qui
-- empêche deux générations simultanées de franchir ensemble un plafond.
create table if not exists public.image_spend (
  period_kind  text           not null,
  period_key   date           not null,
  usd          numeric(12,6)  not null default 0,
  reserved_usd numeric(12,6)  not null default 0,
  jobs         integer        not null default 0,
  updated_at   timestamptz    not null default now(),
  constraint image_spend_pkey primary key (period_kind, period_key),
  constraint image_spend_kind_valid check (period_kind in ('day', 'month')),
  constraint image_spend_non_negative check (usd >= 0 and reserved_usd >= 0)
);

comment on table public.image_spend is
  'Budget de la PLATEFORME pour les images uniquement. Jamais lu par le chat ni par la voix. Le plafond OpenAI (projet veyvro-images) est le filet externe ; cette table est la première ligne de défense.';

-- Journal des exécutions de purge, pour détecter un cron qui échoue en
-- silence (aucun code ne peut signaler un cron jamais invoqué ; cette
-- table permet au moins de constater la dernière exécution réussie).
create table if not exists public.image_purge_runs (
  id          bigserial   primary key,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  scanned     integer     not null default 0,
  removed     integer     not null default 0,
  failed      integer     not null default 0,
  reaped      integer     not null default 0,
  ok          boolean     not null default false,
  detail      text
);

alter table public.image_usage_day   enable row level security;
alter table public.image_usage_month enable row level security;
alter table public.image_jobs        enable row level security;
alter table public.image_spend       enable row level security;
alter table public.image_purge_runs  enable row level security;

-- Aucune politique : le navigateur n'a aucun accès direct. Tout passe par
-- les fonctions security definer et le service role.
revoke all on public.image_usage_day   from public, anon, authenticated;
revoke all on public.image_usage_month from public, anon, authenticated;
revoke all on public.image_jobs        from public, anon, authenticated;
revoke all on public.image_spend       from public, anon, authenticated;
revoke all on public.image_purge_runs  from public, anon, authenticated;

grant all on public.image_usage_day   to service_role;
grant all on public.image_usage_month to service_role;
grant all on public.image_jobs        to service_role;
grant all on public.image_spend       to service_role;
grant all on public.image_purge_runs  to service_role;
grant usage, select on sequence public.image_purge_runs_id_seq to service_role;

-- ---------------------------------------------------------------------
-- 2. Libération d'une réservation (ne consomme rien)
-- ---------------------------------------------------------------------

create or replace function public.image_spend_release(
  p_day     date,
  p_month   date,
  p_amount  numeric
) returns void
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - coalesce(p_amount, 0)),
         updated_at = now()
   where (period_kind = 'day'   and period_key = p_day)
      or (period_kind = 'month' and period_key = p_month);
$$;

comment on function public.image_spend_release is
  'Annule une réservation qui n''a pas abouti (refus, échec, bail expiré, purge). N''incrémente jamais usd.';

-- ---------------------------------------------------------------------
-- 3. Échec d'un job : libère la réservation et rend le crédit, une fois
-- ---------------------------------------------------------------------

create or replace function public.image_job_fail(
  p_user_id    uuid,
  p_job_id     uuid,
  p_error_code text,
  p_refund     boolean default true
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_job public.image_jobs%rowtype;
begin
  select * into v_job
    from public.image_jobs
   where id = p_job_id and user_id = p_user_id
     for update;

  -- Idempotent : un job déjà tranché n'est ni re-facturé ni re-remboursé.
  if not found or v_job.status in ('ready', 'failed') then
    return;
  end if;

  perform public.image_spend_release(
    (v_job.created_at at time zone 'utc')::date,
    date_trunc('month', v_job.created_at at time zone 'utc')::date,
    v_job.reserved_usd
  );

  if p_refund then
    update public.image_usage_day
       set units  = greatest(0, units  - v_job.cost_units),
           images = greatest(0, images - 1),
           updated_at = now()
     where user_id = p_user_id
       and usage_day = (v_job.created_at at time zone 'utc')::date;

    update public.image_usage_month
       set units  = greatest(0, units  - v_job.cost_units),
           images = greatest(0, images - 1),
           updated_at = now()
     where user_id = p_user_id
       and usage_month = date_trunc('month', v_job.created_at at time zone 'utc')::date;
  end if;

  update public.image_jobs
     set status = 'failed',
         error_code = left(coalesce(p_error_code, 'unknown'), 80),
         lease_expires_at = null,
         updated_at = now()
   where id = p_job_id;
end;
$$;

-- ---------------------------------------------------------------------
-- 4. Récupération ciblée : un job 'running' au bail mort retenait une
--    réservation. Appelée au début d'un claim POUR CET utilisateur, afin
--    que la personne bloquée n'attende pas le passage du cron.
-- ---------------------------------------------------------------------

create or replace function public.image_reap_user(p_user_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_job   public.image_jobs%rowtype;
  v_count integer := 0;
begin
  for v_job in
    select * from public.image_jobs
     where user_id = p_user_id
       and status = 'running'
       and (lease_expires_at is null or lease_expires_at < now() - interval '2 minutes')
       for update skip locked
  loop
    perform public.image_job_fail(v_job.user_id, v_job.id, 'lease_expired', true);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. Récupération globale (cron) : tous les utilisateurs
-- ---------------------------------------------------------------------

create or replace function public.image_reap_stale(p_grace_seconds integer default 300)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_job   public.image_jobs%rowtype;
  v_count integer := 0;
begin
  for v_job in
    select * from public.image_jobs
     where status = 'running'
       and (lease_expires_at is null
            or lease_expires_at < now() - make_interval(secs => greatest(p_grace_seconds, 60)))
       for update skip locked
  loop
    perform public.image_job_fail(v_job.user_id, v_job.id, 'lease_expired', true);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- 6. Claim : idempotence + réservation + quota, en une transaction
-- ---------------------------------------------------------------------

create or replace function public.image_claim(
  p_user_id     uuid,
  p_request_id  uuid,
  p_prompt      text,
  p_size        text,
  p_quality     text,
  p_model       text,
  p_cost_units  integer,
  p_day_units   integer,
  p_month_units integer,
  p_daily_usd   numeric,
  p_monthly_usd numeric,
  p_estimate    numeric,
  p_meter       boolean default true,
  p_now         timestamptz default null
) returns table (
  ok          boolean,
  reason      text,
  job_id      uuid,
  job_status  text,
  used_day    integer,
  limit_day   integer,
  used_month  integer,
  limit_month integer,
  reset_day   timestamptz,
  reset_month timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_now         timestamptz := coalesce(p_now, now());
  v_day         date := (v_now at time zone 'utc')::date;
  v_month       date := date_trunc('month', v_now at time zone 'utc')::date;
  v_reset_day   timestamptz := (v_day + 1)::timestamptz;
  v_reset_month timestamptz :=
    (date_trunc('month', v_now at time zone 'utc') + interval '1 month')::timestamptz;
  v_job   public.image_jobs%rowtype;
  v_ud    integer;
  v_um    integer;
  v_got   numeric;
begin
  -- ⓪ Libérer d'abord les baux morts de cet utilisateur.
  perform public.image_reap_user(p_user_id);

  -- ① Une estimation supérieure au plafond journalier ne peut pas être
  --    réservée : on refuse explicitement. Sans ce test, la branche INSERT
  --    de l'upsert contournerait le WHERE du ON CONFLICT.
  if coalesce(p_daily_usd, 0) > 0 and coalesce(p_estimate, 0) > p_daily_usd then
    return query select false, 'platform_budget'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, v_reset_day, v_reset_month;
    return;
  end if;

  -- ② Idempotence : un request_id rejoué ne consomme rien de plus.
  select * into v_job
    from public.image_jobs
   where user_id = p_user_id and request_id = p_request_id
     for update;

  if found then
    select coalesce(d.units, 0) into v_ud
      from public.image_usage_day d
     where d.user_id = p_user_id and d.usage_day = v_day;
    select coalesce(m.units, 0) into v_um
      from public.image_usage_month m
     where m.user_id = p_user_id and m.usage_month = v_month;

    return query select true, null::text, v_job.id, v_job.status,
      coalesce(v_ud, 0), p_day_units, coalesce(v_um, 0), p_month_units,
      v_reset_day, v_reset_month;
    return;
  end if;

  -- ③ Réservation du budget PLATEFORME, jour.
  if coalesce(p_daily_usd, 0) > 0 then
    v_got := null;
    insert into public.image_spend as s (period_kind, period_key, reserved_usd, updated_at)
    values ('day', v_day, p_estimate, v_now)
    on conflict on constraint image_spend_pkey do update
       set reserved_usd = s.reserved_usd + excluded.reserved_usd,
           updated_at = v_now
     where s.usd + s.reserved_usd + excluded.reserved_usd <= p_daily_usd
    returning s.reserved_usd into v_got;

    if v_got is null then
      return query select false, 'platform_budget'::text, null::uuid, null::text,
        0, p_day_units, 0, p_month_units, v_reset_day, v_reset_month;
      return;
    end if;
  end if;

  -- ④ Réservation du budget PLATEFORME, mois. Un échec annule ③.
  begin
    if coalesce(p_monthly_usd, 0) > 0 then
      v_got := null;
      insert into public.image_spend as s (period_kind, period_key, reserved_usd, updated_at)
      values ('month', v_month, p_estimate, v_now)
      on conflict on constraint image_spend_pkey do update
         set reserved_usd = s.reserved_usd + excluded.reserved_usd,
             updated_at = v_now
       where s.usd + s.reserved_usd + excluded.reserved_usd <= p_monthly_usd
      returning s.reserved_usd into v_got;

      if v_got is null then
        raise exception 'image_platform_budget_month' using errcode = 'P0001';
      end if;
    end if;
  exception when sqlstate 'P0001' then
    return query select false, 'platform_budget'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, null::timestamptz, v_reset_month;
    return;
  end;

  -- ⑤ Quota JOURNALIER.
  --
  --    `p_meter = false` correspond à une RÉGÉNÉRATION de la même demande :
  --    le droit d'afficher une image a été payé au moment du premier envoi,
  --    un modèle qui échoue puis réussit ne doit pas coûter deux crédits.
  --    Le budget plateforme, lui, reste toujours engagé : la génération a
  --    bien lieu et elle est bien facturée par le fournisseur.
  --
  --    Deux garde-fous, et non un seul. Le WHERE du ON CONFLICT protège la
  --    branche UPDATE (deux requêtes simultanées ne peuvent pas obtenir la
  --    même dernière unité), mais il ne s'applique PAS à la branche INSERT :
  --    une première demande plus coûteuse que le plafond entier passerait
  --    sans être vue. D'où le test explicite ci-dessous.
  if p_meter and p_cost_units > p_day_units then
    perform public.image_spend_release(v_day, v_month, p_estimate);
    return query select false, 'daily_limit'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, v_reset_day, null::timestamptz;
    return;
  end if;
  if p_meter and p_cost_units > p_month_units then
    perform public.image_spend_release(v_day, v_month, p_estimate);
    return query select false, 'monthly_limit'::text, null::uuid, null::text,
      0, p_day_units, 0, p_month_units, null::timestamptz, v_reset_month;
    return;
  end if;

  insert into public.image_usage_day as d (user_id, usage_day, units, images)
  values (p_user_id, v_day, case when p_meter then p_cost_units else 0 end,
          case when p_meter then 1 else 0 end)
  on conflict on constraint image_usage_day_pkey do update
     set units = d.units + excluded.units,
         images = d.images + 1,
         updated_at = v_now
   where not p_meter or d.units + excluded.units <= p_day_units
  returning d.units into v_ud;

  if v_ud is null then
    perform public.image_spend_release(v_day, v_month, p_estimate);
    select coalesce(d.units, 0) into v_ud
      from public.image_usage_day d
     where d.user_id = p_user_id and d.usage_day = v_day;
    return query select false, 'daily_limit'::text, null::uuid, null::text,
      coalesce(v_ud, 0), p_day_units, 0, p_month_units, v_reset_day, null::timestamptz;
    return;
  end if;

  -- ⑥ Quota MENSUEL. Un refus annule ⑤ par l'exception.
  begin
    insert into public.image_usage_month as m (user_id, usage_month, units, images)
    values (p_user_id, v_month, case when p_meter then p_cost_units else 0 end,
            case when p_meter then 1 else 0 end)
    on conflict on constraint image_usage_month_pkey do update
       set units = m.units + excluded.units,
           images = m.images + 1,
           updated_at = v_now
     where not p_meter or m.units + excluded.units <= p_month_units
    returning m.units into v_um;

    if v_um is null then
      raise exception 'image_monthly_limit' using errcode = 'P0001';
    end if;
  exception when sqlstate 'P0001' then
    perform public.image_spend_release(v_day, v_month, p_estimate);
    select coalesce(m.units, 0) into v_um
      from public.image_usage_month m
     where m.user_id = p_user_id and m.usage_month = v_month;
    return query select false, 'monthly_limit'::text, null::uuid, null::text,
      0, p_day_units, coalesce(v_um, 0), p_month_units, null::timestamptz, v_reset_month;
    return;
  end;

  -- ⑦ Le job. Quotas et budget sont réservés, tout est traçable.
  insert into public.image_jobs
    (user_id, request_id, prompt, size, quality, model, cost_units, reserved_usd)
  values
    (p_user_id, p_request_id, left(p_prompt, 1000), p_size, p_quality, p_model,
     case when p_meter then p_cost_units else 0 end, p_estimate)
  returning * into v_job;

  return query select true, null::text, v_job.id, v_job.status,
    v_ud, p_day_units, v_um, p_month_units, v_reset_day, v_reset_month;
end;
$$;

-- ---------------------------------------------------------------------
-- 7. Bail d'exécution : un seul appelant facture une génération donnée
-- ---------------------------------------------------------------------

create or replace function public.image_run_claim(
  p_job_id       uuid,
  p_lease_seconds integer default 320
) returns table (
  claimed      boolean,
  job_id       uuid,
  user_id      uuid,
  prompt       text,
  size         text,
  quality      text,
  model        text,
  attempts     integer
)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_job public.image_jobs%rowtype;
begin
  -- Les noms de sortie de la fonction (attempts, status…) masquent les
  -- colonnes de la table dans cette portée : on qualifie tout par l'alias.
  update public.image_jobs as j
     set status = 'running',
         attempts = j.attempts + 1,
         lease_expires_at = now() + make_interval(secs => greatest(p_lease_seconds, 60)),
         updated_at = now()
   where j.id = p_job_id
     and j.status in ('queued', 'running')
     and j.attempts < 2
     and (j.status = 'queued' or j.lease_expires_at is null or j.lease_expires_at < now())
  returning * into v_job;

  if not found then
    return query select false, p_job_id, null::uuid, null::text, null::text,
      null::text, null::text, 0;
    return;
  end if;

  return query select true, v_job.id, v_job.user_id, v_job.prompt, v_job.size,
    v_job.quality, v_job.model, v_job.attempts;
end;
$$;

-- ---------------------------------------------------------------------
-- 8. Régularisation : la réservation devient la dépense RÉELLE
-- ---------------------------------------------------------------------

create or replace function public.image_job_settle(
  p_user_id     uuid,
  p_job_id      uuid,
  p_storage_path text,
  p_usage       jsonb,
  p_cost_usd    numeric
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_job   public.image_jobs%rowtype;
  v_day   date;
  v_month date;
  v_cost  numeric;
begin
  update public.image_jobs
     set status = 'ready',
         storage_path = p_storage_path,
         usage = p_usage,
         cost_usd = p_cost_usd,
         lease_expires_at = null,
         settled_at = now(),
         updated_at = now()
   where id = p_job_id
     and user_id = p_user_id
     and status = 'running'
  returning * into v_job;

  -- Idempotent : un second settle ne régularise pas deux fois.
  if not found then
    return false;
  end if;

  v_day   := (v_job.created_at at time zone 'utc')::date;
  v_month := date_trunc('month', v_job.created_at at time zone 'utc')::date;
  v_cost  := coalesce(p_cost_usd, v_job.reserved_usd);

  -- On retire l'estimation, on ajoute le coût mesuré. Si le réel dépasse
  -- l'estimation le plafond peut être franchi : c'est normal, la dépense
  -- est déjà engagée chez le fournisseur. Le dépassement est borné à une
  -- génération et bloque les suivantes.
  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - v_job.reserved_usd),
         usd = usd + v_cost,
         jobs = jobs + 1,
         updated_at = now()
   where period_kind = 'day' and period_key = v_day;

  update public.image_spend
     set reserved_usd = greatest(0, reserved_usd - v_job.reserved_usd),
         usd = usd + v_cost,
         jobs = jobs + 1,
         updated_at = now()
   where period_kind = 'month' and period_key = v_month;

  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- 9. Lecture d'un job (propriétaire uniquement)
-- ---------------------------------------------------------------------

create or replace function public.image_job_read(
  p_user_id uuid,
  p_job_id  uuid
) returns table (
  id           uuid,
  status       text,
  storage_path text,
  error_code   text,
  quality      text,
  model        text,
  size         text,
  prompt       text,
  cost_usd     numeric,
  created_at   timestamptz,
  settled_at   timestamptz,
  purged_at    timestamptz
)
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select j.id, j.status, j.storage_path, j.error_code, j.quality, j.model,
         j.size, j.prompt, j.cost_usd, j.created_at, j.settled_at, j.purged_at
    from public.image_jobs j
   where j.id = p_job_id and j.user_id = p_user_id;
$$;

-- ---------------------------------------------------------------------
-- 10. Purge : marquage après suppression effective dans le stockage
-- ---------------------------------------------------------------------

create or replace function public.image_mark_purged(p_job_ids uuid[])
returns integer
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  with updated as (
    update public.image_jobs
       set purged_at = now(), updated_at = now()
     where id = any(p_job_ids) and purged_at is null
     returning 1
  )
  select count(*)::integer from updated;
$$;

comment on function public.image_mark_purged is
  'Appelée APRÈS la suppression effective de l''objet via l''API Storage. Un DELETE SQL sur storage.objects est désormais rejeté par Supabase et laisserait des fichiers orphelins.';

-- ---------------------------------------------------------------------
-- 11. Stockage privé
-- ---------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'generated-images',
  'generated-images',
  false,
  5242880,
  array['image/webp', 'image/png']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Aucune écriture directe par le navigateur : l'upload passe par le serveur,
-- qui utilise la clé de service (elle ignore les politiques RLS).
--
-- ATTENTION À LA SÉMANTIQUE RLS. Les politiques d'un même rôle et d'une même
-- commande se combinent en OU, et `PERMISSIVE` est la valeur par défaut :
-- une politique permissive portant `with check (false)` n'ANNULE jamais la
-- politique permissive d'un autre bucket. Écrire
--   create policy "…" on storage.objects for insert to anon with check (false);
-- ne protège donc rien, sinon contre un futur GRANT malheureux. La seule
-- forme qui produise une vraie restriction est `as restrictive` : toutes les
-- politiques restrictives applicables doivent alors être satisfaites.
--
-- La protection réelle du bucket est structurelle : les politiques existantes
-- de `storage.objects` sont délimitées à `bucket_id = 'avatars'`. Les deux
-- lignes restrictives ci-dessous rendent l'intention explicite et survivent à
-- l'ajout ultérieur d'une politique avatars permissive élargie.
drop policy if exists "generated_images_no_client_write" on storage.objects;
create policy "generated_images_no_client_write"
  on storage.objects
  as restrictive
  for insert
  to anon, authenticated
  with check (bucket_id <> 'generated-images');

drop policy if exists "generated_images_no_client_read" on storage.objects;
create policy "generated_images_no_client_read"
  on storage.objects
  as restrictive
  for select
  to anon, authenticated
  using (bucket_id <> 'generated-images');

-- Cette politique n'a pas d'effet sur le service role, qui outrepasse RLS :
-- la purge du cron et la signature d'URL continuent de fonctionner.

-- ---------------------------------------------------------------------
-- 12. Droits : service role uniquement
-- ---------------------------------------------------------------------

do $$
declare
  fn text;
  sig text;
begin
  foreach fn in array array[
    'image_spend_release(date, date, numeric)',
    'image_job_fail(uuid, uuid, text, boolean)',
    'image_reap_user(uuid)',
    'image_reap_stale(integer)',
    'image_claim(uuid, uuid, text, text, text, text, integer, integer, integer, numeric, numeric, numeric, boolean, timestamptz)',
    'image_run_claim(uuid, integer)',
    'image_job_settle(uuid, uuid, text, jsonb, numeric)',
    'image_job_read(uuid, uuid)',
    'image_mark_purged(uuid[])'
  ]
  loop
    sig := 'public.' || fn;
    execute format('revoke all on function %s from public, anon, authenticated', sig);
    execute format('grant execute on function %s to service_role', sig);
  end loop;
end;
$$;

-- Pas de `begin;`/`commit;` explicite : le CLI Supabase et l'éditeur SQL
-- enveloppent déjà le script dans une transaction. Un `commit;` interne
-- ferait échouer cet enveloppement (« no transaction in progress »).
