/** La route ne doit jamais divulguer de secret, et doit dire la vérité. */
const mod = await import("../../api/voice-readiness.ts");
const handler = mod.default;

async function call(env) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(VEYVRO|VEYDRIVO|DRIVIA)_/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
  let body = null;
  // Aucun appel réseau dans ces cas : pas de variables Supabase, donc le
  // constat du limiteur doit répondre « inconnu » sans sortir.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls += 1; return new Response("", { status: 200 }); };
  const res = { code: 200, json: (b) => { body = b; }, setHeader: () => {} };
  res.status = (c) => { res.code = c; return res; };
  await handler({ method: "GET" }, res);
  globalThis.fetch = realFetch;
  process.env = saved;
  return body;
}

const SECRET = "sk-EXEMPLE-ne-jamais-afficher-0123456789";
let pass = 0, fail = 0;
const check = (label, cond, extra = "") => { cond ? pass++ : fail++; console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${extra ? " — " + extra : ""}`); };

const absent = await call({});
check("clé absente → present=false", absent.voice.apiKey.present === false);
check("clé absente → ready=false", absent.voice.ready === false);
check("clé absente → nommée dans missing", absent.voice.missing.includes("VEYVRO_AI_API_KEY"));

const present = await call({ VEYVRO_AI_API_KEY: SECRET });
check("clé présente → present=true", present.voice.apiKey.present === true);
check("clé présente → ready=true", present.voice.ready === true);
const dumped = JSON.stringify(present);
check("aucune valeur de clé dans la réponse", !dumped.includes(SECRET) && !dumped.includes(SECRET.slice(0, 10)));
check("longueur seule exposée", present.voice.apiKey.length === SECRET.length);

const empty = await call({ VEYVRO_AI_API_KEY: "   " });
check("clé vide comptée absente", empty.voice.apiKey.present === false);

const alias = await call({ DRIVIA_AI_API_KEY: SECRET });
check("alias accepté et nommé", alias.voice.apiKey.present === true && alias.voice.apiKey.name === "DRIVIA_AI_API_KEY");

const badUrl = await call({ VEYVRO_AI_API_KEY: SECRET, VEYVRO_AI_BASE_URL: "https://api.openai.com" });
check("base URL sans /v1 → ready=false", badUrl.voice.ready === false && badUrl.voice.baseUrl.endsWithV1 === false);
check("base URL fautive nommée", badUrl.voice.missing.some((m) => m.includes("VEYVRO_AI_BASE_URL")));

const defaultUrl = await call({ VEYVRO_AI_API_KEY: SECRET });
check("URL par défaut valide", defaultUrl.voice.baseUrl.endsWithV1 === true && defaultUrl.voice.baseUrl.source === "default");


// ── Constat du limiteur d'aperçus (lecture de 0 ligne) ─────────────────────
async function probeLimiter(httpStatus, body) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(VEYVRO|VEYDRIVO|DRIVIA|SUPABASE)_/.test(k)) delete process.env[k];
  process.env.VEYVRO_AI_API_KEY = "sk-test-cle-de-remplacement-0000000000";
  process.env.SUPABASE_URL = "https://jpxiextqorlsfmilctpc.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-test-key";
  const realFetch = globalThis.fetch;
  let seenUrl = null;
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return new Response(body ?? "", { status: httpStatus, headers: { "Content-Type": "application/json" } });
  };
  let out = null;
  const res = { json: (b) => { out = b; }, setHeader: () => {} };
  res.status = () => res;
  await handler({ method: "GET" }, res);
  globalThis.fetch = realFetch;
  process.env = saved;
  return { out, seenUrl };
}

const limiterAbsent = await probeLimiter(404, '{"code":"PGRST205"}');
check("limiteur 404 → table absente", limiterAbsent.out.previewLimiter.table === "absent");
check("limiteur absent → migration demandée", /preview_usage absente/.test(limiterAbsent.out.previewLimiter.detail));
check("limiteur → projet identifié par sa réf publique", limiterAbsent.out.previewLimiter.projectRef === "jpxiextqorlsfmilctpc");

const limiterPresent = await probeLimiter(200, "[]");
check("limiteur 200 → table présente", limiterPresent.out.previewLimiter.table === "present");
check("limiteur → lecture limit=0 (aucun crédit consommé)", /limit=0/.test(limiterPresent.seenUrl));
check("limiteur → aucune valeur de clé dans la réponse", !JSON.stringify(limiterPresent.out).includes("anon-test-key"));

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — route de constat fiable, sans fuite, limiteur constaté`);
process.exit(fail === 0 ? 0 : 1);
