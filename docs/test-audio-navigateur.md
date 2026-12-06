# Test audio réel — protocole navigateur

> **Version 2.** La version 1 de ce document proposait des vérifications qui ne
> pouvaient pas fonctionner : le hook crée ses lecteurs avec `new Audio()` et ne
> les ajoute **jamais** au DOM (`src/lib/useVoicePreview.js` l.150 et l.232).
> La version 1 les cherchait par un sélecteur d'attribut qui ne correspond à
> **aucun** élément : un test bâti dessus aurait affiché « OK » ou planté sans
> rien prouver. Les vérifications ci-dessous passent par les journaux réseau et
> par une sonde posée **avant le premier clic**.

---

## 0. Pourquoi ce test ne peut pas être automatisé ici

Vérifié dans l'environnement de développement, pas supposé :

| Manque | Mesure | Conséquence |
|---|---|---|
| Clé fournisseur | `VEYVRO_AI_API_KEY`, `OPENAI_API_KEY` : **absentes** | aucune session GPT-Live ouvrable |
| Accès à OpenAI | `https://api.openai.com` → **HTTP 000** | le sandbox ne peut joindre ni l'API ni Let's Encrypt |
| Navigateur | `chromium`, `chrome`, `firefox` : **absents** | pas de moteur WebRTC |
| Bibliothèques NSS | `libnspr4.so.0`, `libnss3.so`, `libnssutil3.so` : **absentes** | Chromium ne démarre pas (`exit 127`) |
| Sources de binaire | `cdn.playwright.dev`, `googleapis`, `azureedge`, `deb.debian.org` → **HTTP 000** ; `apt` : « Unable to locate package libnss3 » | rien à installer |
| **Sortie audio** | `/dev/snd` : **absent**, aucun `pulseaudio`/`pipewire` | **aucun son ne peut être produit ici, même si tout le reste marchait** |
| Machine | `e2b.local`, machine distante | ce n'est pas le navigateur de l'utilisateur |

`gcc` et `github.com` sont disponibles, donc compiler NSS serait
théoriquement possible — mais cela ne changerait rien : **sans carte son, le
son n'a pas de destination**. « Entendre » est impossible dans cette
environnement par construction, pas par accident de configuration.

Ce n'est donc pas une réticence : c'est une impossibilité matérielle.

---

## 1. Prérequis

- Compte VEYVRO avec formule **Plus** ou **Pro** (sinon `voice-reserve` refuse
  avant tout appel — comportement attendu).
- `VEYVRO_AI_API_KEY` présente dans l'environnement **Preview** de Vercel.
- Chrome, Edge ou Firefox à jour, sur un poste avec **haut-parleurs ou casque**.
- Le déploiement Preview doit contenir le code de la PR #16.

> Le Preview de `drivia` est sous **SSO** : ouvre-le depuis le tableau de bord
> Vercel, connecté, sinon erreur TLS.

---

## 2. Préparation de la mesure

### 2.1 Onglet Réseau

Ouvre les DevTools (F12) → **Réseau**. Filtre sur `voice-preview`.
Coche **Conserver le journal** (Preserve log).

> Sans ce filtre, l'appel se noie parmi les ressources. C'est ce panneau qui
> fournira les **preuves 4 et 5**, pas une impression auditive.

### 2.2 Point d'observation (à coller AVANT de cliquer sur ▶)

Le hook crée ses lecteurs hors du DOM. On les observe donc à la source :

