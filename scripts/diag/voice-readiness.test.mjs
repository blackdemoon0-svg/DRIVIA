/** La route ne doit jamais divulguer de secret, et doit dire la vérité. */
const mod = await import("../../api/voice-readiness.ts");
const handler = mod.default;

function call(env) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(VEYVRO|VEYDRIVO|DRIVIA)_/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
  let body = null;
  const res = { code: 200, json: (b) => { body = b; }, setHeader: () => {} };
  res.status = (c) => { res.code = c; return res; };
  handler({ method: "GET" }, res);
  process.env = saved;
  return body;
}

const SECRET = "sk-EXEMPLE-ne-jamais-afficher-0123456789";
let pass = 0, fail = 0;
const check = (label, cond, extra = "") => { cond ? pass++ : fail++; console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${extra ? " — " + extra : ""}`); };

const absent = call({});
check("clé absente → present=false", absent.voice.apiKey.present === false);
check("clé absente → ready=false", absent.voice.ready === false);
check("clé absente → nommée dans missing", absent.voice.missing.includes("VEYVRO_AI_API_KEY"));

const present = call({ VEYVRO_AI_API_KEY: SECRET });
check("clé présente → present=true", present.voice.apiKey.present === true);
check("clé présente → ready=true", present.voice.ready === true);
const dumped = JSON.stringify(present);
check("aucune valeur de clé dans la réponse", !dumped.includes(SECRET) && !dumped.includes(SECRET.slice(0, 10)));
check("longueur seule exposée", present.voice.apiKey.length === SECRET.length);

const empty = call({ VEYVRO_AI_API_KEY: "   " });
check("clé vide comptée absente", empty.voice.apiKey.present === false);

const alias = call({ DRIVIA_AI_API_KEY: SECRET });
check("alias accepté et nommé", alias.voice.apiKey.present === true && alias.voice.apiKey.name === "DRIVIA_AI_API_KEY");

const badUrl = call({ VEYVRO_AI_API_KEY: SECRET, VEYVRO_AI_BASE_URL: "https://api.openai.com" });
check("base URL sans /v1 → ready=false", badUrl.voice.ready === false && badUrl.voice.baseUrl.endsWithV1 === false);
check("base URL fautive nommée", badUrl.voice.missing.some((m) => m.includes("VEYVRO_AI_BASE_URL")));

const defaultUrl = call({ VEYVRO_AI_API_KEY: SECRET });
check("URL par défaut valide", defaultUrl.voice.baseUrl.endsWithV1 === true && defaultUrl.voice.baseUrl.source === "default");

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — route de constat fiable et sans fuite`);
process.exit(fail === 0 ? 0 : 1);
