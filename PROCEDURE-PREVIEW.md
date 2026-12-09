# Vérifier la Preview — depuis la console du navigateur

Aucun cookie n'est lu, copié ni exporté. Aucun jeton ne transite par le chat.

---

## Pourquoi cette version est plus sûre

La version précédente te demandait de copier ta session Vercel dans le presse-papiers, en promettant de ne pas l'afficher. Une promesse n'est pas une garantie.

Cette sonde-ci **n'a jamais besoin de connaître les cookies** : elle s'exécute *dans* la page de la Preview, et le navigateur joint automatiquement la session à chaque requête same-origin — c'est son travail normal, pas un contournement. La sonde n'a donc ni à les lire, ni à les voir.

C'est une différence de nature, pas de degré : le secret ne quitte jamais le navigateur parce qu'il n'a jamais à en sortir.

---

## Étape 1 — Ouvrir la Preview connecté

```
https://drivia-git-arena-6a5a0c22-drivia-blackdemoon0-2303s-projects.vercel.app
```

Connecte-toi normalement avec ton compte Vercel. Tu dois voir l'application.

Ouvre la console développeur :

- **macOS** : `⌘ + ⌥ + J` (Chrome/Edge) ou `⌘ + ⌥ + K` (Firefox)
- **Windows/Linux** : `F12`, puis onglet **Console**

---

## Étape 2 — Coller une seule commande

Ouvre le fichier **`PREVIEW-PROBE.txt`** à la racine du dépôt. Il contient **une seule ligne**, d'environ 27 000 caractères, qui commence par `eval(decodeURIComponent(escape(atob("` et finit par `"))))`.

Sélectionne **tout** le contenu du fichier, copie-le, colle-le dans la console, presse Entrée.

> Si la console affiche un avertissement du type « ne collez pas de code dans la console », tape d'abord `allow pasting` puis Entrée, puis colle. C'est une protection anti-piratage de Chrome ; elle ne modifie rien.
>
> Cette commande évalue le contenu de `scripts/preview-probe.js`, présent dans le dépôt. Elle ne charge **aucun code distant**.

---

## Étape 3 — Lire le bilan

La sonde déroule 21 vérifications et affiche, à la fin :

```
────────────────────────────────────────────────────────────
21 vérifications · 21 réussies · 0 en échec · 0 non testées
────────────────────────────────────────────────────────────
```

Le rapport JSON est **copié automatiquement** dans ton presse-papiers. Si la copie est refusée par le navigateur, un message te donne la commande de secours :

```js
copy(JSON.stringify(__probeRapport, null, 2))
```

Colle-moi ce JSON : il ne contient **ni cookie, ni jeton, ni valeur de clé** — c'est vérifié par les tests.

### Une seule vérification peut demander une saisie

La **conservation de la query string** exige un compte, parce que `/api/image-status` valide l'autorisation *avant* le paramètre.

- Si tu es connecté à l'application, le jeton est trouvé dans ta session : **aucune saisie**.
- Sinon, une petite fenêtre apparaît avec un champ **masqué** (`type=password`). Le jeton n'est ni affiché, ni journalisé, ni stocké, et il est remis à `null` dès la vérification terminée. Tu peux cliquer **« Ignorer ce test »** : il sera alors marqué *non testé*, et tout le reste s'exécute.

---

## Ce que la sonde vérifie

| Section | Sonde | Attendu |
|---|---|---|
| 0 | origine | `*.vercel.app`, **jamais** `veyvro.dev` |
| 0 | `GET /api/image-readiness` | `200` |
| 0 | environnement | `VERCEL_ENV = preview` |
| 0 | aucun secret dans le diagnostic | valeur absente |
| 1 | `GET /api/image` | `405` — aucun job créé |
| 1 | `GET /api/image-run` | `405` — aucune génération |
| 1 | `POST /api/image-run` sans jeton | `401`/`400` |
| 1 | `GET /api/image-file?job=` | route servie |
| 1 | `GET /api/image-purge` | `503 purge_not_configured` |
| 1 | `POST /api/image-purge` | `405` |
| 1 | `GET /api/image-status` | route servie |
| 1 | **conservation de la query string** | `404` avec `?job=`, `400` sans |
| 2 | `POST /api/paddle-attribution` | `401`, sans champ `code` |
| 2 | `POST /api/paddle-plan-change` | `400`/`401`, avec champ `code` |
| 2 | les deux routes sont distinctes | champs `code` différents |
| 2 | `GET /api/paddle-attribution` | `405` |
| 3 | `GET /api/voice-readiness` | `200` — non captée par un dispatcher |
| 3 | `POST /api/chat` sans jeton | `401` — aucun coût |
| 3 | `GET /api/chat` | `405` |

