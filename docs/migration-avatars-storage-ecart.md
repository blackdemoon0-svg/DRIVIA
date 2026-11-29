# Écart entre `20261121231521_avatars_storage.sql` et le journal distant

## Objet

Le fichier `supabase/migrations/20261121231521_avatars_storage.sql`
(anciennement `0003_avatars_storage.sql`) n'est pas reproduit à l'identique
dans la table `supabase_migrations.schema_migrations` du projet Preview
`jpxiextqorlsfmilctpc`.

Mesures du fichier local :

| Propriété | Valeur |
|---|---|
| Taille | 4 946 octets |
| Lignes | 133 |
| SHA-256 | `d95a0d40d4ac5d3e6cedf6a439dcb91452dffbe1ad51ced9fda7085863f9f4ce` |

## Ce que contient le journal

Une seule ligne : version `20261121231521`, nom `avatars_storage`,
`created_by = blackdemoon0@gmail.com`, `rollback = null`.

La colonne `statements` contient **un seul élément de 1 312 caractères**
(md5 `6d939a05046b07663db3aae2f72f6c01`), alors que le fichier local contient
neuf statements répartis sur 4 946 octets.

## Nature constatée de l'écart

Aucune différence **de comportement** n'a été constatée, mais l'identité
textuelle n'existe pas. Comparaison des neuf statements :

| # | Statement | Identique au caractère près | Équivalent après normalisation |
|---|---|---|---|
| 1 | `insert into storage.buckets …` | non | **non** |
| 2 | `drop policy … public_read` | oui | oui |
| 3 | `create policy … public_read` | non | oui |
| 4 | `drop policy … insert_own` | oui | oui |
| 5 | `create policy … insert_own` | non | **non** |
| 6 | `drop policy … update_own` | oui | oui |
| 7 | `create policy … update_own` | non | **non** |
| 8 | `drop policy … delete_own` | oui | oui |
| 9 | `create policy … delete_own` | non | **non** |

Les quatre statements « non équivalents » le sont pour une raison de **forme** :
le fichier local écrit les valeurs et les conditions sur plusieurs lignes, ce qui
laisse un espace après la parenthèse ouvrante — `values ( 'avatars', …` au lieu
de `values ('avatars', …`. PostgreSQL ne fait aucune différence entre ces deux
écritures ; vérifié séparément, deux écritures différemment espacées d'un même
`SELECT` produisent un arbre de requête strictement identique.

**Cette explication est plausible. Elle n'est pas démontrée.**

## Ce qui est démontré

- Les quatre politiques `avatars_*` existent réellement sur le projet Preview,
  avec les noms, les commandes et les rôles attendus — relevé dans
  `pg_policies` :

  | Politique | Commande | Rôles |
  |---|---|---|
  | `avatars_public_read` | SELECT | `{public}` |
  | `avatars_insert_own` | INSERT | `{authenticated}` |
  | `avatars_update_own` | UPDATE | `{authenticated}` |
  | `avatars_delete_own` | DELETE | `{authenticated}` |

- Le bucket `avatars` existe, en lecture publique, avec la limite de 5 Mo et
  les trois formats déclarés — relevé dans `storage.buckets`.
- Les quatre `drop policy if exists` sont identiques au caractère près.
- Le journal contient bien une ligne pour la version `20261121231521`.

## Ce qui n'est pas démontré

- **Que le statement distant et le fichier local produisent exactement les mêmes
  objets.** Les quatre écarts de forme en sont l'explication la plus probable,
  pas un fait établi. Le SQL distant n'a pas été exécuté puis comparé objet par
  objet.
- **L'identité octet par octet : impossible à établir.** Le journal ne conserve
  pas le fichier, seulement des statements reformatés — commentaires `--`
  retirés, `begin;` / `commit;` absents, mise en forme compactée.
- **La correspondance terme à terme entre les 1 312 caractères du journal et les
  4 946 octets du fichier.** Le rapport est d'environ 1 pour 3,7 ; les
  commentaires et la mise en forme expliquent l'essentiel, mais rien ne le
  vérifie caractère par caractère.
- **L'outil exact qui a appliqué la migration.** Le champ `created_by` désigne un
  compte, pas un outil.
- **Qu'aucun autre statement n'ait été exécuté hors journal** lors de la mise en
  place manuelle du schéma.

## Conséquence opérationnelle

Ce fichier existe **uniquement** pour que la CLI Supabase constate la
correspondance de version `20261121231521` et ne rejoue jamais la migration.
Il ne sera **jamais réexécuté**.

Il ne doit **pas** être considéré comme la source de vérité du schéma : cette
source reste la base réelle. En cas de doute, interroger `pg_policies` et
`storage.buckets`, pas ce fichier.
