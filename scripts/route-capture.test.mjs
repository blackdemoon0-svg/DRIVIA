/**
 * Vérification de non-capture : les transformations `request.path` ne doivent
 * correspondre qu'aux chemins qu'elles nomment, et à rien d'autre.
 *
 * CE QUE CE FICHIER PROTÈGE
 * -------------------------
 * `vercel.json` déclare deux routes avec une expression régulière. Une
 * expression trop permissive ferait arriver sur `api/image-gw.ts` des chemins
 * qui n'ont rien à y faire, et — pire — priverait `api/chat.ts` ou une route
 * vocale de ses requêtes. Une expression trop stricte, à l'inverse, laisserait
 * `/api/image-run` sans fonction.
 *
 * Le test compile donc les deux expressions telles que Vercel les lirait et
 * vérifie, chemin par chemin, qui elles acceptent et qui elles refusent. Il
 * n'y a aucune approximation : la liste des chemins qui DOIVENT correspondre
 * est celle des URL publiques réellement servies, et la liste de ceux qui
 * doivent être refusés comprend toutes les autres fonctions du projet.
 */

import assert from "node:assert";
import { readFileSync, readdirSync } from "node:fs";

let checks = 0;
function pass(label) {
  checks += 1;
  console.log(`PASS  ${label}`);
}

const ROOT = new URL("../", import.meta.url);
const vercel = JSON.parse(readFileSync(new URL("vercel.json", ROOT), "utf8"));

