/**
 * GET /api/image-readiness — « ce déploiement peut-il générer une image ? »
 *
 * Répond aux questions qu'on ne peut pas poser autrement : une variable
 * ajoutée dans Vercel n'atteint qu'un NOUVEAU déploiement, et le tableau de
 * bord ne dit pas si la fonction qui sert réellement le trafic l'a reçue.
 *
 * Ce que cette route ne fait JAMAIS :
 *  - renvoyer une valeur, un préfixe, un suffixe ou un hachage de clé :
 *    seulement sa présence et sa longueur, comme /api/voice-readiness ;
 *  - appeler le fournisseur : elle ne coûte rien et ne peut pas générer ;
 *  - écrire quoi que ce soit.
 *
 * `/api/voice-readiness` reste la référence pour le chat et la voix ; cette
 * route-ci ne les mentionne même pas, ce qui rend visible qu'elles sont
 * indépendantes.
 */

import { readAccessEnv } from "../server/access.js";
import { readImageConfig, presenceOnly, IMAGE_ENV_KEYS } from "../server/image/config.js";
import { MODEL_DEFAULT, MODEL_DETAIL } from "../server/image/catalog.js";

type ApiRequest = { method?: string };
type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store, max-age=0");

  if (request.method && request.method !== "GET" && request.method !== "HEAD") {
    response.status(405).json({ error: "only_get_supported" });
    return;
  }

  const imageKey = presenceOnly([IMAGE_ENV_KEYS.apiKey]);
  const config = readImageConfig();
  const env = readAccessEnv();

  // Les deux clés sont décrites côte à côte, sans jamais être lues ensemble :
  // la clé du chat n'est ici qu'un constat de présence, pour montrer qu'elle
  // est intacte et que la génération ne l'utilise pas.
  const chatKey = presenceOnly(["VEYVRO_AI_API_KEY", "VEYDRIVO_AI_API_KEY", "DRIVIA_AI_API_KEY"]);

  const migrationUnknown = !env;
  let migrationState: "unknown" | "applied" | "missing" = "unknown";

  if (env) {
    try {
      const probe = await fetch(
        `${env.url}/rest/v1/image_jobs?select=id&limit=0`,
        {
          headers: {
            apikey: env.serviceRoleKey,
            Authorization: `Bearer ${env.serviceRoleKey}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(8000),
        },
      );
      migrationState = probe.ok ? "applied" : probe.status === 404 ? "missing" : "unknown";
    } catch {
      migrationState = "unknown";
    }
  }

  let bucketState: "unknown" | "present" | "missing" = "unknown";
  if (env) {
    try {
      const probe = await fetch(`${env.url}/storage/v1/bucket`, {
        headers: {
          apikey: env.serviceRoleKey,
          Authorization: `Bearer ${env.serviceRoleKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (probe.ok) {
        const buckets = (await probe.json().catch(() => [])) as Array<{ id?: string }>;
        bucketState = buckets.some((entry) => entry.id === (config?.bucket ?? "generated-images"))
          ? "present"
          : "missing";
      }
    } catch {
      bucketState = "unknown";
    }
  }

  const ready =
    imageKey.present && Boolean(config?.model) && migrationState !== "missing" && Boolean(env);

  response.status(200).json({
    deployment: {
      environment: process.env.VERCEL_ENV ?? null,
      commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
      region: process.env.VERCEL_REGION ?? null,
    },
    images: {
      // Présence et longueur seulement. Jamais la valeur.
      apiKey: { present: imageKey.present, name: imageKey.name, length: imageKey.length },
      model: config?.model ?? null,
      modelDetail: config?.modelDetail ?? null,
      models: { default: MODEL_DEFAULT, detail: MODEL_DETAIL },
      quality: config?.quality ?? null,
      budget: config ? { dailyUsd: config.dailyUsd, monthlyUsd: config.monthlyUsd } : null,
      bucket: config?.bucket ?? "generated-images",
      bucketState,
      migration: migrationState,
      ready,
      missing: [
        ...(imageKey.present ? [] : [IMAGE_ENV_KEYS.apiKey]),
        ...(config?.model ? [] : [IMAGE_ENV_KEYS.model]),
        ...(migrationState === "missing" ? ["migration 20261208120000_image_generation.sql"] : []),
        ...(migrationUnknown ? ["SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY"] : []),
      ],
    },
    // Constat séparé : la clé du chat et de la voix n'est PAS utilisée par
    // les images. Les deux lignes doivent rester indépendantes.
    chatAndVoice: {
      apiKey: { present: chatKey.present, name: chatKey.name, length: chatKey.length },
      usedByImages: false,
    },
  });
}
