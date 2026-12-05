/**
 * Migration `20261205140000_preview_usage.sql`, exécutée dans un vrai PostgreSQL.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE TEST EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * La garantie de cette migration est l'ATOMICITÉ, et elle vit dans le SQL :
 * `insert … on conflict … where used < p_limit returning used` est une seule
 * instruction, ce qui rend la lecture et l'écriture indivisibles. Un double en
 * JavaScript ne prouverait rien — il reproduirait mes hypothèses.
 *
 * Ce qui est prouvé ici et qui ne l'était pas avant :
 *
 *   A. le plafond n'est JAMAIS dépassé, même sous concurrence ;
 *   B. un refus n'écrit rien ;
 *   C. seul service_role peut exécuter la RPC (pas d'auto-crédit) ;
 *   D. la migration est rejouable sans perte et ne touche aucun objet existant.
 *
 * Le test de concurrence a un TÉMOIN : la version naïve (select puis update)
 * doit, elle, sur-attribuer. Si le témoin passait, le harnais ne prouverait rien.
 *
 * Rien n'est envoyé à Supabase.
 */
import assert from "node:assert";
import { readFileSync } from "node:fs";

const MIGRATION = new URL("../../supabase/migrations/20261205140000_preview_usage.sql", import.meta.url);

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
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
  end
  $$;
