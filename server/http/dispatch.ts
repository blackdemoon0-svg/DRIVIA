/**
 * Dispatcher de routes — partagé par `api/image-gw.ts` et `api/paddle.ts`.
 *
 * POURQUOI CE MODULE EXISTE
 * -------------------------
 * Vercel Hobby plafonne une mise en production à 12 fonctions serverless, et
 * compte une fonction par fichier de `api/` dont le nom ne commence pas par
 * `_`. VEYVRO en avait 18 : tout déploiement était refusé après un build vert
 * (`exceeded_serverless_functions_per_deployment`).
 *
 * Regrouper plusieurs handlers derrière une seule fonction est donc la seule
 * voie qui conserve toutes les fonctionnalités sans changer de plan. Ce module
 * fait ce regroupement une seule fois, pour deux familles de routes.
 *
 * COMMENT LA ROUTE EST IDENTIFIÉE
 * -------------------------------
 * `vercel.json` envoie plusieurs URL publiques vers la même fonction, et une
 * transformation `request.path` réécrit le chemin que la fonction lit — sans
 * changer l'URL vue par le client. Le dispatcher lit donc `request.url`, qui
 * porte le chemin D'ORIGINE, et non un en-tête que le client pourrait forger.
 *
 * Aucun secret, aucune décision d'autorisation ne vit ici : chaque handler
 * reçoit la requête intacte et applique ses propres contrôles, exactement comme
 * lorsqu'il était une fonction à part entière. Ce module ne fait que choisir.
 */

export type DispatcherRequest = {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
};

export type DispatcherResponse = {
  status: (code: number) => DispatcherResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
  end?: (body?: string) => void;
};

export type RouteHandler = (
  request: DispatcherRequest,
  response: DispatcherResponse,
) => void | Promise<void>;

/**
 * Extrait le nom de route du chemin, sans query string ni slash final.
 *
 * `request.url` est ce que la plateforme remet à la fonction. Selon le runtime
 * il s'agit d'un chemin absolu (`/api/image-status`) ou d'une URL complète ;
 * les deux formes sont acceptées, avec ou sans le préfixe `api/`, avec ou sans
 * slash final.
 */
export function routeNameFromUrl(url: string | undefined): string | null {
  if (typeof url !== "string" || url.length === 0) return null;

  // URL complète éventuelle : on ne garde que le chemin.
  const withoutOrigin = url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, "");
  const path = withoutOrigin.split("?")[0].split("#")[0];

  // `/api/image-status` et `image-status` désignent la même route : la table
  // des handlers est indexée par nom court, le chemin porte le préfixe.
  const name = path
    .replace(/^\/+/, "")
    .replace(/^api\//, "")
    .replace(/\/+$/, "");

  return name.length > 0 ? name : null;
}

/**
 * Résout la route à servir.
 *
 * `table` associe un nom de fichier (`image-status`) à son handler. Un nom
 * absent de la table répond 404 : une route inconnue ne doit jamais retomber
 * silencieusement sur un handler par défaut.
 */
export function resolveHandler(
  table: Record<string, RouteHandler>,
  request: DispatcherRequest,
): { name: string; handler: RouteHandler } | null {
  const name = routeNameFromUrl(request.url);
  if (!name) return null;

  const handler = table[name];
  if (typeof handler !== "function") return null;

  return { name, handler };
}

/**
 * Fabrique un dispatcher pour une famille de routes.
 *
 * Le 404 nomme la route demandée et la famille qui l'a reçue — utile en
 * recette, et seul moyen de diagnostiquer une panne de `request.path` depuis
 * l'extérieur — mais ne divulgue jamais la liste des routes existantes.
 */
export function createDispatcher(
  table: Record<string, RouteHandler>,
  family: string,
): RouteHandler {
  return async function dispatch(request, response) {
    const resolved = resolveHandler(table, request);

    if (!resolved) {
      const name = routeNameFromUrl(request.url);
      response.setHeader("Cache-Control", "no-store, max-age=0");
      response.status(404).json({
        error: "unknown_route",
        family,
        // Le chemin effectivement reçu, tel que la plateforme l'a remis à la
        // fonction. Sert uniquement au diagnostic : si `request.path` cessait
        // d'être appliqué par Vercel, la réponse dirait « image-gw » au lieu
        // de « image-status », et la cause serait lisible en une requête.
        received: name === null ? null : `/${name}`,
        message: `Route ${family} inconnue${name ? ` : /${name}` : ""}.`,
      });
      return;
    }

    await resolved.handler(request, response);
  };
}
