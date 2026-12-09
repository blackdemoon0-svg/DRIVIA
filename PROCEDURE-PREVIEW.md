# Procédure — vérifier la Preview Vercel, sans contourner la protection

Objectif : obtenir une **vraie** validation du routage sur ta Preview, sans exposer de jeton dans le chat, sans contourner Vercel Authentication, et sans rien générer ni payer.

Durée : 3 minutes. Tout se passe sur **ta machine**.

---

## Ce qui se passe, en une phrase

Tu te connectes normalement à la Preview dans ton navigateur (c'est l'authentification Vercel, pas un contournement). Tu copies ta session dans le presse-papiers. Le script la lit sans jamais l'afficher, exécute 20 sondes en lecture seule, et te rend un rapport.

---

## Étape 1 — Ouvrir la Preview avec ton compte

Ouvre cette URL dans ton navigateur et connecte-toi avec ton compte Vercel :

```
https://drivia-git-arena-6a5a0c22-drivia-blackdemoon0-2303s-projects.vercel.app
```

Tu dois voir l'application. Si tu vois encore « Log in to Vercel », la connexion n'a pas abouti.

> C'est bien une **Preview** : le script vérifie lui-même que `VERCEL_ENV` n'est pas `production` et refuse de conclure si c'est le cas.

---

## Étape 2 — Récupérer ta session dans le presse-papiers

### Le plus simple : la console du navigateur

Sur la page de la Preview, ouvre la console développeur :

- **macOS** : `⌘ + ⌥ + J` (Chrome/Edge) ou `⌘ + ⌥ + K` (Firefox)
- **Windows/Linux** : `F12` puis onglet « Console »

Colle cette ligne et presse Entrée :

```js
copy(document.cookie)
```

`copy()` est une fonction fournie par les outils de développement : elle place la valeur dans ton presse-papiers **sans jamais l'afficher**. Rien n'apparaît dans la console, rien n'est dans l'historique.

> ⚠️ Si `document.cookie` te renvoie une chaîne vide, c'est que le cookie de protection est `HttpOnly`. Dans ce cas, utilise la méthode alternative en fin de document (§7).

---

## Étape 3 — Lancer la vérification

Dans un terminal, à la racine du dépôt, sur la branche `arena/6a5a0c22-drivia` :

```bash
git checkout arena/6a5a0c22-drivia
npm run verify:preview -- https://drivia-git-arena-6a5a0c22-drivia-blackdemoon0-2303s-projects.vercel.app --cookies-from-clipboard
```

Le script annonce `Session Vercel lue depuis le presse-papiers (non affichée)` puis déroule les sondes.

### Ce que tu dois voir à la fin

```
────────────────────────────────────────────────────────────────
  20 vérifications · 20 réussies · 0 en échec · 0 non testées
────────────────────────────────────────────────────────────────

Tout est vérifié, aucune régression. La Preview confirme le routage.
```

### Si une sonde reste « non testée »

Une seule sonde exige un compte : la **conservation de la query string**. Pour elle, ajoute `--token-prompt` :

```bash
npm run verify:preview -- https://drivia-git-arena-6a5a0c22-drivia-blackdemoon0-2303s-projects.vercel.app --cookies-from-clipboard --token-prompt
```

Le jeton Supabase se récupère lui aussi dans la console, connecté à l'application :

```js
JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.includes('auth-token')))).access_token
```

Le script le demande ensuite en **saisie masquée** : il ne s'affiche pas à l'écran et n'est pas stocké.

> Le contraste attendu est : `404` avec `?job=` (job inconnu) et `400` sans (paramètre manquant). C'est ce qui prouve que la query string survit à `request.path`.
> Si le jeton est expiré, le script dit clairement **« non testé »** et non « échec » — un jeton périmé ne doit pas te faire rejeter une architecture correcte.

---

## Étape 4 — Enregistrer le rapport

```bash
npm run verify:preview -- <url> --cookies-from-clipboard --json rapport-preview.json
```

Le fichier ne contient **aucun secret** : le script masque toute occurrence des valeurs sensibles avant écriture. Tu peux me le partager sans risque, ou simplement me coller le résumé final.

---

## Ce que tu obtiens : les 20 vérifications