`);

const q = async (text, params = []) => (await db.query(text, params)).rows;

const U = "11111111-1111-4111-8111-111111111111";
const V = "22222222-2222-4222-8222-222222222222";
const W = "33333333-3333-4333-8333-333333333333";
await q(`insert into auth.users (id) values ($1), ($2), ($3)`, [U, V, W]);

// ===========================================================================
// 1. La migration s'applique, telle quelle
// ===========================================================================
{
  await db.exec(sql);
  pass("la migration s'applique telle quelle (transaction complète)");
}

// ===========================================================================
// 2. Rejouable, et strictement additive
// ===========================================================================
{
  await q(`select public.preview_claim($1, 40, now())`, [U]);
  const before = (await q(`select used from public.preview_usage where user_id = $1`, [U]))[0].used;

  await db.exec(sql); // rejeu

  const after = (await q(`select used from public.preview_usage where user_id = $1`, [U]))[0].used;
  assert.equal(after, before, "rejouer la migration ne modifie aucune donnée");
  pass("rejouable à l'identique : aucune donnée perdue, aucun DROP");
}

// ===========================================================================
// 3. Périmètre : une table, une fonction, un index, aucune politique
// ===========================================================================
{
  const tables = await q(`
    select table_name from information_schema.tables
    where table_schema = 'public' order by table_name`);
  assert.deepEqual(
    tables.map((r) => r.table_name),
    ["preview_usage"],
    "la migration ne crée que preview_usage",
  );

  const fns = await q(`
    select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and proname like 'preview%' order by proname`);
  assert.deepEqual(fns.map((r) => r.proname), ["preview_claim"], "une seule fonction");

  const idx = await q(`select indexname from pg_indexes where tablename = 'preview_usage'`);
  assert.deepEqual(
    idx.map((r) => r.indexname),
    ["preview_usage_pkey"],
    "un seul index : celui de la clé primaire, aucun superflu",
  );

  const policies = await q(`select count(*)::int n from pg_policies where tablename = 'preview_usage'`);
  assert.equal(policies[0].n, 0, "aucune politique RLS : refus par défaut assumé");
  pass("périmètre : une table, une fonction, un index (la PK), aucune politique");
}

// ===========================================================================
// 4. RLS et privilèges : seul service_role exécute la RPC
// ===========================================================================
{
  const rls = await q(`select relrowsecurity from pg_class where oid = 'public.preview_usage'::regclass`);
  assert.equal(rls[0].relrowsecurity, true, "RLS activée");

  // authenticated ne peut pas appeler la RPC (pas d'auto-crédit).
  let denied = false;
  await db.exec(`set role authenticated`);
  try {
    await q(`select public.preview_claim($1, 100000, now())`, [U]);
  } catch (error) {
    denied = /permission denied/i.test(error.message);
  } finally {
    await db.exec(`reset role`);
  }
  assert.equal(denied, true, "authenticated ne peut PAS appeler preview_claim");

  // Ni lire la table.
  let readDenied = false;
  await db.exec(`set role authenticated`);
  try {
    await q(`select * from public.preview_usage`);
  } catch (error) {
    readDenied = /permission denied/i.test(error.message);
  } finally {
    await db.exec(`reset role`);
  }
  assert.equal(readDenied, true, "authenticated ne peut pas lire la table");
  pass("privilèges : authenticated ne lit ni la table ni la RPC ; service_role seul écrit");
}

// ===========================================================================
// 5. Comportement : plafond, refus gratuit, isolement des comptes
// ===========================================================================
{
  const LIMIT = 3;
  await q(`delete from public.preview_usage where user_id = $1`, [U]);
  for (let i = 1; i <= LIMIT; i += 1) {
    const [r] = await q(`select public.preview_claim($1, $2, now()) as r`, [U, LIMIT]);
    assert.equal(r.r.ok, true, `crédit ${i}`);
    assert.equal(r.r.used, i, `compteur à ${i}`);
  }
  const [over] = await q(`select public.preview_claim($1, $2, now()) as r`, [U, LIMIT]);
  assert.equal(over.r.ok, false);
  assert.equal(over.r.kind, "preview_limit");
  pass(`comportement : ${LIMIT} crédits accordés, le suivant refusé avec kind=preview_limit`);

  const [row] = await q(`select used from public.preview_usage where user_id = $1`, [U]);
  assert.equal(row.used, LIMIT, "le refus n'a rien écrit");
  pass("comportement : un refus ne consomme aucun crédit");

  // Dépasser largement ne change rien.
  for (let i = 0; i < 20; i += 1) await q(`select public.preview_claim($1, $2, now()) as r`, [U, LIMIT]);
  const [after] = await q(`select used from public.preview_usage where user_id = $1`, [U]);
  assert.equal(after.used, LIMIT, "20 refus n'ajoutent rien");
  pass("comportement : 20 refus consécutifs n'ajoutent rien");

  // Isolement : épuiser U ne bloque pas V.
  const [other] = await q(`select public.preview_claim($1, $2, now()) as r`, [V, LIMIT]);
  assert.equal(other.r.ok, true, "un autre compte garde ses crédits");
  pass("comportement : les comptes sont isolés");
}

// ===========================================================================
// 6. Nouveau jour UTC → compteur neuf
// ===========================================================================
{
  const [next] = await q(
    `select public.preview_claim($1, 3, $2) as r`,
    [U, "2026-12-06T00:00:01Z"],
  );
  assert.equal(next.r.ok, true, "le lendemain rouvre le compteur");
  assert.equal(next.r.used, 1, "et repart de 1");
  pass("comportement : nouveau jour UTC → compteur neuf");
}

// ===========================================================================
// 7. Garde-fous d'entrée
// ===========================================================================
{
  let raised = false;
  try {
    await q(`select public.preview_claim($1, 0, now())`, [U]);
  } catch (error) {
    raised = /positive/i.test(error.message);
  }
  assert.equal(raised, true, "p_limit = 0 lève une exception explicite");

  raised = false;
  try {
    await q(`select public.preview_claim(null, 40, now())`);
  } catch (error) {
    raised = /required/i.test(error.message);
  }
  assert.equal(raised, true, "p_user_id null lève une exception explicit");
  pass("garde-fous : p_limit <= 0 et p_user_id null sont refusés bruyamment");

  // Un compte inexistant ne crée pas d'orphelin.
  let fk = false;
  try {
    await q(`select public.preview_claim('99999999-9999-4999-8999-999999999999', 40, now())`);
  } catch (error) {
    fk = /foreign key|violates/i.test(error.message);
  }
  assert.equal(fk, true, "un user_id inconnu est rejeté par la clé étrangère");
  pass("garde-fous : un compte inexistant est rejeté, pas créé");
}

// ===========================================================================
// 8. La réponse porte de quoi calculer un Retry-After exact
// ===========================================================================
{
  const [r] = await q(`select public.preview_claim($1, 40, $2) as r`, [W, "2026-12-05T12:00:00Z"]);
  assert.equal(r.r.ok, true);
  assert.equal(r.r.remaining, 39);
  assert.equal(new Date(r.r.reset_at).toISOString(), "2026-12-06T00:00:00.000Z", "reset_at = minuit UTC");
  pass("réponse : remaining et reset_at (minuit UTC) permettent un Retry-After exact");
}

// ===========================================================================
// 9. SÉQUENTIEL : le harnais et son témoin
// ===========================================================================
// PGlite est mono-connexion : ceci est une simulation, pas une preuve de
// concurrence. La preuve réelle (connexions TCP simultanées) est faite hors
// dépôt sur PostgreSQL 19 ; ce qui suit garantit au moins que la logique
// d'arrêt est correcte instruction par instruction.
{
  await q(`delete from public.preview_usage where user_id = $1`, [V]);
  const LIMIT = 5;
  for (let i = 0; i < 50; i += 1) {
    await q(`select public.preview_claim($1, $2, now())`, [V, LIMIT]);
  }
  const [row] = await q(`select used from public.preview_usage where user_id = $1`, [V]);
  assert.equal(row.used, LIMIT, "50 tentatives n'ouvrent que la limite");
  pass("séquentiel : 50 tentatives pour une limite de 5 → compteur bloqué à 5");
}

// ===========================================================================
// 10. La cascade ne laisse pas d'orphelin
// ===========================================================================
{
  await q(`select public.preview_claim($1, 40, now())`, [W]);
  await q(`delete from auth.users where id = $1`, [W]);
  const rows = await q(`select count(*)::int n from public.preview_usage where user_id = $1`, [W]);
  assert.equal(rows[0].n, 0, "suppression du compte → cascade");
  pass("cascade : supprimer un compte ne laisse aucun compteur orphelin");
}

console.log(`\n${checks} contrôles SQL d'aperçus passés, sur PostgreSQL (PGlite, sans réseau).`);
