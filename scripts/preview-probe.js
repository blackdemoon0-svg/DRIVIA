/**
 * Sonde navigateur — vérifie le routage de la Preview Vercel.
 *
 * À coller dans la console de la Preview, APRÈS s'être connecté normalement.
 * Voir PROCEDURE-PREVIEW.md pour la commande prête à copier.
 *
 * ---------------------------------------------------------------------------
 * CE QUE CETTE SONDE NE FAIT JAMAIS
 * ---------------------------------------------------------------------------
 *   - elle ne lit pas `document.cookie`, ne le copie pas, ne l'exporte pas ;
 *   - elle n'accède à aucun stockage de session Vercel ;
 *   - elle n'envoie aucune requête capable de générer une image, de déclencher
 *     un paiement ou de supprimer quoi que ce soit ;
 *   - elle n'écrit rien, ni dans le stockage, ni sur le réseau en écriture.
 *
 * Les cookies de session Vercel sont transmis par le navigateur lui-même,
 * automatiquement, parce que les requêtes sont same-origin. La sonde n'a donc
 * jamais besoin de les connaître : c'est ce qui la rend plus sûre qu'un script
 * qui les lirait pour les réutiliser.
 *
 * ---------------------------------------------------------------------------
 * LE JETON SUPABASE
 * ---------------------------------------------------------------------------
 * Une seule vérification exige un compte : la conservation de la query string
 * sur `/api/image-status`. La route valide l'autorisation AVANT le paramètre,
 * donc sans jeton les deux réponses sont 401 et rien n'est démontré.
 *
 * Le jeton est donc demandé UNIQUEMENT pour cette sonde, dans une fenêtre à
 * saisie masquée : il n'apparaît ni à l'écran, ni dans la console, ni dans
 * l'historique. Il vit dans une variable locale, n'est jamais réécrit dans le
 * stockage, et est remis à `null` dès la sonde terminée. Si l'application est
 * déjà connectée, il est lu depuis la session existante : aucune saisie.
 *
 * ---------------------------------------------------------------------------
 * REFUS DE LA PRODUCTION
 * ---------------------------------------------------------------------------
 * La sonde s'arrête net si l'origine n'est pas une Preview. Elle refuse
 * `veyvro.dev` et tout sous-domaine, et n'accepte qu'un hôte `*.vercel.app`.
 */