---

## Tes contraintes, garanties par construction

| Contrainte | Comment |
|---|---|
| Requêtes same-origin, cookies automatiques | `fetch(..., { credentials: "same-origin" })`. La sonde ne touche jamais `document.cookie` — vérifié par un test structurel qui échoue si cette ligne apparaît. |
| Ne jamais lire, afficher, copier ni exporter les cookies | Aucun accès, aucune écriture, aucun stockage. |
| Jeton Supabase seulement si nécessaire | Demandé pour **une seule** sonde, en champ masqué, jamais conservé, remis à `null` aussitôt. |
| Aucune génération d'image | Aucun `POST /api/image`. Aucun `POST /api/image-run` avec identifiant. |
| Aucun paiement | Les routes Paddle ne reçoivent **jamais** de jeton : elles ne peuvent que refuser. |
| Aucune suppression | Aucun `DELETE`. La purge répond `503` sans secret. |
| Refus de la Production | La sonde s'arrête **avant toute requête** si l'hôte est `veyvro.dev` ou un sous-domaine. |
| Rapport sans secret | Seuls des codes HTTP et des noms de vérification. |

---

## Ce que j'ai vérifié sur cette sonde, et comment

Je ne pouvais pas l'exécuter sur la vraie Preview — c'est justement toi qui vas le faire. Mais je ne te livre pas un outil jamais éprouvé : `scripts/preview-probe.test.mjs` l'exécute dans un DOM réel (`jsdom`) avec un `fetch` simulé, sur **8 scénarios**.

| Scénario simulé | Ce qui est vérifié |
|---|---|
| `www.veyvro.dev` | arrêt immédiat, **zéro requête émise** |
| hôte inconnu | arrêt immédiat, zéro requête |
| routage correct | **0 échec**, aucun `POST` dangereux, aucun secret |
| `request.path` ignoré | échecs rapportés **et cause nommée** |
| jeton expiré | « NON TESTÉ », **jamais** « ÉCHEC » |
| session Vercel expirée | détectée, rapportée comme non testée |
| — | garantie structurelle : aucune lecture de `document.cookie` |
| — | la commande collée se décode, tient sur une ligne, et correspond exactement au dépôt |

Ces tests ont révélé **deux défauts réels**, corrigés : le harnais ne distinguait pas les méthodes HTTP (il validait `POST /api/image-purge` à tort), et un jeton refusé produisait un faux négatif accusateur.

---

## Si quelque chose ne va pas

| Symptôme | Cause | Que faire |
|---|---|---|
| `ARRÊT — origine de PRODUCTION détectée` | tu es sur `veyvro.dev` | revenir sur l'URL Preview |
| `ARRÊT — origine non reconnue` | hôte inattendu | vérifier l'URL |
| `session Vercel expirée` | session tombée | se reconnecter, relancer |
| `request.path NON appliqué` | **le routage est cassé** | me le dire : j'applique le repli, sans rien fusionner |
| `conservation de la query string — NON TESTÉ` | jeton absent ou refusé | se connecter à l'application, relancer |

---

## Ce que j'attends

Le JSON copié automatiquement, ou au minimum le bilan chiffré.

- **Tout passe** → je te le confirme, et j'attends ton autorisation de fusion.
- **Un échec apparaît** → j'applique le repli déjà conçu (paramètre `__r` injecté par la réécriture, avec rejet des doublons), je repousse, et je te redonne une Preview.

**Rien n'est fusionné, rien n'est déployé en Production, aucune fonctionnalité existante n'a été modifiée.**
