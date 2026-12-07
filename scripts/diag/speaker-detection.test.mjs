import assert from "node:assert";
import { resolveSpeaker as r } from "../../src/lib/useSpeakerDetection.js";
let n = 0; const pass = (m) => { n++; console.log("PASS  " + m); };
const B = (o) => ({ userLevel: 0, assistantLevel: 0, transcriptRole: null, sinceTranscript: Infinity, active: true, previous: 'idle', sincePrevious: Infinity, ...o });

// 1. Session inactive -> toujours idle
assert.equal(r(B({ active: false, userLevel: 0.9 })), 'idle');
pass("session inactive : jamais de locuteur affiché");

// 2. Silence total -> idle
assert.equal(r(B({})), 'idle');
pass("silence : état « en attente », aucune parole inventée");

// 3. Un seul flux parle
assert.equal(r(B({ userLevel: 0.5 })), 'user');
assert.equal(r(B({ assistantLevel: 0.5 })), 'assistant');
pass("un seul flux actif : son locuteur est identifié");

// 4. Sous le seuil -> silence, pas de parole fantôme
assert.equal(r(B({ userLevel: 0.05, assistantLevel: 0.05 })), 'idle');
pass("sous le seuil : pas de parole fantôme");

// 5. Les deux parlent, l'un domine nettement -> il prend la main
assert.equal(r(B({ userLevel: 0.8, assistantLevel: 0.2, previous: 'assistant' })), 'user');
assert.equal(r(B({ userLevel: 0.2, assistantLevel: 0.8, previous: 'user' })), 'assistant');
pass("chevauchement : le dominant prend la main");

// 6. Hystérésis : écart trop faible -> on ne clignote pas
assert.equal(r(B({ userLevel: 0.55, assistantLevel: 0.50, previous: 'user' })), 'user');
assert.equal(r(B({ userLevel: 0.50, assistantLevel: 0.55, previous: 'assistant' })), 'assistant');
pass("hystérésis : un écart faible ne fait pas clignoter l'état");

// 7. Après la parole, maintien bref puis retour au repos
assert.equal(r(B({ previous: 'user', sincePrevious: 300 })), 'user', "maintien < 900 ms");
assert.equal(r(B({ previous: 'user', sincePrevious: 1200 })), 'idle', "après 900 ms -> repos");
pass("maintien de 900 ms puis retour au repos (pas de blocage)");

// 8. Transcription récente nommant le locuteur
assert.equal(r(B({ transcriptRole: 'assistant', sinceTranscript: 100, assistantLevel: 0.2 })), 'assistant');
assert.equal(r(B({ transcriptRole: 'user', sinceTranscript: 100, userLevel: 0.2 })), 'user');
pass("transcription fraîche : le locuteur nommé est retenu");

// 9. Une transcription ancienne ne force rien
assert.equal(r(B({ transcriptRole: 'assistant', sinceTranscript: 5000 })), 'idle');
pass("transcription périmée : elle n'impose plus d'état");

// 10. Transcription contredite par l'audio -> l'audio gagne
assert.equal(r(B({ transcriptRole: 'assistant', sinceTranscript: 100, userLevel: 0.9, assistantLevel: 0.1 })), 'user');
pass("l'audio réel prime sur une transcription qui le contredit");

// 11. Anti-clignotement sur une séquence réaliste
{
  let prev = 'idle', since = Infinity, states = [];
  const now = Date.now();
  for (let i = 0; i < 60; i++) {
    const u = 0.5 + 0.3 * Math.sin(i / 3);
    const next = r(B({ userLevel: u, previous: prev, sincePrevious: since }));
    if (next !== prev) { states.push(next); prev = next; since = 0; }
  }
  assert.ok(states.length <= 2, `au plus ${states.length} basculements sur 60 mesures`);
  pass(`séquence de parole continue : ${states.length} basculement(s), pas de papillotement`);
}

// 12. Bascule réelle détectée sans délai
{
  let prev = 'user', since = 5000;
  const next = r(B({ assistantLevel: 0.7, userLevel: 0.02, previous: prev, sincePrevious: since }));
  assert.equal(next, 'assistant');
  pass("passage « Vous parlez » -> « VEYVRO parle » détecté immédiatement");
}

// 13. Valeurs aberrantes tolérées
assert.equal(r(B({ userLevel: NaN, assistantLevel: -5 })), 'idle');
assert.equal(r(B({ userLevel: 99 })), 'user');
pass("valeurs aberrantes (NaN, négative, >1) : pas de plantage");

console.log(`\n${n} contrôles de détection de locuteur passés.`);
