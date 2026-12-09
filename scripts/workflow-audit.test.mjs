/**
 * Contrôle de l'isolation du workflow de vérification.
 *
 * CE QUE CE FICHIER PROTÈGE
 * -------------------------
 * Le workflow porte un secret capable de traverser la protection Vercel. Si la
 * branche vérifiée pouvait fournir du code au job qui le détient, elle
 * pourrait lire ce secret et l'envoyer ailleurs. Un commentaire de code ne
 * protège de rien : il faut que la propriété soit vérifiée à chaque exécution.
 *
 * Chaque assertion ci-dessous correspond à une phrase de l'audit. Si quelqu'un
 * réintroduit un `actions/checkout`, un `secrets: inherit`, un `${{ }}` dans un
 * `run:`, ou un déclencheur venant d'une pull request, ce fichier échoue.
 *
 * Le fichier est lu tel quel : aucune dépendance, aucune analyse YAML
 * approximative sur la structure, mais des motifs suffisamment précis pour ne
 * pas se laisser tromper par un commentaire.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

const ROOT = new URL("../", import.meta.url);
const CHEMIN = new URL(".github-verifier-preview.yml", ROOT);
const brut = readFileSync(CHEMIN, "utf8");

// Le YAML contient beaucoup de commentaires explicatifs — c'est voulu. Pour
// les assertions qui portent sur le CONTENU ACTIF, on les retire, sinon un
// commentaire qui cite `secrets: inherit` ferait échouer le test à tort.
const actif = brut
  .split("\n")
  .map((ligne) => ligne.replace(/\s+#.*$/, ""))
  .filter((ligne) => !/^\s*#/.test(ligne))
  .join("\n");

// ---------------------------------------------------------------------------
// 1. Aucun déclencheur venant d'une pull request
// ---------------------------------------------------------------------------
{
  const blocDeclencheurs = actif.split(/^jobs:/m)[0];
  const interdits = [
    "pull_request:",
    "pull_request_target:",
    "issue_comment:",
    "issues:",
    "workflow_run:",
    "discussion_comment:",
  ];
  for (const declencheur of interdits) {
    assert.ok(
      !blocDeclencheurs.includes(declencheur),
      `le déclencheur « ${declencheur} » ne doit pas exister : il exécuterait du YAML de PR, ou permettrait à un tiers de lancer le secret`,
    );
  }
  assert.ok(blocDeclencheurs.includes("push:"), "le déclencheur push doit être présent");
  assert.ok(blocDeclencheurs.includes("workflow_dispatch:"), "workflow_dispatch doit rester disponible");
  pass("déclencheurs : push et workflow_dispatch seulement, aucun événement de pull request");
}

// ---------------------------------------------------------------------------
// 2. Aucun checkout : donc aucun code du dépôt dans un job à secret
// ---------------------------------------------------------------------------
{
  const occurrences = (actif.match(/uses:\s*actions\/checkout/g) ?? []).length;
  assert.strictEqual(
    occurrences,
    0,
    "actions/checkout est interdit : il placerait du code de la branche vérifiée dans l'espace de travail du job qui porte le secret",
  );
  pass("aucun actions/checkout : aucun code du dépôt n'entre dans l'espace de travail");
}

// ---------------------------------------------------------------------------
// 3. Aucun héritage implicite de secrets
// ---------------------------------------------------------------------------
{
  assert.ok(
    !actif.includes("secrets: inherit"),
    "secrets: inherit transmettrait TOUS les secrets à un job sans les nommer ; interdit",
  );
  pass("aucun « secrets: inherit »");
}

// ---------------------------------------------------------------------------
// 4. Le secret n'est déclaré que dans le job de tests, une seule fois
// ---------------------------------------------------------------------------
{
  const declarations = actif.match(/VERCEL_AUTOMATION_BYPASS_SECRET/g) ?? [];
  // Une déclaration dans `secrets:` du job, une dans l'`env:` de l'étape.
  assert.strictEqual(
    declarations.length,
    2,
    `le secret doit apparaître exactement deux fois (déclaration du job, env de l'étape), trouvé ${declarations.length}`,
  );

  const jobs = actif.split(/^  [a-z]+:\s*$/m);
  assert.ok(jobs.length >= 3, "trois jobs attendus");

  const blocTests = actif.split("  tests:")[1].split("  publication:")[0];
  const blocCollecte = actif.split("  collecte:")[1].split("  tests:")[0];
  const blocPublication = actif.split("  publication:")[1];

  assert.ok(
    blocTests.includes("VERCEL_AUTOMATION_BYPASS_SECRET"),
    "le job de tests est le seul à devoir porter le secret",
  );
  assert.ok(
    !blocCollecte.includes("secrets.VERCEL_AUTOMATION_BYPASS_SECRET"),
    "le job de collecte ne doit jamais recevoir le secret",
  );
  assert.ok(
    !blocPublication.includes("VERCEL_AUTOMATION_BYPASS_SECRET"),
    "le job de publication ne doit jamais recevoir le secret",
  );

  // Les deux autres jobs déclarent explicitement l'absence.
  assert.ok(blocCollecte.includes("secrets: {}"), "collecte doit déclarer « secrets: {} »");
  assert.ok(blocPublication.includes("secrets: {}"), "publication doit déclarer « secrets: {} »");
  pass("le secret n'est déclaré que dans le job de tests ; collecte et publication déclarent secrets: {}");
}

// ---------------------------------------------------------------------------
// 5. Aucune permission d'écriture sur le code : ni fusion, ni déploiement
// ---------------------------------------------------------------------------
{
  assert.ok(
    !/contents:\s*write/.test(actif),
    "contents: write permettrait de modifier le dépôt ; interdit",
  );
  for (const commande of ["gh pr merge", "vercel deploy", "vercel --prod", "git push", "gh api -X PATCH", "gh api -X PUT"]) {
    assert.ok(!actif.includes(commande), `la commande « ${commande} » ne doit pas figurer dans le workflow`);
  }

  // La seule écriture autorisée est le commentaire de PR, et elle est
  // cantonnée au job de publication.
  const blocPublication = actif.split("  publication:")[1];
  assert.ok(
    blocPublication.includes("pull-requests: write"),
    "seul le job de publication doit pouvoir écrire un commentaire",
  );
  assert.ok(
    !actif.split("  publication:")[0].includes("pull-requests: write") ||
      actif.split("  publication:")[0].includes("pull-requests: read"),
    "les jobs précédents ne doivent avoir que la lecture sur les pull requests",
  );
  pass("aucune permission d'écriture sur le code ; ni fusion ni déploiement possibles");
}

// ---------------------------------------------------------------------------
// 6. Aucune interpolation de contexte dans un bloc run
// ---------------------------------------------------------------------------
{
  const lignes = actif.split("\n");
  const problemes = [];
  let dansRun = false;
  let indentationRun = -1;

  for (const ligne of lignes) {
    const m = /^(\s*)run:\s*\|?\s*$/.exec(ligne);
    if (m) {
      dansRun = true;
      indentationRun = m[1].length;
      continue;
    }
    if (dansRun) {
      const vide = ligne.trim() === "";
      const indentation = ligne.length - ligne.trimStart().length;
      // Le bloc `run:` se termine à la première ligne non vide moins indentée.
      if (!vide && indentation <= indentationRun) {
        dansRun = false;
      } else {
        if (ligne.includes("${{")) {
          problemes.push(ligne.trim().slice(0, 80));
        }
        continue;
      }
    }
  }

  assert.deepStrictEqual(
    problemes,
    [],
    `un « \${{ }} » dans un bloc run est une injection de commande en puissance : ${problemes.join(" | ")}`,
  );
  pass("aucune interpolation « ${{ }} » dans un bloc run : les valeurs passent par env:");
}

// ---------------------------------------------------------------------------
// 7. L'artefact exécuté est épinglé ET vérifié par empreinte
// ---------------------------------------------------------------------------
{
  assert.ok(
    /ARTEFACT_COMMIT:\s*"[0-9a-f]{40}"/.test(actif),
    "l'artefact doit être épinglé sur un SHA de commit complet",
  );
  assert.ok(
    /ARTEFACT_SHA256:\s*"[0-9a-f]{64}"/.test(actif),
    "l'artefact doit être vérifié par une empreinte SHA-256 complète",
  );
  assert.ok(
    actif.includes("sha256sum") && actif.includes("!= \"$ATTENDU\""),
    "l'empreinte doit être comparée avant toute exécution",
  );

  // Le script lancé doit être celui du dossier d'artefact, jamais un script
  // du dépôt.
  assert.ok(
    actif.includes("node artefact/verify-preview.mjs"),
    "seul l'artefact téléchargé doit être exécuté",
  );
  assert.ok(
    !actif.includes("node scripts/"),
    "aucun script du dépôt ne doit être exécuté : il viendrait de la branche vérifiée",
  );
  pass("artefact épinglé par commit ET par empreinte, comparée avant exécution");
}

// ---------------------------------------------------------------------------
// 8. La Production est refusée à deux endroits : collecte ET script épinglé
// ---------------------------------------------------------------------------
{
  const workflow = actif;
  const script = readFileSync(new URL("scripts/verify-preview.mjs", ROOT), "utf8");

  assert.ok(
    /veyvro\\\.dev/.test(workflow),
    "le job de collecte doit refuser explicitement la Production",
  );
  assert.ok(
    /veyvro\\\.dev/i.test(script) || /veyvro\.dev/i.test(script),
    "le script épinglé doit refuser la Production par lui-même, pas seulement compter sur le workflow",
  );
  pass("la Production est refusée deux fois : dans la collecte et dans le script épinglé");
}

// ---------------------------------------------------------------------------
// 9. Les actions tierces sont épinglées par SHA
// ---------------------------------------------------------------------------
{
  const uses = actif.match(/uses:\s*[^\s#]+/g) ?? [];
  const nonEpinglees = uses.filter((u) => !/@[0-9a-f]{40}$/.test(u.trim()));
  assert.deepStrictEqual(
    nonEpinglees,
    [],
    `toute action tierce doit être épinglée par SHA complet : ${nonEpinglees.join(", ")}`,
  );
  pass(`les ${uses.length} actions tierces sont épinglées par SHA complet`);
}

// ---------------------------------------------------------------------------
// 10. L'empreinte épinglée correspond au script réellement versionné
// ---------------------------------------------------------------------------
// Sans cette vérification, on pourrait modifier `scripts/verify-preview.mjs`,
// oublier de réépingler, et le workflow exécuterait silencieusement une
// ancienne version — ou, pire, l'épinglage deviendrait un chiffre décoratif.
{
  const { createHash } = await import("node:crypto");
  const script = readFileSync(new URL("scripts/verify-preview.mjs", ROOT));
  const reel = createHash("sha256").update(script).digest("hex");
  const epinglee = /ARTEFACT_SHA256:\s*"([0-9a-f]{64})"/.exec(actif)?.[1];

  assert.ok(epinglee, "une empreinte épinglée doit être déclarée");
  assert.strictEqual(
    epinglee,
    reel,
    `l'empreinte épinglée (${epinglee}) ne correspond plus à scripts/verify-preview.mjs (${reel}). ` +
      "Réépinglez le commit ET l'empreinte ensemble, après avoir relu le diff.",
  );
  pass("l'empreinte épinglée correspond au script versionné : pas de dérive silencieuse");
}

console.log(`\n${checks} vérifications d'isolation réussies.`);
