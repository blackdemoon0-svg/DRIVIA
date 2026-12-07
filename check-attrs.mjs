import { readFileSync } from 'node:fs'
const src = readFileSync('src/components/VoiceVisualizer.jsx', 'utf8')
const grab = (n) => { const a = src.indexOf(`const ${n} = \``); const s = src.indexOf('`', a) + 1; return src.slice(s, src.indexOf('`\n', s)) }
const vs = grab('VERTEX_SHADER'), fs = grab('FRAGMENT_SHADER')
const decl = [...vs.matchAll(/^attribute\s+(\w+)\s+(\w+)\s*;/gm)]
console.log('── attributs déclarés dans le vertex shader ──')
let bad = 0
for (const [, , nom] of decl) {
  const uses = (vs.match(new RegExp(`\\b${nom}\\b`, 'g')) || []).length - 1
  if (uses === 0) { console.log(`  ✗ ${nom} : DÉCLARÉ, 0 usage → supprimé par le compilateur`); bad++ }
  else console.log(`  ✓ ${nom} : ${uses} usage(s)`)
}
console.log('── varying : chaque varying du vertex est-il lu par le fragment ? ──')
for (const [, nom] of vs.matchAll(/^varying\s+\w+\s+(\w+)\s*;/gm)) {
  const lu = new RegExp(`\\b${nom}\\b`).test(fs)
  if (!lu) { console.log(`  ✗ ${nom} : non lu par le fragment → supprimé`); bad++ }
  else console.log(`  ✓ ${nom} : lu par le fragment`)
}
console.log('── uniformes utilisés mais non déclarés ──')
const declU = new Set([...vs.matchAll(/^uniform\s+\w+\s+(\w+)\s*;/gm)].map((m) => m[1]))
for (const [, nom] of [...vs.matchAll(/\b(u[A-Z]\w*)\b/g)]) if (!declU.has(nom)) { console.log(`  ✗ ${nom} non déclaré`); bad++ }
console.log(bad === 0 ? '\nRÉSULTAT : aucun attribut supprimable — le montage ne peut plus échouer pour cette raison.' : `\nRÉSULTAT : ${bad} problème(s)`)
process.exit(bad === 0 ? 0 : 1)
