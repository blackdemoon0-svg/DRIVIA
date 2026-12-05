/**
 * Traçage d'une offre SDP à travers les trois étapes de la négociation.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE MODULE EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Le fournisseur a répondu `Failed to parse offer: failed to unmarshal SDP: EOF`
 * — c'est-à-dire : il a reçu un SDP **vide**. Deux correctifs successifs ont
 * été écrits sur des hypothèses, sans jamais pouvoir désigner l'étape où le SDP
 * disparaissait. Ce module existe pour que ce soit mesurable, pas déductible.
 *
 * Un identifiant de requête (`trace`) est fabriqué dans le NAVIGATEUR, transmis
 * dans le corps de la requête, puis attaché à chaque ligne de journal et à
 * chaque réponse d'erreur des trois étapes :
 *
 *   1. navigateur — longueur de `offer.sdp`, de `pc.localDescription.sdp`,
 *      état de collecte ICE ;
 *   2. serveur    — présence, type et longueur du champ reçu ;
 *   3. fournisseur — présence et longueur exacte de `transport.sdp`, juste
 *      avant l'appel.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI NE SORT JAMAIS D'ICI
 * ─────────────────────────────────────────────────────────────────────────────
 * Le contenu du SDP (candidats ICE, empreintes, secrets), les en-têtes
 * d'autorisation et les clés. Uniquement des longueurs, des types, des
 * indicateurs et l'identifiant de trace, qui est un identifiant aléatoire sans
 * rapport avec le compte.
 */

/** Identifiant de traçage : court, aléatoire, sans aucune donnée personnelle. */
export type TraceId = string;

const TRACE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Fabrique un identifiant de traçage côté navigateur.
 *
 * `crypto.randomUUID()` n'existe pas partout (contextes non sécurisés, anciens
 * WebViews) : on retombe alors sur `getRandomValues`, puis sur un tirage
 * simple. Un identifiant de traçage ne doit jamais faire échouer une session.
 */
export function createTraceId(): TraceId {
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj?.randomUUID) return `v-${cryptoObj.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (cryptoObj?.getRandomValues) {
      const bytes = new Uint8Array(8);
      cryptoObj.getRandomValues(bytes);
      return `v-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    }
  } catch {
    /* on retombe sur le tirage ci-dessous */
  }
  return `v-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Valide un identifiant reçu du client.
 *
 * Le client est non fiable : cet identifiant finit dans des journaux. On refuse
 * tout ce qui n'est pas un jeton court et sûr, et on en fabrique un au besoin —
 * la trace doit exister même si le client n'en a pas envoyé.
 */
export function normalizeTraceId(raw: unknown): TraceId {
  return typeof raw === "string" && TRACE_PATTERN.test(raw) ? raw : createTraceId();
}

/** Ce que l'on sait d'un SDP à une étape donnée — jamais son contenu. */
export type SdpProbe = {
  /** `true` seulement si la valeur est une chaîne non vide après nettoyage. */
  present: boolean;
  /** `typeof` la valeur reçue : `string`, `undefined`, `object`… */
  type: string;
  /** Longueur en caractères, telle que transmise. `0` si absente. */
  length: number;
};

/** Décrit une valeur SDP sans en révéler le contenu. */
export function probeSdp(value: unknown): SdpProbe {
  if (typeof value !== "string") {
    return { present: false, type: value === null ? "null" : typeof value, length: 0 };
  }
  // La longueur mesurée est celle des octets RÉELLEMENT transmis, terminaison
  // comprise. Rapporter la longueur rognée masquerait justement la perte du
  // CRLF final — la cause de `unmarshal SDP: EOF`.
  return { present: value.trim().length > 0, type: "string", length: value.length };
}

/** Une étape de la négociation. Ce sont les seules valeurs possibles. */
export type VoiceStage = "browser" | "api" | "provider";

/**
 * Étape où le SDP a disparu, ou `null` s'il est intact.
 *
 * Un SDP qui arrive vide au fournisseur n'a pas disparu « au fournisseur » : il
 * y est arrivé vide. La cause est donc en amont, et c'est l'étape amont qu'il
 * faut regarder. Cette fonction nomme la PREMIÈRE étape où l'offre est déjà
 * vide — c'est là que la correction doit porter.
 */
export function firstEmptyStage(stages: Array<{ stage: VoiceStage; probe: SdpProbe }>): VoiceStage | null {
  for (const { stage, probe } of stages) {
    if (!probe.present) return stage;
  }
  return null;
}

/**
 * Ligne de journal, sûre par construction : que des longueurs et des noms
 * d'étape, jamais une valeur. Sert aux journaux Vercel et à la réponse d'erreur.
 */
export function traceLine(
  trace: TraceId,
  stage: VoiceStage,
  fields: Partial<SdpProbe> & { detail?: string },
): string {
  const parts = [`voice_trace=${trace}`, `stage=${stage}`];
  if (fields.present !== undefined) parts.push(`present=${fields.present ? 1 : 0}`);
  if (fields.type !== undefined) parts.push(`type=${fields.type}`);
  if (fields.length !== undefined) parts.push(`length=${fields.length}`);
  if (fields.detail) parts.push(`detail=${fields.detail}`);
  return parts.join(" ");
}
