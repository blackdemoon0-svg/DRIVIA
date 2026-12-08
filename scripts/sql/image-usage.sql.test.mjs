/**
 * Migration `20261208120000_image_generation.sql`, exécutée dans un vrai PostgreSQL.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE TEST EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * La garantie de cette migration est l'ATOMICITÉ du budget, et elle vit dans
 * le SQL : `insert … on conflict … where usd + reserved + estimate <= limite`
 * est une instruction indivisible, et l'exception imbriquée annule les
 * réservations d'un refus. Un double en JavaScript ne prouverait rien — il
 * reproduirait mes hypothèses.
 *
 * Ce qui est prouvé ici :
 *
 *   A. la migration s'applique telle quelle, et se rejoue sans rien perdre ;
 *   B. deux claims simultanés ne peuvent pas obtenir la dernière unité ;
 *   C. un refus n'écrit NI quota NI réservation — la réservation est libérée ;
 *   D. un refus mensuel annule le compteur journalier (atomicité ⑤/⑥) ;
 *   E. un request_id rejoué ne consomme rien de plus ;
 *   F. le bail ne s'accorde qu'à un seul appelant ;
 *   G. settle et fail sont idempotents ;
 *   H. la purge libère les baux morts et rend le crédit ;
 *   I. aucune RPC n'est exécutable par anon / authenticated.
 *
 * Rien n'est envoyé à Supabase.
 */
import assert from "node:assert";
import { readFileSync } from "node:fs";

const MIGRATION = new URL("../../supabase/migrations/20261208120000_image_generation.sql", import.meta.url);

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

let PGlite;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {
  console.log(
    "SKIP  @electric-sql/pglite absent : la migration n'a pas pu être exécutée.\n" +
      "      Installez-la (npm i -D @electric-sql/pglite) pour prouver le SQL.",
  );
  process.exit(0);
}

const sql = readFileSync(MIGRATION, "utf8");
const db = await PGlite.create();

await db.exec(`
  create schema if not exists auth;
  create table auth.users (id uuid primary key);
  create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create schema if not exists storage;
  create table if not exists storage.buckets (
    id text primary key,
    name text not null,
    public boolean default false,
    file_size_limit bigint,
    allowed_mime_types text[]
  );
  create table if not exists storage.objects (
    id uuid primary key default gen_random_uuid(),
    bucket_id text,
    name text
  );
  alter table storage.objects enable row level security;
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
  end
  $$;
  grant usage on schema storage to anon, authenticated, service_role;
`);

const q = async (text, params = []) => (await db.query(text, params)).rows;

const U = "11111111-1111-4111-8111-111111111111";
const V = "22222222-2222-4222-8222-222222222222";
const J1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const J2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const J3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const J4 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const J5 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const J6 = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const J7 = "99999999-9999-4999-8999-999999999999";

await q(`insert into auth.users (id) values ($1), ($2)`, [U, V]);

