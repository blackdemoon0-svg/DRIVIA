#!/bin/sh
# =============================================================================
# Vercel — Ignored Build Step
# =============================================================================
#
# Commande à mettre dans Vercel (33 caractères, sous la limite de 256) :
#
#     sh scripts/vercel-ignore-build.sh
#
# CONVENTION VERCEL, À NE PAS INVERSER
# ------------------------------------
#   sortie 0  -> le build est ANNULÉ (deployment CANCELED)
#   sortie 1  -> le build CONTINUE
#
# C'est l'inverse de la convention Unix habituelle. Ce script n'utilise donc
# jamais le code de sortie implicite d'une commande : chaque cas est un
# `exit` explicite. Un script qui « réussit » avec 0 annulerait tous les
# déploiements.
#
# CE QUE CE SCRIPT AUTORISE À ANNULER, ET RIEN DE PLUS
# ----------------------------------------------------
# Un build n'est annulé que si TOUT ce qui suit est vrai :
#
#   1. l'environnement est `production`        (les Previews ne sont jamais
#                                               concernées, ni `development`) ;
#   2. les deux SHA fournis par Vercel ont        (`VERCEL_GIT_PREVIOUS_SHA`
#      exactement le format d'un SHA complet ;    et `VERCEL_GIT_COMMIT_SHA`)
#   3. les deux SHA sont différents            (un redéploiement du même commit
#                                               ne doit jamais s'auto-annuler) ;
#   4. les deux commits existent dans le clone (Vercel clone en --depth=10) ;
#   5. en comparant le dernier déploiement réussi au commit courant, le diff
#      est vide **hors** de `.github/workflows/verifier-preview.yml`.
#
# Le moindre doute — variable absente, format inattendu, commit hors du clone,
# erreur de `git`, absence de dépôt — laisse le build se poursuivre.

set -u

FICHIER_EXCLU='.github/workflows/verifier-preview.yml'

# ---------------------------------------------------------------------------
# 1. Production uniquement
# ---------------------------------------------------------------------------
# Hors production, on sort immédiatement par 1 : build. C'est la garantie que
# les Previews et `development` fonctionnent toujours, quel que soit l'état du
# reste.
if [ "${VERCEL_ENV:-}" != "production" ]; then
  echo "vercel-ignore-build: VERCEL_ENV='${VERCEL_ENV:-}' n'est pas 'production' -> build."
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Format des deux SHA
# ---------------------------------------------------------------------------
# Vercel fournit des SHA complets en minuscules. On refuse tout le reste :
# une valeur vide, un nom de référence (`HEAD`, `main`), un SHA abrégé, ou
# quoi que ce soit d'autre. Une valeur validée ici ne peut pas être interprétée
# comme une option par `git`.
verifier_sha() {
  printf '%s' "${1:-}" | grep -Eq '^[0-9a-f]{40}$'
}

if ! verifier_sha "${VERCEL_GIT_PREVIOUS_SHA:-}"; then
  echo "vercel-ignore-build: VERCEL_GIT_PREVIOUS_SHA absent ou invalide -> build."
  exit 1
fi

if ! verifier_sha "${VERCEL_GIT_COMMIT_SHA:-}"; then
  echo "vercel-ignore-build: VERCEL_GIT_COMMIT_SHA absent ou invalide -> build."
  exit 1
fi

# ---------------------------------------------------------------------------
# 3. Redéploiement : même commit des deux côtés
# ---------------------------------------------------------------------------
# Cas d'un « Redeploy » depuis le dashboard, ou d'un deploy hook sur le même
# commit. `git diff` d'un commit contre lui-même est vide : sans cette garde,
# le redéploiement s'annulerait lui-même et rien ne serait publié.
if [ "$VERCEL_GIT_PREVIOUS_SHA" = "$VERCEL_GIT_COMMIT_SHA" ]; then
  echo "vercel-ignore-build: redéploiement du même commit -> build."
  exit 1
fi

# ---------------------------------------------------------------------------
# 4. Les deux commits doivent être présents dans le clone
# ---------------------------------------------------------------------------
# Vercel clone avec `--depth=10`. Si le dernier déploiement réussi est plus
# ancien que la fenêtre du clone, la comparaison est impossible : on construit
# plutôt que de deviner.
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "vercel-ignore-build: pas dans un dépôt git -> build."
  exit 1
fi

if ! git cat-file -e "${VERCEL_GIT_PREVIOUS_SHA}^{commit}" 2>/dev/null; then
  echo "vercel-ignore-build: le commit précédent est absent du clone -> build."
  exit 1
fi

if ! git cat-file -e "${VERCEL_GIT_COMMIT_SHA}^{commit}" 2>/dev/null; then
  echo "vercel-ignore-build: le commit courant est absent du clone -> build."
  exit 1
fi

# ---------------------------------------------------------------------------
# 5. La décision
# ---------------------------------------------------------------------------
# `git diff --quiet` sort 0 quand il n'y a AUCUNE différence, 1 quand il y en a,
# et 128+ en cas d'erreur. On distingue explicitement ces trois issues : une
# erreur doit construire, pas annuler.
#
# Le pathspec est relatif au répertoire d'exécution, c'est-à-dire le Root
# Directory du projet — ici la racine du dépôt. L'exclusion nomme UN SEUL
# fichier : tout autre changement dans `.github/workflows/` fait construire.
git diff --quiet "$VERCEL_GIT_PREVIOUS_SHA" "$VERCEL_GIT_COMMIT_SHA" -- . ":(exclude)${FICHIER_EXCLU}" 2>/dev/null
CODE=$?

case "$CODE" in
  0)
    echo "vercel-ignore-build: seul ${FICHIER_EXCLU} a changé depuis le dernier déploiement -> build annulé."
    exit 0
    ;;
  1)
    echo "vercel-ignore-build: des changements existent hors de ${FICHIER_EXCLU} -> build."
    exit 1
    ;;
  *)
    echo "vercel-ignore-build: git diff a échoué (code ${CODE}) -> build."
    exit 1
    ;;
esac