// Vercel utilise la syntaxe path-to-regexp avec groupes nommés. On la traduit
// en RegExp JavaScript en conservant exactement les mêmes alternatives.
function toRegExp(src) {
  const named = src.replace(/\(\?<action>/g, "(");
  return new RegExp(`^${named}$`);
}

const imageRoute = vercel.routes.find((r) => r.dest === "/api/image-gw");
const paddleRoute = vercel.routes.find((r) => r.dest === "/api/paddle");
assert.ok(imageRoute && paddleRoute, "les deux routes de regroupement sont déclarées");

const imageRe = toRegExp(imageRoute.src);
const paddleRe = toRegExp(paddleRoute.src);

// ---------------------------------------------------------------------------
// 1. Toutes les URL publiques regroupées doivent correspondre
// ---------------------------------------------------------------------------
{
  const mustMatchImage = [
    "/api/image",
    "/api/image-run",
    "/api/image-status",
    "/api/image-file",
    "/api/image-purge",
    "/api/image-readiness",
  ];
  for (const path of mustMatchImage) {
    assert.ok(imageRe.test(path), `${path} doit être capté par la passerelle image`);
  }

  const mustMatchPaddle = ["/api/paddle-attribution", "/api/paddle-plan-change"];
  for (const path of mustMatchPaddle) {
    assert.ok(paddleRe.test(path), `${path} doit être capté par la passerelle Paddle`);
  }
  pass("capture : les huit URL publiques regroupées correspondent");
}

// ---------------------------------------------------------------------------
// 2. Le nom capturé est exactement le nom de route attendu
// ---------------------------------------------------------------------------
{
  const cases = {
    "/api/image": "image",
    "/api/image-run": "image-run",
    "/api/image-status": "image-status",
    "/api/image-file": "image-file",
    "/api/image-purge": "image-purge",
    "/api/image-readiness": "image-readiness",
  };
  for (const [path, expected] of Object.entries(cases)) {
    const match = path.match(imageRe);
    assert.ok(match, `${path} correspond`);
    assert.equal(match[1], expected, `${path} capture « ${expected} » et non « ${match[1]} »`);
  }

  for (const expected of ["paddle-attribution", "paddle-plan-change"]) {
    const match = `/api/${expected}`.match(paddleRe);
    assert.equal(match[1], expected, `la capture Paddle est exacte pour ${expected}`);
  }
  pass("capture : le nom extrait est exact, sans préfixe ni suffixe parasite");
}

// ---------------------------------------------------------------------------
// 3. Aucune autre fonction du projet n'est captée
// ---------------------------------------------------------------------------
{
  // Toute fonction restée séparée dans `api/` doit garder ses propres requêtes.
  // Si l'une d'elles était captée par une passerelle, son comportement
  // changerait sans que rien ne le signale.
  const standalone = readdirSync(new URL("api/", ROOT))
    .filter((name) => name.endsWith(".ts") && !name.startsWith("_"))
    .map((name) => name.replace(/\.ts$/, ""))
    .filter((name) => name !== "image-gw" && name !== "paddle");

  for (const name of standalone) {
    const path = `/api/${name}`;
    assert.ok(!imageRe.test(path), `${path} ne doit PAS être capté par la passerelle image`);
    assert.ok(!paddleRe.test(path), `${path} ne doit PAS être capté par la passerelle Paddle`);
  }

  // Les deux passerelles ne se marchent pas dessus.
  assert.ok(!paddleRe.test("/api/image-run"), "paddle ne capte pas les routes image");
  assert.ok(!imageRe.test("/api/paddle-attribution"), "image ne capte pas les routes Paddle");

  console.log(`      ${standalone.length} fonctions séparées vérifiées hors capture`);
  pass(`non-capture : ${standalone.length} fonctions séparées gardent leurs requêtes`);
}

// ---------------------------------------------------------------------------
// 4. Les variantes hostiles ne correspondent pas
// ---------------------------------------------------------------------------
{
  const hostile = [
    "/api/image-runner",
    "/api/image-run/extra",
    "/api/image%2Drun",
    "/images",
    "/api/images",
    "/api/",
    "/api",
    "/",
    "",
    "/api/image-gw",
    "/api/paddle",
    "/api/paddle-attributionX",
    "/api/PADDLE-ATTRIBUTION",
  ];
  for (const path of hostile) {
    assert.ok(!imageRe.test(path), `« ${path} » n'est pas une route image`);
    assert.ok(!paddleRe.test(path), `« ${path} » n'est pas une route Paddle`);
  }
  pass("non-capture : préfixes, suffixes, casse et chemins de fonction sont refusés");
}

// ---------------------------------------------------------------------------
// 5. La transformation réécrit le chemin et n'oublie pas le nom
// ---------------------------------------------------------------------------
{
  for (const [route, family] of [
    [imageRoute, "image"],
    [paddleRoute, "paddle"],
  ]) {
    const transform = route.transforms.find((t) => t.type === "request.path");
    assert.ok(transform, `${family} : une transformation request.path existe`);
    assert.equal(transform.op, "set", `${family} : l'opération est « set »`);
    assert.equal(typeof transform.args, "string", `${family} : args est une chaîne unique`);
    assert.ok(transform.args.startsWith("/"), `${family} : args commence par « / »`);
    assert.ok(!transform.args.includes("?"), `${family} : args ne porte pas de query`);
    assert.ok(!/\s/.test(transform.args), `${family} : args ne contient aucun espace`);
    // Le nom capturé doit être réinjecté : sans `$action`, la fonction
    // recevrait toujours le même chemin et le dispatcher ne pourrait rien
    // distinguer.
    assert.ok(transform.args.includes("$action"), `${family} : le nom capturé est réinjecté`);

    // `dest` désigne la fonction à exécuter, `args` le chemin qu'elle LIT.
    // Les deux diffèrent volontairement : la fonction doit voir le chemin
    // public demandé (`/api/image-status`), pas son propre nom, sans quoi le
    // dispatcher ne pourrait pas distinguer les six routes.
    assert.equal(route.dest, `/api/${family === "image" ? "image-gw" : "paddle"}`);
    assert.equal(transform.args, "/api/$action", "la fonction lit le chemin public demandé");
    assert.notEqual(
      transform.args,
      `${route.dest}/$action`,
      "le chemin réécrit n'est PAS le nom de la fonction : c'est ce qui rend le routage possible",
    );
  }
  pass("transformation : request.path est correctement formée pour les deux familles");
}

console.log(`\n${checks} vérifications de non-capture réussies.`);
