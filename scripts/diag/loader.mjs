// Résout @supabase/supabase-js vers le faux client, uniquement pour ce test.
export async function resolve(specifier, context, next) {
  if (specifier === "@supabase/supabase-js") {
    return { url: "file://" + new URL(".", import.meta.url).pathname + "supabase-stub.mjs", shortCircuit: true };
  }
  return next(specifier, context);
}