```js
// À coller dans la console AVANT tout clic. Purement passif : ne modifie rien.
window.__audioProbe = { created: [], closed: 0, paused: 0 };
(() => {
  const Original = window.Audio;
  window.Audio = function (...args) {
    const el = new Original(...args);
    window.__audioProbe.created.push(el);
    return el;
  };
  window.Audio.prototype = Original.prototype;

  // Le hook ne met jamais ses lecteurs en pause : `stop()` détache le flux.
  // On observe donc aussi pause(), pour distinguer « arrêté » de « oublié ».
  const origPause = Original.prototype.pause;
  Original.prototype.pause = function () {
    window.__audioProbe.paused = (window.__audioProbe.paused || 0) + 1;
    return origPause.apply(this, arguments);
  };

  const OrigPC = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...args) {
    const pc = new OrigPC(...args);
    const close = pc.close.bind(pc);
    pc.close = () => { window.__audioProbe.closed += 1; return close(); };
    return pc;
  };
  window.RTCPeerConnection.prototype = OrigPC.prototype;

  console.log('sonde posée');
})();
```

**Vérifie que `sonde posée` s'affiche.** Si ce n'est pas le cas, le test
d'audibilité ne pourra pas être mesuré — arrête-toi et signale-le.

---

## 3. Les cinq vérifications demandées

### ① La connexion GPT-Live fonctionne

Clique sur `▶` à côté de **Brise**.

**Attendu**
- [ ] Le bouton passe à `…`, puis à `■` en moins de 6 secondes.
- [ ] Réseau : `POST /api/voice-preview` → **200**.
- [ ] Réponse contient `sdp`, `sampleVoice: "brise"`, `previewsLeft`.
- [ ] Console : **aucune** erreur `RTCPeerConnection`.
- [ ] Réseau : **aucun** appel à `api.openai.com` depuis le navigateur
      (la clé reste serveur — un appel direct serait un défaut grave).

```js
// État réel de la connexion
window.__audioProbe.created.length          // nombre de lecteurs créés
```

**Échecs et leur sens**

| Réponse | Cause |
|---|---|
| `401 auth_required` | session expirée |
| `429 preview_daily_limit` | 40 aperçus du jour épuisés |
| `429 preview_rate_limited` | rideau mémoire de l'instance |
| `503 limiter_unavailable` | **Supabase injoignable — fail-closed, attendu** |
| `503 missing_api_key` | `VEYVRO_AI_API_KEY` absente |
| `502 provider_rejected` | clé refusée par OpenAI |

> `503 limiter_unavailable` signifie que la migration n'est pas encore
> appliquée. C'est le comportement voulu, pas une panne de l'application.

### ② La voix est réellement entendue

**Attendu**
- [ ] Tu **entends** une phrase en français, voix **féminine** (Brise).
- [ ] Le son dure 2 à 4 secondes.
- [ ] Ce n'est **pas** un autre timbre.

```js
// La piste reçue joue-t-elle vraiment ?
const el = window.__audioProbe.created[0];
el.srcObject
  ? el.srcObject.getAudioTracks().map(t => ({
      kind: t.kind, muted: t.muted, state: t.readyState, enabled: t.enabled,
    }))
  : 'AUCUN FLUX ATTACHÉ';
```

**Attendu** : `[{ kind: "audio", muted: false, state: "live", enabled: true }]`.

> `srcObject` et `paused` sont des propriétés **d'instance**, pas de prototype :
> c'est pour cela qu'on lit l'élément lui-même et qu'on ne peut pas les
> instrumenter comme `close()`.

> Si `muted: true`, `state: "ended"` ou `paused: true` : **le son n'arrive pas**,
> quoi que l'interface affiche.

### ③ La lecture démarre dès le premier clic

C'est le défaut corrigé en `2cf6ec4`. Vérification :

1. Écoute Brise jusqu'au bout (le son s'arrête seul au bout de ~6 s).
2. **Regarde le bouton** : il doit afficher `▶` avec une **pastille**, jamais `■`.
3. Clique **une seule fois**. Le son doit partir **immédiatement** (< 200 ms).

```js
// Compteur de lecteurs : doit augmenter de 1 à CHAQUE clic, jamais de 2
window.__audioProbe.created.length;
```

| Situation | `created.length` |
|---|---|
| après la 1ʳᵉ écoute | 1 |
| après **un** clic de réécoute | **2** (immédiat) |
| après un 2ᵉ clic | 2 (arrêt, aucun lecteur créé) |

