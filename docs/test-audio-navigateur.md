# Test audio réel — protocole navigateur

> Ce protocole ne peut pas être exécuté depuis le sandbox de développement.
> Voir §1 pour la raison exacte, vérifiée. Il doit être exécuté par une personne,
> dans un vrai navigateur, avec une vraie clé OpenAI.

---

## 1. Pourquoi ce test n'a pas pu être automatisé ici

Trois obstacles, tous vérifiés :

| Obstacle | Vérification | Conséquence |
|---|---|---|
| Aucune clé fournisseur | `VEYVRO_AI_API_KEY`, `OPENAI_API_KEY` : **absentes** de l'environnement | Aucune session GPT-Live réelle n'est ouvrable |
| Aucun binaire de navigateur | `chromium`, `firefox`, `playwright` : **absents** ; CDN `cdn.playwright.dev` → **bloqué** ; `storage.googleapis.com` → **bloqué** | Pas de moteur WebRTC réel |
| Pas de bibliothèques système | `@sparticuz/chromium` s'installe (75 M) mais échoue au lancement : `libnspr4.so`, `libnss3.so`, `libnssutil3.so` **manquantes** ; `apt` → dépôts **inaccessibles** | Le binaire ne démarre pas (exit 127) |

Seul `registry.npmjs.org` est joignable. **Aucun test audio réel n'a donc été
exécuté.** Rien dans ce document ne prétend le contraire.

---

## 2. Prérequis

