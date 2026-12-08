# Génération d'images VEYVRO

OpenAI est le **seul** fournisseur. Aucun repli, aucun proxy, aucun second
service. Un échec est un échec : le job est clos, le crédit rendu, l'interface
propose « Réessayer ».

## Pourquoi quatre routes

Une génération d'image prend 30 à 120 secondes. Garder une requête HTTP
ouverte jusque-là exposerait à tous les délais de proxy, et un onglet fermé
ferait perdre une image déjà payée.

| Route | Rôle | Durée max |
|---|---|---|
| `POST /api/image` | crée le job, réserve quota et budget → `202 {jobId, requestId, quota}` | 15 s |
| `POST /api/image-run` | appelle OpenAI, stocke, régularise | 300 s |
| `GET /api/image-status?job=` | état + URL signée si prête | 10 s |
| `GET /api/image-file?job=` | re-signe une URL expirée, ou `410` si purgée | 10 s |
| `GET /api/image-purge` | rétention 90 jours (cron, `CRON_SECRET`) | 300 s |
| `GET /api/image-readiness` | diagnostic : ce déploiement peut-il générer ? | 15 s |

Le job survit à la fermeture de l'onglet : c'est `/api/image-status` qui le
retrouve, et le composant `GeneratedImage` relance le suivi au chargement.

## Deux clés qui ne se croisent jamais

- `VEYVRO_AI_API_KEY` — chat et voix. **Jamais lue par la génération d'images.**
- `VEYVRO_IMAGE_API_KEY` — images, projet OpenAI `veyvro-images`.

Aucun repli de l'une vers l'autre. Si la clé image manque, `/api/image` répond
`503 missing_image_api_key` **et le chat continue de fonctionner** : c'est un
test automatisé (`test:image`, cas « clé image absente »), pas une intention.

## Budget : trois notions distinctes

| | Où | Couvre | Bloque |
|---|---|---|---|
| Budget image | Postgres `image_usage_*`, `image_spend` | images seules | les générations d'images |
| Dépenses OpenAI | console OpenAI, filtrée par projet | chat + voix + images | rien (constat) |
| Plafonds de facturation | console OpenAI (org / projet / clé) | selon le niveau | org = tout · projet = un projet |

Le budget plateforme est **2 $/jour** et **30 $/mois**. Le plafond OpenAI du
projet `veyvro-images` (40 $/mois) est au-dessus : il ne se déclenche qu'en
cas de bug, et il ne peut pas atteindre le chat ni la voix.

### Réservation, puis régularisation

```
image_claim      réserve les unités (user) et reserved_usd (plateforme)
image_run_claim  bail atomique : un seul exécutant par job
image_job_settle reserved_usd -= estimation, usd += coût RÉEL renvoyé par OpenAI
image_job_fail   reserved_usd -= estimation, unités rendues (idempotent)
image_reap_*     libère les réservations des fonctions tuées par la plateforme
```

Sans réservation, deux générations simultanées liraient toutes deux le même
montant consommé et franchiraient ensemble le plafond. Le test SQL 6 le prouve.

## Quotas par formule

| Formule | Qualité max | Unités/jour | Unités/mois | Coût max/mois |
|---|---|---|---|---|
| Découverte | `low` | 1 | 1 | 0,008 $ |
| Plus | `medium` | 4 | 40 | 0,32 $ |
| Pro | `high` | 8 | 160 | 1,28 $ |

Une image `low` vaut 1 unité, `medium` 4, `high` 16. La qualité demandée est
**ramenée** dans ce que le plan autorise : un compte Découverte qui demande
`high` reçoit `low`, et la réponse le dit.

## Régénération

« Régénérer » ne coûte pas un second crédit. Le client renvoie le `requestId`
d'origine : le budget plateforme est engagé (la génération a bien lieu et est
bien facturée) mais le quota de l'utilisateur n'est pas imputé deux fois.
Sans cela, un modèle qui échoue puis réussit coûterait deux crédits pour une
seule image obtenue.

## Stockage privé et rétention

Bucket `generated-images`, privé, 5 Mo, `image/webp|png`, chemin
`<user_id>/<job_id>.webp`. Aucune politique d'écriture ou de lecture pour
`anon`/`authenticated` : seul un **lien signé** ouvre un objet, et seule la
clé de service le signe.

**90 jours**, puis suppression par le cron quotidien (`0 4 * * *`), via l'API
Storage — jamais par SQL : un `DELETE` sur `storage.objects` est rejeté par
Supabase et laisserait le fichier physique en place, facturé et invisible.
Le marquage `purged_at` intervient **après** la suppression effective, pour
qu'un échec soit repris au passage suivant.

Une image purgée répond `410 image_expired` avec un message qui explique la
rétention — pas une erreur générique.

## Ce qui n'est jamais fait

- Replier vers un autre fournisseur, sur quelque erreur que ce soit.
- Réessayer un 401, un 403 ou un refus de modération (seul un 429 ou un 5xx
  est réessayé, une fois).
- Envoyer `response_format` (déprécié), `stream` ou `partial_images`
  (+100 tokens de sortie par image partielle).
- Ré-encoder l'image : les octets du fournisseur sont stockés tels quels, ce
  qui préserve la qualité et les métadonnées de provenance (C2PA, SynthID).
- Ajouter un watermark visible : OpenAI n'en ajoute aucun sur les images
  d'API, et VEYVRO n'en ajoute pas non plus.

## Tests

```
npm run test:image       # 24 vérifications de routes, réseau simulé
npm run test:image-sql   # 17 vérifications SQL dans un vrai PostgreSQL
npm run test:voice       # non-régression du chat et de la voix
npm run typecheck
```