> Si le premier clic de réécoute ne crée **aucun** lecteur et n'émet aucun son,
> tu observes la régression : signale-le, le correctif n'est pas déployé.

### ④ Dix réécoutes ne déclenchent aucune requête facturée ⚠️ **le test décisif**

Note le nombre d'appels `POST /api/voice-preview` affiché par le filtre Réseau.
Puis clique **dix fois** sur `▶` de Brise (chaque clic pair arrête, chaque clic
impair relance).

**Attendu**
- [ ] Le compteur d'appels `voice-preview` **ne bouge pas** : il reste à **1**.
- [ ] Aucune nouvelle entrée dans le panneau Réseau.
- [ ] Le son est identique à chaque fois (même enregistrement).

```js
// Preuve indépendante du panneau Réseau
performance.getEntriesByType('resource')
  .filter(e => e.name.includes('/api/voice-preview')).length;
```

**Relève ce nombre avant et après les dix clics.** Il doit être **identique**.

> S'il augmente, le cache ne fonctionne pas et **chaque écoute est refacturée**.
> C'est le défaut le plus coûteux possible — arrête le test et signale-le.

### ⑤ Les ressources sont libérées à la fermeture

Après avoir cliqué sur `■` (ou laissé le son finir) :

```js
window.__audioProbe.closed;                       // connexions WebRTC fermées
window.__audioProbe.paused;                       // pause() réellement appelée
window.__audioProbe.created.at(-1).srcObject;     // doit être null
```

**Attendu**
- [ ] `closed` ≥ 1 : la `RTCPeerConnection` a bien été fermée.
- [ ] `paused` ≥ 1 : `pause()` a été appelé sur le lecteur.
- [ ] `srcObject` est `null` : le flux est détaché.

> Il n'y a **pas** de `paused === true` à exiger : le hook ne met pas le lecteur
> en pause, il lui retire son flux (`srcObject = null`). C'est équivalent pour
> couper le son, et c'est ce que l'on observe ici.

> Une session non fermée continue d'être **facturée à la seconde**, y compris
> pendant le silence. C'est le contrôle le plus important pour la facture.

---

## 4. Résultats — à remplir

| # | Vérification | Mesure | OK |
|---|---|---|---|
| ① | Connexion GPT-Live | `POST /api/voice-preview` = ____ | ☐ |
| ② | Voix **entendue** | piste `muted:false, state:live`, `paused:false` | ☐ |
| ③ | Premier clic joue | `created` 1 → 2, son immédiat | ☐ |
| ④ | **10 réécoutes gratuites** | `voice-preview` : ____ avant → ____ après | ☐ |
| ⑤ | Ressources libérées | `closed` = ____, `paused` = ____, `srcObject` null | ☐ |

---

## 5. Ce que ce protocole ne prouve pas

- ❌ Mobile (iOS/Safari audio, Android) — WebKit traite `MediaRecorder` et
  `srcObject` différemment.
- ❌ Robustesse réseau (4G instable, changement de réseau).
- ❌ Le coût réel facturé par OpenAI (à lire dans son tableau de bord, pas ici).
- ❌ Le comportement avec un `MediaRecorder` refusé : couvert par un test
  automatisé (session fermée, interface non bloquée), pas par ce protocole.

---

## 6. Après le test

| Observation | Conclusion |
|---|---|
| Les cinq cases passent | fonctionnalité prouvée de bout en bout → **VALIDÉ** |
| ② échoue (rien entendu) | défaut de réception WebRTC — envoie la sortie de la sonde |
| ③ échoue (deux clics) | le correctif `2cf6ec4` n'est pas déployé |
| ④ échoue (appels en plus) | le cache est mort — défaut réel, ne pas fusionner |
| ⑤ échoue (`closed` = 0) | session laissée ouverte = facturation continue |

Reviens avec ces cinq nombres : ils suffisent à trancher.