- Un compte VEYVRO avec une formule **Plus** ou **Pro** (sinon `voice-reserve`
  refuse avant tout appel — c'est le comportement attendu, pas un bug).
- `VEYVRO_AI_API_KEY` valide dans l'environnement Vercel **Preview**.
- Un navigateur de bureau : Chrome, Firefox ou Safari.
- Un casque ou des haut-parleurs audibles.

> Le Preview de `drivia` est sous **SSO** : ouvre-le depuis le tableau de bord
> Vercel, connecté, sinon tu obtiens une erreur TLS.

---

## 3. Ce qu'il faut observer, étape par étape

Ouvre la console du navigateur (F12 → Console) **avant** de commencer et laisse
le panneau Réseau visible (filtre `Fetch/XHR`).

### Étape 1 — Authentification

1. Connecte-toi.
2. Ouvre le sélecteur de voix (« Voix » à côté de la barre de saisie).

**Attendu**
- [ ] Le sélecteur s'ouvre, la liste des voix apparaît.
- [ ] Réseau : `GET /api/voice-profiles` → **200**.
- [ ] Console : aucune erreur.

**Échec typique** : `401 auth_required` → la session a expiré.

---

### Étape 2 — Ouverture d'une session GPT-Live

1. Clique sur `▶` à côté de **Brise** (voix française).

**Attendu**
- [ ] Le bouton passe à `…` (négociation en cours).
- [ ] Réseau : `POST /api/voice-preview` → **200**, corps contenant `sdp`,
      `sampleVoice: "brise"`, `maxSampleSeconds: 6`.
- [ ] Aucun appel direct à `api.openai.com` depuis le navigateur
      *(la clé reste serveur — si tu vois un appel direct, c'est un défaut grave)*.

**Échecs et leur sens**

| Réponse | Cause | Action |
|---|---|---|
| `401 auth_required` | pas de jeton | se reconnecter |
| `429 preview_rate_limited` | 40 aperçus/heure dépassés | attendre, `Retry-After` est dans les en-têtes |
| `503 missing_api_key` | `VEYVRO_AI_API_KEY` absente côté serveur | config Vercel |
| `502 provider_rejected` | clé refusée par OpenAI | vérifier la clé |
| `504 timeout` | OpenAI trop lent | réessayer |

---

### Étape 3 — Réception du flux audio

**Attendu**
- [ ] Le bouton passe de `…` à `■` sous ~6 secondes.
- [ ] Réseau (`ws` filtre) : le flux WebRTC s'établit.
- [ ] Console : **aucune** erreur `RTCPeerConnection`.

---

### Étape 4 — Lecture audible ⚠️ **le test décisif**

**Attendu**
- [ ] Tu **entends** une phrase en français :
      « Bonjour, je suis la voix que vous venez de choisir. »
- [ ] La voix est **celle de Brise** (féminine, accent français) — pas un autre
      timbre.
- [ ] Le son dure environ 2 à 4 secondes.

**Vérification objective** (Chrome) : onglet *Console*, colle

```js
// Confirme qu'un flux audio est bien attaché et non muet
document.querySelector('audio[aria-hidden="true"]')?.srcObject
  ?.getAudioTracks().map(t => ({ kind: t.kind, enabled: t.enabled, muted: t.muted, state: t.readyState }))
```

**Attendu** : un tableau avec `{ kind: "audio", muted: false, state: "live" }`.

> Si `muted: true` ou `state: "ended"` : le son n'arrive pas, même si l'interface
> prétend le contraire.

---

### Étape 5 — Arrêt

1. Clique sur `■`.

**Attendu**
- [ ] Le son s'arrête **immédiatement**.
- [ ] Le bouton revient à `▶`, avec une **pastille** à côté (échantillon en cache).
- [ ] Réseau : **aucun** nouvel appel `POST /api/voice-preview`.
- [ ] Console : `RTCPeerConnection` fermée (onglet *Réseau → ws*, la connexion
      se termine).

**Vérification objective**

```js
// Aucun flux ne doit rester attaché après l'arrêt
document.querySelector('audio[aria-hidden="true"]')?.srcObject === null
```

---

### Étape 6 — Rejeu depuis le cache ⚠️ **le second test décisif**

1. Clique de nouveau sur `▶` (avec la pastille).

**Attendu**
- [ ] Le son se rejoue **instantanément** (< 200 ms, pas de `…`).
- [ ] **Aucun** `POST /api/voice-preview` dans l'onglet Réseau.
- [ ] La phrase est identique (même enregistrement).
- [ ] Le son dure la même durée.

**C'est la preuve que le second écoute ne coûte rien.** Si un `POST
/api/voice-preview` apparaît, le cache ne fonctionne pas et chaque écoute est
refacturée.

**Vérification objective** : compte les appels réseau.

```js
// Colle AVANT l'étape 6, puis relis le résultat après
performance.getEntriesByType('resource')
  .filter(e => e.name.includes('/api/voice-preview'))
  .length   // doit rester identique entre l'étape 5 et l'étape 6
```

---

### Étape 7 — Plusieurs voix

Répète les étapes 2 à 4 pour **Vesper** (anglais britannique), **Nira** (hindi)
et **Noeul** (coréen).

**Attendu**
- [ ] Chaque voix produit un timbre **différent**.
- [ ] Chaque échantillon est dans **sa** langue documentée.
- [ ] Chaque voix reçoit sa propre pastille de cache.

> Les 28 voix partagent le même code de sélection ; en tester 4 dans des langues
> différentes prouve le mécanisme. Tester les 28 serait long sans rien ajouter.

---

## 4. Résultats — à remplir

| Étape | Attendu | Observé | OK |
|---|---|---|---|
| 1. Auth | 200 sur `/api/voice-profiles` | | ☐ |
| 2. Session | 200 sur `/api/voice-preview`, `sampleVoice` correct | | ☐ |
| 3. Flux | `■` après ~6 s, pas d'erreur RTC | | ☐ |
| 4. **Audible** | phrase française de Brise **entendue** | | ☐ |
| 5. Arrêt | son coupé, aucun appel réseau | | ☐ |
| 6. **Rejeu** | instantané, **0 appel** `voice-preview` | | ☐ |
| 7. Multi-voix | timbres distincts, langues correctes | | ☐ |

---

## 5. Ce que ce protocole ne prouve pas

- ❌ Le comportement sur **mobile** (iOS/Safari audio, Android)
- ❌ La qualité du son sur haut-parleur de téléphone
- ❌ La robustesse réseau (4G instable, changement de réseau)
- ❌ Le coût réel facturé par OpenAI (à lire dans le tableau de bord OpenAI)

---

## 6. Après le test

- Si **tout passe** : la fonctionnalité est prouvée de bout en bout, la PR #16
  peut être fusionnée.
- Si **l'étape 4 échoue** (rien entendu) : le défaut est dans la réception
  WebRTC, pas dans le cache — envoie la sortie console de l'étape 4.
- Si **l'étape 6 échoue** (un POST apparaît) : le cache `recordingsRef` ne
  fonctionne pas — c'est un défaut réel à corriger avant fusion.
