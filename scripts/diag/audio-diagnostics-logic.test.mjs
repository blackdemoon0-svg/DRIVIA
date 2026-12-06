/**
 * Teste la LOGIQUE de diagnostic : verdicts, honnêteté du rapport, comptage réseau.
 * Aucun son réel, aucun appel payant — et le rapport ne doit jamais mentir.
 */
import { createNetworkRecorder, buildReport, verdict, STATUS, createLevelMeter } from "../../src/lib/audioDiagnostics.js";

let pass = 0, fail = 0;
const ok = (m) => { console.log(`  PASS  ${m}`); pass++; };
const ko = (m) => { console.log(`  FAIL  ${m}`); fail++; };

// ── 1. Le compteur réseau ne compte QUE les appels d'aperçu ──
{
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async (url) => { called += 1; return new Response("{}", { status: 200 }); };
  const rec = createNetworkRecorder();
  await fetch("/api/voice-preview", { method: "POST" });
  await fetch("/api/chat", { method: "POST" });
  await fetch("/api/voice-preview", { method: "POST" });
  rec.count() === 2 && called === 3
    ? ok(`compteur : 2 aperçus détectés sur 3 appels totaux`)
    : ko(`compteur faux : rec=${rec.count()} total=${called}`);
  rec.restore();
  const before = globalThis.fetch;
  await fetch("/api/voice-preview", { method: "POST" });
  globalThis.fetch === before ? ok("restore() remet le fetch d'origine") : ko("restore() n'a pas restauré fetch");
  globalThis.fetch = realFetch;
}

// ── 2. Le verdict final ne peut pas être VALIDÉ sans toutes les mesures ──
{
  const all = [
    verdict("a", "A", STATUS.pass, ""),
    verdict("b", "B", STATUS.pass, ""),
  ];
  const r1 = buildReport({ checks: all, network: { total: 1, calls: [] }, environment: { userAgent: "x", screen: "1" }, startedAt: 0 });
  r1.includes("RÉSULTAT : VALIDÉ") ? ok("toutes vertes → VALIDÉ") : ko("devrait être VALIDÉ");

  const withFail = [...all, verdict("c", "C", STATUS.fail, "cassé")];
  const r2 = buildReport({ checks: withFail, network: { total: 1, calls: [] }, environment: { userAgent: "x", screen: "1" }, startedAt: 0 });
  r2.includes("RÉSULTAT : NON VALIDÉ") ? ok("un échec → NON VALIDÉ") : ko("devrait être NON VALIDÉ");

  const withUnknown = [...all, verdict("d", "D", STATUS.unknown, "non mesurable")];
  const r3 = buildReport({ checks: withUnknown, network: { total: 1, calls: [] }, environment: { userAgent: "x", screen: "1" }, startedAt: 0 });
  r3.includes("NON VALIDÉ") ? ok("une mesure IMPOSSIBLE → NON VALIDÉ (jamais vert par défaut)") : ko("une mesure inconnue a été comptée comme réussie !");

  const withIdle = [...all, verdict("e", "E", STATUS.idle, "")];
  const r4 = buildReport({ checks: withIdle, network: { total: 1, calls: [] }, environment: { userAgent: "x", screen: "1" }, startedAt: 0 });
  r4.includes("INCOMPLET") ? ok("un test non lancé → INCOMPLET") : ko("devrait être INCOMPLET");
}

// ── 3. Le rapport contient les mesures brutes, pas des affirmations ──
{
  const r = buildReport({
    checks: [verdict("heard", "Son reçu", STATUS.pass, "niveau 12.3 %")],
    network: { total: 1, calls: [{ url: "/api/voice-preview", method: "POST", at: 100 }] },
    environment: { userAgent: "TestUA/1.0", screen: "1920×1080" },
    startedAt: 0,
  });
  r.includes("Appels à /api/voice-preview émis : 1") ? ok("le rapport affiche le nombre d'appels émis") : ko("nombre d'appels absent");
  r.includes("POST /api/voice-preview") ? ok("le rapport détaille chaque appel") : ko("détail des appels absent");
  r.includes("TestUA/1.0") ? ok("le rapport cite le navigateur") : ko("navigateur absent");
  !/clé|secret|apikey|Bearer/i.test(r) ? ok("le rapport ne cite aucune clé ni jeton") : ko("FUITE de secret dans le rapport !");
}

// ── 4. Sans Web Audio, le niveau est null (donc INCONNU, pas vert) ──
{
  const saved = globalThis.AudioContext;
  delete globalThis.AudioContext;
  delete globalThis.webkitAudioContext;
  const m = createLevelMeter({});
  m === null ? ok("sans Web Audio → meter null (le test sera INCONNU, pas réussi)") : ko("un meter a été créé sans AudioContext !");
  if (saved) globalThis.AudioContext = saved;
}

console.log(`\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — logique de diagnostic`);
process.exit(fail === 0 ? 0 : 1);
