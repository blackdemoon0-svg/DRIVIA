# Vérification de la Preview — état réel

Branche `arena/6a5a0c22-drivia` · PR **#25** (non fusionnée) · commit vérifié : `85d95c2`

---

## 1. Ce que j'ai obtenu

**La Preview existe et le déploiement a réussi.**

| | |
|---|---|
| Projet | `drivia` |
| Déploiement | `DpZNGM7KJ4B2Wpbc5jAKQibfCXs8` |
| URL | `https://drivia-q3ubt1tct-blackdemoon0-2303s-projects.vercel.app` |
| Alias de branche | `https://drivia-git-arena-6a5a0c22-drivia-blackdemoon0-2303s-projects.vercel.app` |
| Commit | `85d95c2` |
| État | **success — Deployment has completed** |

**Résultat notable : sur `main`, ce même projet Vercel échoue ; sur cette branche, il réussit.**

| Commit | `drivia` | `drivia-web` |
|---|---|---|
| `c642d38` (`main`) | **failure** | failure |
| `613e912` (branche) | **success** | failure |
| `85d95c2` (branche) | **success** | failure |

`drivia-web` échoue à l'identique sur **tous** les commits antérieurs — c'est préexistant, sans rapport avec ce travail. Sur `main`, `drivia` échoue aussi : très probablement le dépassement des 12 fonctions. Vercel ne transmet pas le message d'erreur à GitHub, et l'accès API m'est refusé, donc je présente cela comme une **hypothèse forte, non confirmée**.

## 2. Ce que je n'ai pas pu faire — et pourquoi

**Aucune requête n'a pu être exécutée contre la Preview.** Trois murs, tous infranchissables depuis le bac à sable :

| Obstacle | Détail |
|---|---|
| Connecteur Vercel | `403 Access denied` sur `list_projects`, `get_authenticated_user`, `list_teams` ; `Invalid credentials` sur `validate_credential` |
| CLI / jeton | Aucune CLI Vercel installée, aucun `VERCEL_AUTOMATION_BYPASS_SECRET` dans l'environnement |
| Réseau sortant | Fermé : `curl` échoue en `SSL_ERROR_SYSCALL`, `fetch` en `fetch failed` |
| Accès anonyme | La page renvoyée est **« Log in to Vercel »** : la Preview est protégée par Vercel Authentication |

Je ne peux donc pas te présenter les résultats réels que tu demandes. Je ne vais pas les inventer, ni les remplacer par des tests locaux en les présentant comme une vérification de déploiement — ce serait te donner une fausse assurance sur le point précis que tu veux sécuriser.

## 3. Ce que j'ai livré à la place

`scripts/verify-preview.mjs` — une commande qui couvre tes sept points.

```bash
npx tsx --version >/dev/null 2>&1   # node 18+ suffit, aucune dépendance

node scripts/verify-preview.mjs https://<preview>.vercel.app \
  --token <jeton Supabase> --job <uuid d'un job existant>
```

Ou avec le contournement de protection :

```bash
VERCEL_AUTOMATION_BYPASS_SECRET=... node scripts/verify-preview.mjs https://<preview>.vercel.app
```

### Ce que le script vérifie

| # | Sonde | Attendu si le routage fonctionne |
|---|---|---|
| 1 | `GET /api/image-readiness` | `200` |
| 2 | `GET /api/image-status?job=<uuid>` vs sans `job` | `404 job_not_found` **puis** `400 missing_job` → **la query string a survécu** |
| 3 | `GET /api/image-file?job=<uuid>` | ni `405` ni `404 unknown_route` |
| 4 | `POST /api/image-run` sans jeton | `401` ou `400`, jamais de génération |
| 5 | `GET /api/image` | `405` — aucun job créé |
| 6 | `GET /api/image-purge` | `503 purge_not_configured` ; `POST` → `405` |
| 7 | `POST /api/paddle-attribution` | `401`, **sans** champ `code` |
| 8 | `POST /api/paddle-plan-change` | `400`/`401`, **avec** champ `code` |
| 9 | `GET /api/paddle-attribution` | `405` |
| 10 | `GET /api/voice-readiness` | `200` — non capté par un dispatcher |
| 11 | `POST /api/chat` sans jeton | `401` — refus avant quota et avant appel au modèle |
| 12 | `GET /api/chat` | `405` |

La sonde **n°2 est la preuve décisive** pour la query string : `image-status` valide l'autorisation *avant* le paramètre (`server/image/routes/image-status.ts:67` puis `:80`), donc il faut un jeton pour que le contraste `404`/`400` soit visible. Sans jeton, la réponse est `401` dans les deux cas et ne prouve rien — le script le dit explicitement au lieu de conclure.

### Garanties de coût

Aucun `POST /api/image`, aucun `POST /api/image-run` avec identifiant : **aucune image générée, aucun centime engagé**. Le chat est appelé **sans en-tête d'autorisation**, ce qui le fait s'arrêter en `401` avant quota et avant le fournisseur. Une option permettant un envoi authentifié n'existe pas, volontairement.

### Pourquoi je pense que ce script est fiable

Il ne pouvait pas être testé sur la vraie Preview, donc je l'ai validé contre un simulateur local qui reproduit les réponses attendues des vraies routes, dans trois scénarios :

| Scénario | Résultat du script |
|---|---|
| Routage correct | **16/16 passent** |
| `request.path` non appliqué | **12 échecs**, avec la cause nommée : « la fonction a reçu `/image-gw` au lieu de `/image-readiness` » |
| Origine injoignable | **s'arrête, code 3**, sans interpréter — le premier jet rapportait à tort des échecs, c'est corrigé |

## 4. Si le routage ne fonctionne pas

Le repli est déjà conçu et n'exige aucun changement de fonctionnalité : injecter un paramètre `__r` dans la réécriture plutôt que de réécrire le chemin, avec **rejet des doublons** pour qu'un client ne puisse pas atteindre la purge en forgeant son propre `__r`. Je ne l'implémente pas avant de savoir que c'est nécessaire.

## 5. Deux points à décider ensemble

1. **Qui exécute la vérification.** Le script est prêt ; il me manque un accès réseau ou un jeton de contournement. Si tu m'en fournis un (via les réglages de connexion, jamais dans le chat), j'exécute tout et je te présente les réponses brutes.
2. **`drivia-web`.** Ce second projet échoue sur tous les commits, y compris ceux d'avant mon travail. Ce n'est pas mon périmètre, mais si c'est lui qui sert la Production, l'échec mérite d'être regardé indépendamment de la PR #25.

**Je n'ai fusionné aucune PR, je n'ai rien touché en Production, et je n'ai modifié aucune fonctionnalité existante. J'attends ta validation.**