| Section | Sonde | Attendu |
|---|---|---|
| 0 | origine joignable | première réponse reçue |
| 1 | `GET /image-readiness` | `200` |
| 1 | environnement | `VERCEL_ENV = preview`, **jamais** `production` |
| 1 | commit déployé | correspond au commit testé |
| 1 | aucun secret dans le diagnostic | `200`, valeur absente |
| 1 | `GET /image` | `405` — aucun job créé |
| 1 | `GET /image-run` | `405` — aucune génération |
| 1 | `POST /image-run` sans jeton | `401`/`400` — refus avant génération |
| 1 | `GET /image-status` | route servie |
| 1 | **conservation de la query string** | `404` puis `400` |
| 1 | `GET /image-file?job=` | route servie |
| 1 | `GET /image-purge` | `503 purge_not_configured` |
| 1 | `POST /image-purge` | `405` |
| 2 | `POST /paddle-attribution` | `401`, **sans** champ `code` |
| 2 | `POST /paddle-plan-change` | `400`/`401`, **avec** champ `code` |
| 2 | les deux routes sont distinctes | champs `code` différents |
| 2 | `GET /paddle-attribution` | `405` |
| 3 | `GET /voice-readiness` | `200` — non capté par un dispatcher |
| 3 | `POST /chat` sans jeton | `401` — aucun coût |
| 3 | `GET /chat` | `405` |

---

## Tes contraintes, respectées par construction

| Contrainte | Comment elle est garantie |
|---|---|
| Aucune génération d'image payante | Aucun `POST /image`. Aucun `POST /image-run` avec un identifiant. Le script n'émet que des refus. |
| Aucun paiement Paddle réel | Les routes Paddle ne reçoivent **jamais** de jeton : elles ne peuvent que refuser. |
| Aucun test destructif | Uniquement des `GET`, plus des `POST` volontairement non authentifiés qui s'arrêtent en `401`. Aucune écriture, aucune suppression. |
| Aucune modification de Production | Le script vérifie `VERCEL_ENV` et signale toute origine `production`. |
| Aucun merge | Rien dans ce script ne touche à Git. |

---

## 6. Ce que j'ai vérifié sur le script, et comment

Tu ne voulais pas d'une nouvelle simulation locale **à la place** de la vérification réelle — et la vérification réelle reste à faire, par toi. Mais je ne pouvais pas te livrer un outil jamais exécuté. Je l'ai donc éprouvé sur trois scénarios, ce qui a révélé **trois vrais défauts**, tous corrigés :

| Défaut trouvé | Conséquence évitée |
|---|---|
| `--token-prompt` et `--cookies-prompt` documentés mais inertes | la procédure aurait échoué silencieusement |
| Le jeton Supabase était lu mais **jamais envoyé** aux sondes | la query string aurait toujours paru « non testable » |
| Un jeton **refusé** (401) était rapporté comme « query perdue » | tu aurais rejeté une architecture correcte à cause d'un jeton périmé |

Et la non-fuite est vérifiée : après une exécution complète avec un cookie et un jeton factices, **zéro occurrence** des deux secrets dans la sortie écran comme dans le rapport JSON.

---

## 7. Méthode alternative, si `document.cookie` est vide

Le cookie de protection peut être `HttpOnly`. Dans ce cas, prends-le dans les outils de développement :

1. `F12` → onglet **Application** (Chrome) ou **Stockage** (Firefox)
2. **Cookies** → `https://…vercel.app`
3. Repère `_vercel_jwt` (ou `__Secure-next-auth.session-token`)
4. Clic droit → **Copier la valeur**

Puis fournis-la sans passer par le presse-papiers :

```bash
npm run verify:preview -- <url> --cookies-prompt
```

et colle-la à l'invite : **la saisie est masquée**, rien ne s'affiche.

---

## 8. Si quelque chose ne va pas

| Symptôme | Cause | Que faire |
|---|---|---|
| `AUCUNE REQUÊTE N'A ATTEINT L'ORIGINE` (code 3) | pas de réseau, ou nom d'hôte erroné | vérifier l'URL dans le navigateur |
| `La Preview est protégée par Vercel Authentication` (code 4) | session absente ou expirée | refaire l'étape 2 |
| `request.path NON appliqué` | **le routage est cassé** | me le dire : j'applique le repli prévu, sans rien fusionner |
| `conservation de la query string — NON TESTÉ` | jeton absent ou expiré | refaire avec un jeton frais |

---

## Ce que j'attends de toi

Le résumé final, ou `rapport-preview.json`. Avec ça :

- si **tout passe** → je te le confirme et j'attends ton autorisation de fusion ;
- si **un échec apparaît** → j'applique le repli déjà conçu (paramètre `__r` injecté par la réécriture, avec rejet des doublons), je repousse, et je te redonne une Preview à tester.

**Rien n'est fusionné, la Production n'est pas touchée, et je n'ai modifié aucune fonctionnalité existante.**
