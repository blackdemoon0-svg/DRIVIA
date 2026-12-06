// Faux client Supabase : remplace @supabase/supabase-js pour le test de rendu.
export function createClient() {
  return globalThis.__veyvroClientStub;
}