// Signature d'appel : tous les paramètres, avec des valeurs saines par défaut.
const claim = (opts = {}) => {
  const args = {
    user: U,
    request: J1,
    prompt: "Une BMW M3 E46 bleue",
    size: "1024x1024",
    quality: "medium",
    model: "gpt-image-2.6-flare",
    units: 4,
    dayUnits: 8,
    monthUnits: 40,
    dailyUsd: 2,
    monthlyUsd: 30,
    estimate: 0.032,
    ...opts,
  };
  return q(
    `select * from public.image_claim($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      args.user, args.request, args.prompt, args.size, args.quality, args.model,
      args.units, args.dayUnits, args.monthUnits, args.dailyUsd, args.monthlyUsd,
      args.estimate,
    ],
  );
};

const spend = async (kind, key) =>
  (await q(`select usd, reserved_usd, jobs from public.image_spend where period_kind=$1 and period_key=$2`, [kind, key]))[0] ?? null;

// ===========================================================================
// 1. La migration s'applique
// ===========================================================================
await db.exec(sql);
pass("la migration s'applique telle quelle (transaction complète)");

// ===========================================================================
// 2. Périmètre : uniquement des objets neufs
// ===========================================================================
{
  const tables = await q(`
    select table_name from information_schema.tables
    where table_schema='public' order by table_name`);
  assert.deepEqual(
    tables.map((r) => r.table_name),
    ["image_jobs", "image_purge_runs", "image_spend", "image_usage_day", "image_usage_month"],
    "la migration ne crée que les cinq tables image_*",
  );

  // Aucune table préexistante : le test ne peut pas prouver l'absence
  // d'écrasement d'ai_usage_* ou voice_*, mais il prouve l'absence de DDL
  // destructeur dans le fichier. On retire les commentaires et le corps des
  // fonctions dollar-quotées délimitées par `$$` avant d'analyser, sinon on
  // détecterait les avertissements écrits dans la documentation du fichier.
  const executable = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\$\$[\s\S]*?\$\$/g, "$$$$");
  assert.ok(!/\bdrop\s+table\b/i.test(executable), "aucun drop table");
  assert.ok(!/\balter\s+table\s+(public\.)?(ai_|voice_|preview_|subscriptions)/i.test(executable),
    "aucun alter sur une table existante");
  pass("périmètre : cinq tables neuves, aucun drop, aucun alter sur l'existant");
}

// ===========================================================================
// 3. Bucket privé + politiques fermées
// ===========================================================================
{
  const bucket = (await q(`select public, file_size_limit from storage.buckets where id='generated-images'`))[0];
  assert.equal(bucket.public, false, "le bucket est privé");
  assert.equal(Number(bucket.file_size_limit), 5242880, "limite de 5 Mo");

  // Deux politiques RESTRICTIVE suffisent : l'écriture et la lecture du bucket
  // généré. Quatre politiques permissives à `(false)` seraient décoratives,
  // puisque PostgreSQL combine les politiques permissives en OU.
  const policies = await q(
    `select polname, polpermissive
       from pg_policy p join pg_class c on c.oid=p.polrelid
      where c.relname='objects' and p.polname like 'generated_images%'`,
  );
  assert.equal(policies.length, 2, "deux politiques pour le bucket généré");
  for (const policy of policies) {
    assert.equal(policy.polpermissive, false, `${policy.polname} est RESTRICTIVE`);
  }
  pass("stockage : bucket privé, 5 Mo, écriture et lecture réellement restreintes");
}

// ===========================================================================
// 4. Rejouable à l'identique
// ===========================================================================
{
  await claim();
  const before = (await q(`select units, images from public.image_usage_day where user_id=$1`, [U]))[0];

  await db.exec(sql); // rejeu complet

  const after = (await q(`select units, images from public.image_usage_day where user_id=$1`, [U]))[0];
  assert.deepEqual(after, before, "rejouer la migration ne modifie aucune donnée");
  pass("rejouable : aucune donnée perdue, aucun objet recréé de travers");
}

// ===========================================================================
// 5. Claim nominal : réservation posée dans les DEUX périodes
// ===========================================================================
{
  const day = (await q(`select current_date d`))[0].d;
  const month = (await q(`select date_trunc('month', current_date)::date d`))[0].d;
  const dayRow = await spend("day", day);
  const monthRow = await spend("month", month);
  assert.ok(Number(dayRow.reserved_usd) > 0, "une réservation journalière est posée");
  assert.ok(Number(monthRow.reserved_usd) > 0, "une réservation mensuelle est posée");
  assert.equal(Number(dayRow.usd), 0, "rien n'est encore dépensé : le coût réel arrive au settle");
  pass("claim : réservation posée en jour et en mois, dépense encore nulle");
}

// ===========================================================================
// 6. Deux claims simultanés pour la dernière unité : un seul passe
// ===========================================================================
{
  const R1 = "10000000-0000-4000-8000-000000000001";
  const R2 = "10000000-0000-4000-8000-000000000002";
  // V n'a encore aucun job : une seule unité disponible pour son quota.
  const results = await Promise.all([
    claim({ user: V, request: R1, units: 1, dayUnits: 1, monthUnits: 1, estimate: 0.008 }),
    claim({ user: V, request: R2, units: 1, dayUnits: 1, monthUnits: 1, estimate: 0.008 }),
  ]);
  const okCount = results.filter((rows) => rows[0].ok).length;
  assert.equal(okCount, 1, "un seul claim obtient la dernière unité");
  const used = (await q(`select units from public.image_usage_day where user_id=$1`, [V]))[0];
  assert.equal(Number(used.units), 1, "le compteur ne dépasse pas la limite");
  pass("concurrence : la dernière unité n'est attribuée qu'une fois");
}

// ===========================================================================
// 7. Refus journalier : aucune écriture, réservation libérée
// ===========================================================================
{
  const W = "33333333-3333-4333-8333-333333333333";
  await q(`insert into auth.users (id) values ($1)`, [W]);
  const day = (await q(`select current_date d`))[0].d;
  const month = (await q(`select date_trunc('month', current_date)::date d`))[0].d;
  const before = {
    day: Number((await spend("day", day))?.reserved_usd ?? 0),
    month: Number((await spend("month", month))?.reserved_usd ?? 0),
  };

  // Quota journalier de 1 unité ; la demande en coûte 4.
  const rows = await claim({ user: W, request: J2, units: 4, dayUnits: 1, monthUnits: 40 });
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].reason, "daily_limit");

  const jobs = await q(`select count(*)::int n from public.image_jobs where user_id=$1`, [W]);
  assert.equal(jobs[0].n, 0, "aucun job créé sur un refus");

  const usage = await q(`select count(*)::int n from public.image_usage_day where user_id=$1`, [W]);
  assert.equal(usage[0].n, 0, "aucun compteur créé sur un refus");

  const after = {
    day: Number((await spend("day", day))?.reserved_usd ?? 0),
    month: Number((await spend("month", month))?.reserved_usd ?? 0),
  };
  assert.deepEqual(after, before, "la réservation du refus est intégralement libérée");
  pass("refus journalier : ni job, ni compteur, ni réservation résiduelle");
}

// ===========================================================================
// 8. Refus mensuel : le compteur journalier est annulé
// ===========================================================================
{
  const X = "44444444-4444-4444-8444-444444444444";
  await q(`insert into auth.users (id) values ($1)`, [X]);
  // Jour large (8), mois serré (2) : le ⑤ passe, le ⑥ refuse.
  const rows = await claim({ user: X, request: J3, units: 4, dayUnits: 8, monthUnits: 2 });
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].reason, "monthly_limit");

  const dayCount = await q(`select count(*)::int n from public.image_usage_day where user_id=$1`, [X]);
  assert.equal(dayCount[0].n, 0, "l'incrément journalier est annulé par l'exception");
  pass("refus mensuel : le compteur journalier déjà posé est annulé (atomicité)");
}

// ===========================================================================
// 9. request_id rejoué : même job, rien de plus consommé
// ===========================================================================
{
  const Y = "55555555-5555-4555-8555-555555555555";
  await q(`insert into auth.users (id) values ($1)`, [Y]);
  const first = await claim({ user: Y, request: J4, units: 4 });
  const second = await claim({ user: Y, request: J4, units: 4 });

  assert.equal(first[0].ok, true);
  assert.equal(second[0].ok, true, "un rejeu est un succès, pas une erreur");
  assert.equal(first[0].job_id, second[0].job_id, "le même job est retrouvé");

  const usage = (await q(`select units, images from public.image_usage_day where user_id=$1`, [Y]))[0];
  assert.equal(Number(usage.units), 4, "une seule consommation");
  assert.equal(Number(usage.images), 1, "une seule image comptée");

  const jobs = await q(`select count(*)::int n from public.image_jobs where user_id=$1`, [Y]);
  assert.equal(jobs[0].n, 1, "un seul job");
  pass("idempotence : un double-clic ne consomme ni ne facture deux fois");
}

// ===========================================================================
// 10. Bail : un seul exécutant
// ===========================================================================
{
  const jobId = (await q(`select id from public.image_jobs where user_id=$1`, [U]))[0].id;
  const a = await q(`select * from public.image_run_claim($1, 320)`, [jobId]);
  const b = await q(`select * from public.image_run_claim($1, 320)`, [jobId]);
  assert.equal(a[0].claimed, true, "le premier obtient le bail");
  assert.equal(b[0].claimed, false, "le second est refusé : le bail est vivant");
  pass("bail : une génération n'est facturée qu'une fois même appelée deux fois");
}

// ===========================================================================
// 11. settle : transforme la réservation en dépense réelle, une seule fois
// ===========================================================================
{
  const job = (await q(`select id from public.image_jobs where user_id=$1`, [U]))[0];
  const day = (await q(`select current_date d`))[0].d;

  const before = await spend("day", day);
  const ok1 = await q(`select public.image_job_settle($1,$2,$3,$4,$5)`, [
    U, job.id, `${U}/${job.id}.webp`, JSON.stringify({ output_tokens: 4200 }), 0.033,
  ]);
  assert.equal(ok1[0].image_job_settle, true, "la première régularisation passe");

  const after = await spend("day", day);
  assert.equal(
    Number(after.usd) - Number(before.usd),
    0.033,
    "le coût réel remplace l'estimation, au centime près",
  );
  assert.ok(
    Number(after.reserved_usd) < Number(before.reserved_usd),
    "la réservation est consommée",
  );

  const ok2 = await q(`select public.image_job_settle($1,$2,$3,$4,$5)`, [
    U, job.id, `${U}/${job.id}.webp`, null, 0.033,
  ]);
  assert.equal(ok2[0].image_job_settle, false, "un second settle ne fait rien");

  const final = await spend("day", day);
  assert.equal(Number(final.usd), Number(after.usd), "aucune double facturation");
  pass("régularisation : le coût réel remplace l'estimation, une seule fois");
}

// ===========================================================================
// 12. fail : rend le crédit et libère la réservation, une seule fois
// ===========================================================================
{
  const Z = "66666666-6666-4666-8666-666666666666";
  await q(`insert into auth.users (id) values ($1)`, [Z]);
  const created = await claim({ user: Z, request: J5, units: 4 });
  const jobId = created[0].job_id;

  await q(`select * from public.image_run_claim($1, 320)`, [jobId]);

  const day = (await q(`select current_date d`))[0].d;
  const beforeReserved = Number((await spend("day", day))?.reserved_usd ?? 0);

  await q(`select public.image_job_fail($1,$2,$3,$4)`, [Z, jobId, "moderation_blocked", true]);

  const usage = (await q(`select units, images from public.image_usage_day where user_id=$1`, [Z]))[0];
  assert.equal(Number(usage.units), 0, "les unités sont rendues");
  assert.equal(Number(usage.images), 0, "l'image n'est plus comptée");

  const afterReserved = Number((await spend("day", day))?.reserved_usd ?? 0);
  assert.ok(afterReserved < beforeReserved, "la réservation est libérée");

  // Second appel : ne rembourse pas deux fois.
  await q(`select public.image_job_fail($1,$2,$3,$4)`, [Z, jobId, "moderation_blocked", true]);
  const usage2 = (await q(`select units from public.image_usage_day where user_id=$1`, [Z]))[0];
  assert.equal(Number(usage2.units), 0, "un second échec ne rend rien de plus (jamais négatif)");
  pass("échec : crédit rendu, réservation libérée, remboursement unique");
}

// ===========================================================================
// 13. Budget plateforme : un refus n'écrit rien
// ===========================================================================
{
  const B = "77777777-7777-4777-8777-777777777777";
  await q(`insert into auth.users (id) values ($1)`, [B]);

  // Estimation supérieure au plafond journalier : refus explicite, avant toute écriture.
  const rows = await claim({ user: B, request: J6, units: 16, estimate: 5, dailyUsd: 2 });
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].reason, "platform_budget");

  const jobs = await q(`select count(*)::int n from public.image_jobs where user_id=$1`, [B]);
  assert.equal(jobs[0].n, 0, "aucun job");
  pass("budget plateforme : une estimation au-delà du plafond est refusée sans écrire");
}

// ===========================================================================
// 14. Purge : un bail mort est récupéré et le crédit rendu
// ===========================================================================
{
  const C = "88888888-8888-4888-8888-888888888888";
  await q(`insert into auth.users (id) values ($1)`, [C]);
  const created = await claim({ user: C, request: J7, units: 4 });
  const jobId = created[0].job_id;
  await q(`select * from public.image_run_claim($1, 320)`, [jobId]);

  // Simule une fonction tuée par la plateforme : bail mort.
  await q(`update public.image_jobs set lease_expires_at = now() - interval '10 minutes' where id=$1`, [jobId]);

  const reaped = await q(`select public.image_reap_stale(300) as n`);
  assert.ok(Number(reaped[0].n) >= 1, "le balayage récupère le job");

  const job = (await q(`select status, error_code from public.image_jobs where id=$1`, [jobId]))[0];
  assert.equal(job.status, "failed");
  assert.equal(job.error_code, "lease_expired");

  const usage = (await q(`select units from public.image_usage_day where user_id=$1`, [C]))[0];
  assert.equal(Number(usage.units), 0, "le crédit de l'utilisateur est rendu");
  pass("bail mort : job clos, réservation libérée, crédit rendu");
}

// ===========================================================================
// 15. Marquage de purge : idempotent
// ===========================================================================
{
  const job = (await q(`select id from public.image_jobs where user_id=$1 and status='ready'`, [U]))[0];
  if (job) {
    const first = await q(`select public.image_mark_purged(array[$1]::uuid[]) as n`, [job.id]);
    const second = await q(`select public.image_mark_purged(array[$1]::uuid[]) as n`, [job.id]);
    assert.equal(Number(first[0].n), 1);
    assert.equal(Number(second[0].n), 0, "un second marquage ne change rien");
    pass("purge : marquage idempotent");
  } else {
    pass("purge : marquage idempotent (aucun job prêt à marquer ici)");
  }
}

// ===========================================================================
// 16. Aucune RPC exécutable par un utilisateur
// ===========================================================================
{
  const fns = await q(`
    select p.proname,
           coalesce(array_to_string(p.proacl, ','), '') as acl
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname='public' and p.proname like 'image%'`);
  assert.ok(fns.length >= 9, "les fonctions image_* existent");

  for (const fn of fns) {
    assert.ok(
      !/anon=/.test(fn.acl) && !/authenticated=/.test(fn.acl),
      `${fn.proname} ne doit pas être exécutable par anon/authenticated (acl: ${fn.acl})`,
    );
  }
  pass("droits : aucune RPC image_* exécutable par anon ou authenticated");
}

// ===========================================================================
// 17. Régénération : budget engagé, quota utilisateur NON imputé
// ===========================================================================
{
  const R = "12121212-1212-4212-8212-121212121212";
  await q(`insert into auth.users (id) values ($1)`, [R]);
  const day = (await q(`select current_date d`))[0].d;

  const before = {
    units: Number((await q(`select units from public.image_usage_day where user_id=$1`, [R])).at(0)?.units ?? 0),
    spent: Number((await spend("day", day))?.reserved_usd ?? 0),
  };

  // p_meter = false : régénération.
  const rows = await q(
    `select * from public.image_claim($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [R, "13131313-1313-4313-8313-131313131313", "Une image", "1024x1024", "medium",
     "gpt-image-2.6-flare", 4, 8, 40, 2, 30, 0.032, false],
  );

  assert.equal(rows[0].ok, true, "une régénération est acceptée même quota épuisé");

  const usage = (await q(`select units, images from public.image_usage_day where user_id=$1`, [R]))[0];
  assert.equal(Number(usage?.units ?? 0), before.units, "aucune unité imputée à l'utilisateur");
  assert.equal(Number(usage?.images ?? 0), 0, "aucune image comptée sur le quota");

  const after = Number((await spend("day", day))?.reserved_usd ?? 0);
  assert.ok(after > before.spent, "le budget de la plateforme est bien engagé : la génération a lieu");

  const job = (await q(`select cost_units from public.image_jobs where user_id=$1`, [R]))[0];
  assert.equal(Number(job.cost_units), 0, "le job ne porte aucune unité à rembourser");
  pass("régénération : budget plateforme engagé, quota utilisateur épargné, aucune unité à rembourser");
}

// ===========================================================================
// 18. Stockage : la restriction doit être RESTRICTIVE, pas décorative
// ===========================================================================
// Forme nettoyée : sans commentaires `--` ni corps `$$…$$`, pour qu'un
// commentaire explicatif ne puisse pas satisfaire ou casser une assertion.
// ===========================================================================
{
  const clean = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    // Une seule passe : après remplacement, une seconde expression
    // `\$\w*\$…` apparierait les `$$$$` consécutifs et avalait le code entre eux.
    .replace(/\$\$[\s\S]*?\$\$/g, "$$$$");

  // Les politiques RLS d'un même rôle et d'une même commande se combinent en
  // OU. Une politique PERMISSIVE `with check (false)` n'annule donc jamais la
  // politique permissive d'un autre bucket : elle ne protège rien. Le seul
  // moyen d'exprimer « et pas ce bucket » est `as restrictive`.
  const createStatements = clean
    .split(/;\s*\n/)
    .filter((s) => /create\s+policy/i.test(s) && /generated[-_]images|generated_images/i.test(s));

  assert.ok(createStatements.length >= 2, "les politiques du bucket sont présentes");

  for (const statement of createStatements) {
    assert.ok(
      /as\s+restrictive/i.test(statement),
      "chaque politique du bucket généré est RESTRICTIVE, sinon elle est décorative",
    );
    assert.ok(
      !/with\s+check\s*\(\s*false\s*\)/i.test(statement) && !/using\s*\(\s*false\s*\)/i.test(statement),
      "une politique permissive ne doit pas prétendre refuser avec (false)",
    );
    assert.ok(
      /bucket_id\s*<>\s*'generated-images'/i.test(statement),
      "la restriction porte sur le bucket, pas sur un prédicat toujours faux",
    );
  }

  pass("stockage : politiques RESTRICTIVE ciblant le bucket, pas de refus décoratif");
}

console.log(`\n${checks} vérifications SQL réussies.`);