(async function verifierPreview() {
  "use strict";

  // =========================================================================
  // Garde-fou d'origine — AVANT toute requête
  // =========================================================================

  const hote = location.hostname;
  const estProduction = hote === "veyvro.dev" || hote.endsWith(".veyvro.dev");
  const estPreview = hote.endsWith(".vercel.app");

  if (estProduction) {
    console.error(
      "%cARRÊT — origine de PRODUCTION détectée : " + hote,
      "color:#fff;background:#c00;padding:4px;font-weight:bold",
    );
    console.error("Cette sonde ne s'exécute pas sur la Production. Rien n'a été envoyé.");
    window.__probeArret = { arrete: true, raison: "origine_production", hote };
    return window.__probeArret;
  }

  if (!estPreview) {
    console.error(
      "%cARRÊT — origine non reconnue comme Preview : " + hote,
      "color:#fff;background:#c00;padding:4px;font-weight:bold",
    );
    console.error("Attendu : un hôte *.vercel.app. Rien n'a été envoyé.");
    window.__probeArret = { arrete: true, raison: "origine_non_preview", hote };
    return window.__probeArret;
  }

  // =========================================================================
  // Requêtes
  // =========================================================================

  const lignes = [];
  let total = 0;
  let echecs = 0;
  let nonTestees = 0;
  let sectionCourante = "Général";

  function section(titre) {
    sectionCourante = titre;
    console.log("%c" + titre, "font-weight:bold;margin-top:8px");
  }

  function noter(statut, nom, verdict, detail) {
    total += 1;
    if (verdict === "ÉCHEC") echecs += 1;
    if (verdict === "NON TESTÉ") nonTestees += 1;
    lignes.push({ section: sectionCourante, nom, statut, verdict, detail: detail || "" });

    const style =
      verdict === "OK"
        ? "color:#0a0"
        : verdict === "ÉCHEC"
          ? "color:#c00;font-weight:bold"
          : "color:#c80";
    console.log(
      `%c${verdict.padEnd(9)}%c [${String(statut).padEnd(3)}] ${nom}`,
      style,
      "color:inherit",
    );
    if (detail) console.log("            " + detail);
  }

  /**
   * Requête same-origin. `credentials: "same-origin"` laisse le navigateur
   * joindre automatiquement ses cookies : la sonde ne les voit jamais.
   */
  async function appel(chemin, options) {
    const opts = options || {};
    const init = {
      method: opts.method || "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      headers: Object.assign({}, opts.headers || {}),
    };
    if (opts.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }

    let reponse;
    try {
      reponse = await fetch(chemin, init);
    } catch (erreur) {
      return { statut: 0, injoignable: true, erreur: String(erreur && erreur.message) };
    }

    const texte = await reponse.text();
    let json = null;
    try {
      json = JSON.parse(texte);
    } catch (_) {
      /* réponse non JSON */
    }

    // Une redirection vers la page de connexion Vercel signifie que la session
    // a expiré : ce n'est pas un résultat de test.
    const redirigeVersLogin =
      (reponse.type === "opaqueredirect" || (reponse.status >= 300 && reponse.status < 400)) &&
      /vercel/i.test(reponse.headers.get("location") || "");

    return { statut: reponse.status, texte, json, redirigeVersLogin };
  }

  /** Détecte une interception : session absente ou expirée. */
  function intercepte(reponse) {
    if (reponse.injoignable) {
      noter(0, "origine injoignable", "NON TESTÉ", reponse.erreur);
      return true;
    }
    if (reponse.redirigeVersLogin) {
      noter(0, "session Vercel expirée", "NON TESTÉ", "reconnectez-vous puis relancez");
      return true;
    }
    return false;
  }

  // =========================================================================
  // Jeton Supabase — lu depuis la session existante, sinon saisi en masqué
  // =========================================================================

  /**
   * Cherche le jeton d'accès dans le stockage de l'application, sans rien
   * afficher. L'utilisateur étant déjà connecté, aucune saisie n'est requise
   * dans le cas normal : c'est le chemin le moins exposé possible.
   */
  function jetonDepuisSession() {
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const cle = localStorage.key(i);
        if (!cle || cle.indexOf("auth-token") === -1) continue;
        const brut = localStorage.getItem(cle);
        if (!brut) continue;
        let valeur = null;
        try {
          valeur = JSON.parse(brut);
        } catch (_) {
          continue;
        }
        if (valeur && typeof valeur.access_token === "string") return valeur.access_token;
        // Certaines versions stockent le jeton directement.
        if (typeof valeur === "string" && valeur.split(".").length === 3) return valeur;
      }
    } catch (_) {
      /* stockage inaccessible : on demandera une saisie */
    }
    return null;
  }

  /**
   * Saisie masquée, affichée par-dessus la page. Le champ est de type
   * `password` : la valeur n'apparaît jamais. Elle n'est ni journalisée, ni
   * stockée — seulement renvoyée une fois, à l'appelant.
   */
  function saisieMasquee(message) {
    return new Promise(function (resolve) {
      const voile = document.createElement("div");
      voile.style.cssText =
        "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.65);" +
        "display:flex;align-items:center;justify-content:center;font:14px system-ui,sans-serif";

      const boite = document.createElement("div");
      boite.style.cssText =
        "background:#111;color:#eee;padding:18px 20px;border-radius:12px;" +
        "width:min(440px,92vw);display:flex;flex-direction:column;gap:12px";

      const titre = document.createElement("div");
      titre.textContent = message;
      titre.style.cssText = "line-height:1.4";

      const champ = document.createElement("input");
      champ.type = "password"; // masqué : rien ne s'affiche
      champ.autocomplete = "off";
      champ.spellcheck = false;
      champ.placeholder = "Collez ici — la valeur reste masquée";
      champ.style.cssText =
        "padding:9px;border-radius:7px;border:1px solid #444;" +
        "background:#000;color:#eee;font:14px ui-monospace,monospace";

      const rangee = document.createElement("div");
      rangee.style.cssText = "display:flex;gap:8px;justify-content:flex-end";

      const ignorer = document.createElement("button");
      ignorer.textContent = "Ignorer ce test";
      ignorer.style.cssText =
        "padding:8px 12px;border-radius:7px;border:1px solid #444;background:#222;color:#ccc;cursor:pointer";

      const valider = document.createElement("button");
      valider.textContent = "Valider";
      valider.style.cssText =
        "padding:8px 14px;border-radius:7px;border:0;background:#2f7;color:#000;font-weight:600;cursor:pointer";

      let termine = false;
      function fermer(valeur) {
        if (termine) return;
        termine = true;
        champ.value = ""; // effacement immédiat du champ
        voile.remove();
        resolve(valeur);
      }

      ignorer.addEventListener("click", function () {
        fermer(null);
      });
      valider.addEventListener("click", function () {
        fermer(champ.value.trim() || null);
      });
      champ.addEventListener("keydown", function (evenement) {
        if (evenement.key === "Enter") fermer(champ.value.trim() || null);
        if (evenement.key === "Escape") fermer(null);
      });

      rangee.appendChild(ignorer);
      rangee.appendChild(valider);
      boite.appendChild(titre);
      boite.appendChild(champ);
      boite.appendChild(rangee);
      voile.appendChild(boite);
      document.body.appendChild(voile);
      champ.focus();
    });
  }

  // =========================================================================
  // Section 0 — origine et identité du déploiement
  // =========================================================================

  console.log(
    "%cSonde Preview — " + hote,
    "font-weight:bold;font-size:14px;color:#08f",
  );

  section("0. Origine et déploiement");
  noter(location.protocol, "origine", "OK", hote + (estProduction ? " (PRODUCTION)" : " (Preview)"));

  {
    const r = await appel("/api/image-readiness");
    if (!intercepte(r)) {
      if (r.statut === 200 && r.json) {
        noter(200, "GET /api/image-readiness", "OK", "chemin public routé vers la bonne route");

        const env = (r.json.deployment && r.json.deployment.environment) || r.json.environment || null;
        if (env) {
          noter(
            env === "production" ? 0 : 200,
            "environnement",
            env === "production" ? "ÉCHEC" : "OK",
            env === "production" ? "PRODUCTION — arrêt recommandé" : "VERCEL_ENV = " + env,
          );
        }
        if (r.json.deployment && r.json.deployment.commit) {
          noter(200, "commit déployé", "OK", r.json.deployment.commit);
        }
        const fuite = /sk-[A-Za-z0-9_-]{16,}/.test(JSON.stringify(r.json));
        noter(200, "aucun secret dans le diagnostic", fuite ? "ÉCHEC" : "OK",
          fuite ? "une valeur de clé apparaît" : "présence décrite, valeur absente");
      } else if (r.statut === 404 && r.json && r.json.error === "unknown_route") {
        noter(404, "GET /api/image-readiness", "ÉCHEC",
          "request.path NON appliqué : la fonction a reçu « " + (r.json.received || "?") + " »");
      } else {
        noter(r.statut, "GET /api/image-readiness", "ÉCHEC", (r.texte || "").slice(0, 160));
      }
    }
  }

  // =========================================================================
  // Section 1 — les six routes d'image
  // =========================================================================

  section("1. Les six routes d'image");

  // GET /api/image : doit refuser, jamais créer de job.
  {
    const r = await appel("/api/image");
    if (!intercepte(r)) {
      const ok = r.statut === 405;
      noter(r.statut, "GET /api/image", ok ? "OK" : "ÉCHEC",
        ok ? "POST uniquement — aucun job créé" : "attendu 405, reçu " + r.statut);
    }
  }

  // GET /api/image-run : refus, aucune génération.
  {
    const r = await appel("/api/image-run");
    if (!intercepte(r)) {
      const ok = r.statut === 405;
      noter(r.statut, "GET /api/image-run", ok ? "OK" : "ÉCHEC",
        ok ? "POST uniquement — aucune génération" : "attendu 405, reçu " + r.statut);
    }
  }

  // POST /api/image-run SANS jeton : refus avant toute génération.
  {
    const r = await appel("/api/image-run", { method: "POST", body: {} });
    if (!intercepte(r)) {
      const ok = r.statut === 401 || r.statut === 400;
      noter(r.statut, "POST /api/image-run (sans jeton)", ok ? "OK" : "ÉCHEC",
        ok ? "refus avant toute génération — aucun coût" : (r.texte || "").slice(0, 140));
    }
  }

  // GET /api/image-file : route servie.
  {
    const r = await appel("/api/image-file?job=00000000-0000-4000-8000-000000000000");
    if (!intercepte(r)) {
      const routee = !(r.statut === 404 && r.json && r.json.error === "unknown_route");
      noter(r.statut, "GET /api/image-file?job=", routee ? "OK" : "ÉCHEC",
        routee ? "route servie, paramètre accepté" : "request.path non appliqué");
    }
  }

  // GET /api/image-purge : fail-closed.
  {
    const r = await appel("/api/image-purge");
    if (!intercepte(r)) {
      const ok = r.statut === 503;
      noter(r.statut, "GET /api/image-purge", ok ? "OK" : "ÉCHEC",
        ok ? "fail-closed (" + ((r.json && r.json.error) || "") + ") — rien n'est supprimé"
           : "attendu 503, reçu " + r.statut);
    }
    const p = await appel("/api/image-purge", { method: "POST" });
    if (!intercepte(p)) {
      const ok = p.statut === 405;
      noter(p.statut, "POST /api/image-purge", ok ? "OK" : "ÉCHEC", ok ? "GET uniquement" : "méthode acceptée à tort");
    }
  }

  // GET /api/image-status — et la preuve de conservation de la query string.
  {
    let jeton = jetonDepuisSession();
    const saisieAutomatique = jeton !== null;

    if (!jeton) {
      // Demandé UNIQUEMENT ici, uniquement parce que la preuve l'exige.
      const saisi = await saisieMasquee(
        "Jeton Supabase — requis pour une seule vérification : la conservation des paramètres d'URL. " +
          "La saisie est masquée, le jeton n'est ni affiché, ni stocké, ni conservé.",
      );
      jeton = saisi;
    }

    const sansParam = await appel("/api/image-status");
    const avecParam = await appel("/api/image-status?job=00000000-0000-4000-8000-000000000000");
    const avecJeton = await appel("/api/image-status?job=00000000-0000-4000-8000-000000000000", {
      headers: { authorization: "Bearer " + jeton },
    });

    jeton = null; // le jeton n'est plus conservé

    if (!intercepte(sansParam)) {
      const routee = !(sansParam.statut === 404 && sansParam.json && sansParam.json.error === "unknown_route");
      noter(sansParam.statut, "GET /api/image-status", routee ? "OK" : "ÉCHEC",
        routee ? "route servie" : "request.path non appliqué");

      if (!avecJeton || avecJeton.injoignable) {
        noter(0, "conservation de la query string", "NON TESTÉ", "requête avec jeton impossible");
      } else if (avecJeton.statut === 401 || avecJeton.statut === 403) {
        // Jeton absent ou expiré : ce n'est PAS un échec de routage.
        noter(avecJeton.statut, "conservation de la query string", "NON TESTÉ",
          "jeton refusé : la query n'a pas pu être testée. Ce n'est pas un échec de routage.");
      } else {
        const survit = avecJeton.statut === 404 && sansParam.statut === 400;
        noter(avecJeton.statut + "/" + sansParam.statut, "conservation de la query string",
          survit ? "OK" : "ÉCHEC",
          survit
            ? "avec ?job= → 404 job inconnu ; sans → 400 missing_job : la query a survécu"
            : "avec ?job= → " + avecJeton.statut + ", sans → " + sansParam.statut + ". Attendu 404 puis 400.");
      }

      if (saisieAutomatique) {
        noter(0, "jeton Supabase", "OK", "lu depuis la session existante — aucune saisie");
      }
    }
    // Note : `avecParam` sans jeton n'est conservé que pour la trace.
    void avecParam;
  }

  // =========================================================================
  // Section 2 — les deux routes Paddle
  // =========================================================================

  section("2. Les deux routes Paddle");

  {
    // Aucun jeton n'est envoyé ici : ces routes ne peuvent donc que refuser.
    const attribution = await appel("/api/paddle-attribution", { method: "POST", body: {} });
    const planChange = await appel("/api/paddle-plan-change", { method: "POST", body: {} });

    if (!intercepte(attribution) && !intercepte(planChange)) {
      const attrRoutee = !(attribution.statut === 404 && attribution.json && attribution.json.error === "unknown_route");
      const planRoutee = !(planChange.statut === 404 && planChange.json && planChange.json.error === "unknown_route");

      noter(attribution.statut, "POST /api/paddle-attribution",
        attrRoutee && (attribution.statut === 401 || attribution.statut === 400) ? "OK" : "ÉCHEC",
        attrRoutee ? "refus sans jeton" : "request.path non appliqué");

      noter(planChange.statut, "POST /api/paddle-plan-change",
        planRoutee && (planChange.statut === 400 || planChange.statut === 401) ? "OK" : "ÉCHEC",
        planRoutee ? "refus sans jeton" : "request.path non appliqué");

      // `plan-change` porte un champ `code`, `attribution` non. Si les deux
      // répondent la même chose, c'est que la même route a servi les deux.
      const codeAttr = attribution.json && "code" in attribution.json;
      const codePlan = planChange.json && "code" in planChange.json;
      const distinctes = codeAttr !== codePlan;
      noter(attribution.statut + "/" + planChange.statut, "les deux routes sont distinctes",
        distinctes ? "OK" : "NON TESTÉ",
        distinctes
          ? "plan-change porte un champ `code`, attribution non : le routage les a séparées"
          : "réponses trop proches pour conclure");

      const get = await appel("/api/paddle-attribution");
      if (!intercepte(get)) {
        const ok = get.statut === 405;
        noter(get.statut, "GET /api/paddle-attribution", ok ? "OK" : "ÉCHEC",
          ok ? "POST uniquement" : "GET accepté à tort");
      }
    }
  }

  // =========================================================================
  // Section 3 — chat et voix
  // =========================================================================

  section("3. Chat et voix — absence de régression");

  {
    const r = await appel("/api/voice-readiness");
    if (!intercepte(r)) {
      const ok = r.statut === 200 && r.json && r.json.deployment !== undefined;
      noter(r.statut, "GET /api/voice-readiness", ok ? "OK" : "ÉCHEC",
        ok ? "fonction séparée intacte, non captée par un dispatcher" : (r.texte || "").slice(0, 160));
    }
  }

  {
    // Sans en-tête d'autorisation : la route répond 401 avant quota et avant
    // tout appel au fournisseur. Aucun coût.
    const r = await appel("/api/chat", { method: "POST", body: { messages: [] } });
    if (!intercepte(r)) {
      const ok = r.statut === 401 || r.statut === 403;
      noter(r.statut, "POST /api/chat (sans jeton)", ok ? "OK" : "ÉCHEC",
        ok ? "refus avant quota et avant appel au modèle — aucun coût" : (r.texte || "").slice(0, 160));
    }
    const get = await appel("/api/chat");
    if (!intercepte(get)) {
      const ok = get.statut === 405;
      noter(get.statut, "GET /api/chat", ok ? "OK" : "ÉCHEC", ok ? "POST uniquement" : "GET accepté à tort");
    }
  }

  // =========================================================================
  // Bilan
  // =========================================================================

  const reussies = total - echecs - nonTestees;

  console.log("%c" + "─".repeat(58), "color:#888");
  console.log(
    `%c${total} vérifications · ${reussies} réussies · ${echecs} en échec · ${nonTestees} non testées`,
    "font-weight:bold",
  );
  console.log("%c" + "─".repeat(58), "color:#888");

  if (echecs > 0) {
    console.log("%cÉCHECS :", "color:#c00;font-weight:bold");
    lignes
      .filter((l) => l.verdict === "ÉCHEC")
      .forEach((l) => console.log("  · " + l.nom + " — " + l.detail));
    console.log("%cLe routage ne fonctionne pas comme prévu : ne pas fusionner.", "color:#c00;font-weight:bold");
  }

  if (nonTestees > 0) {
    console.log("%cNON TESTÉ :", "color:#c80;font-weight:bold");
    lignes
      .filter((l) => l.verdict === "NON TESTÉ")
      .forEach((l) => console.log("  · " + l.nom + " — " + l.detail));
  }

  const rapport = {
    hote,
    environment: "preview",
    date: new Date().toISOString(),
    resume: { total, reussies, echecs, nonTestees },
    verifications: lignes,
  };

  // Le rapport ne contient aucun secret : ni cookie, ni jeton, ni valeur de clé.
  // Il est copié dans le presse-papiers pour être collé tel quel.
  try {
    const texte = JSON.stringify(rapport, null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(texte);
      console.log("%cRapport copié dans le presse-papiers (sans aucun secret).", "color:#0a0");
    }
  } catch (_) {
    console.log("Copie automatique impossible : lancez copy(JSON.stringify(__probeRapport, null, 2))");
  }

  // Accessible pour un `copy(...)` manuel si la copie automatique échoue.
  window.__probeRapport = rapport;
  console.log("Rapport dans window.__probeRapport — copiez-le avec : copy(JSON.stringify(__probeRapport,null,2))");

  return rapport;
})();
