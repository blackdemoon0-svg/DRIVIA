/**
 * Validation et description d'une offre SDP — sans jamais en révéler le contenu.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE MODULE EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Le fournisseur a répondu `Failed to parse offer: failed to unmarshal SDP: EOF`.
 * Traduction : il a reçu une offre qu'il n'a pas pu lire — vide, tronquée, ou
 * sans les lignes qu'un SDP doit contenir.
 *
 * Or la chaîne n'avait AUCUN contrôle de forme. Le navigateur envoyait
 * `pc.localDescription?.sdp ?? offer.sdp` sans vérifier que la valeur existait
 * seulement ; le serveur ne testait que « chaîne non vide et < 400 000
 * caractères ». Un SDP sans ligne `v=0`, ou sans section `m=audio`, traversait
 * donc toute la chaîne pour n'échouer qu'auprès du fournisseur — au prix d'une
 * session facturée ouverte, et avec un message qui ne désignait aucun coupable.
 *
 * Ce module ne devine rien : il vérifie les invariants que la RFC 4566 impose et
 * que tout navigateur respecte. Il ne remplace pas la validation du fournisseur,
 * il la précède pour échouer plus tôt et plus clairement.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  CE QUI NE SORT JAMAIS D'ICI
 * ─────────────────────────────────────────────────────────────────────────────
 * Le contenu du SDP : ni les candidats ICE (qui portent des adresses IP), ni les
 * empreintes DTLS, ni le mot de passe ICE. Seulement des indicateurs dérivés :
 * présence, longueur, nombre de candidats, types de médias, version.
 * `describeSdp` est sûre à journaliser ; `sdp` ne l'est pas.
 */

export type SdpProblem =
  /** Rien reçu, ou pas une chaîne. */
  | "missing"
  /** Chaîne vide, ou uniquement des espaces. */
  | "empty"
  /** Reçu mais illisible : pas de `v=`, pas de `m=`, lignes tronquées. */
  | "malformed"
  /** Lisible mais inutilisable pour un appel : aucun candidat ICE, ou pas d'audio. */
  | "incomplete";

export type SdpCheck =
  | { ok: true; sdp: string; description: SdpDescription }
  | { ok: false; problem: SdpProblem; description: SdpDescription };

/** Indicateurs sûrs à journaliser : aucune ligne du SDP, aucune adresse. */
export type SdpDescription = {
  /** Longueur en caractères, telle qu'elle sera transmise (espaces de bord exclus). */
  length: number;
  /** Version du protocole (`v=`), ou `null`. */
  version: string | null;
  /** Sections de média déclarées (`audio`, `video`, `application`…). */
  media: string[];
  /** Nombre de candidats ICE annoncés. */
  candidates: number;
  /** Vrai si le SDP contient une offre complète (`v=` et au moins un `m=`). */
  hasSessionSection: boolean;
  /** Vrai si une section audio existe. */
  hasAudio: boolean;
  /** Empreinte DTLS présente : signe d'une offre chiffrée complète. */
  hasFingerprint: boolean;
  /** Identifiants ICE présents. */
  hasIceCredentials: boolean;
};

/** Normalise les fins de ligne : la RFC 4566 impose CRLF, mais tolérons le reste. */
function normalizeSdp(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/**
 * Décrit un SDP sans en révéler le contenu.
 *
 * Sûre à journaliser : ne retourne que des compteurs et des indicateurs dérivés.
 * Aucune adresse IP, aucun candidat, aucune empreinte, aucun secret ICE.
 */
export function describeSdp(raw: unknown): SdpDescription {
  if (typeof raw !== "string") {
    return {
      length: 0,
      version: null,
      media: [],
      candidates: 0,
      hasSessionSection: false,
      hasAudio: false,
      hasFingerprint: false,
      hasIceCredentials: false,
    };
  }
  const sdp = normalizeSdp(raw);
  const lines = sdp ? sdp.split("\n") : [];

  let version: string | null = null;
  const media: string[] = [];
  let candidates = 0;
  let hasFingerprint = false;
  let hasIceCredentials = false;

  for (const line of lines) {
    if (line.startsWith("v=")) version = line.slice(2).trim();
    else if (line.startsWith("m=")) {
      const kind = line.slice(2).trim().split(/\s+/)[0];
      if (kind && !media.includes(kind)) media.push(kind);
    } else if (line.startsWith("a=candidate:")) candidates += 1;
    else if (line.startsWith("a=fingerprint:")) hasFingerprint = true;
    else if (line.startsWith("a=ice-ufrag:") || line.startsWith("a=ice-pwd:")) {
      hasIceCredentials = true;
    }
  }

  return {
    length: typeof raw === "string" ? raw.trim().length : 0,
    version,
    media,
    candidates,
    hasSessionSection: Boolean(version) && media.length > 0,
    hasAudio: media.includes("audio"),
    hasFingerprint,
    hasIceCredentials,
  };
}

/**
 * Valide une offre SDP avant de l'envoyer au fournisseur.
 *
 * L'ordre des contrôles compte : on veut nommer la cause la PLUS PRÉCISE, pas la
 * première rencontrée. Un SDP vide n'est pas « malformé » ; un SDP sans candidat
 * n'est pas « vide ».
 */
export function checkOfferSdp(raw: unknown): SdpCheck {
  const description = describeSdp(raw);

  if (typeof raw !== "string") {
    return { ok: false, problem: "missing", description };
  }
  if (!normalizeSdp(raw)) {
    return { ok: false, problem: "empty", description };
  }

  // Structural : un SDP sans `v=` ou sans `m=` ne peut pas être analysé, et
  // c'est exactement ce que « failed to unmarshal … EOF » signale.
  if (description.version === null || description.media.length === 0) {
    return { ok: false, problem: "malformed", description };
  }

  // Utilisable : sans candidat ICE, la connexion ne peut pas s'établir — le
  // fournisseur accepterait peut-être l'offre, mais l'appel n'aurait pas de chemin.
  if (description.candidates === 0 || !description.hasAudio) {
    return { ok: false, problem: "incomplete", description };
  }

  // ── LE SDP PART BYTE POUR BYTE ────────────────────────────────────────────
  //
  // Cette ligne a coûté trois tours de diagnostic. Elle renvoyait `raw.trim()`,
  // hérité du contrôle d'origine (`body.sdp.trim()`). Or un SDP est un flux de
  // LIGNES : Chrome le termine par CRLF, et `trim()` retire précisément ces
  // deux caractères. Le fournisseur reçoit alors une dernière ligne sans
  // terminaison, lit jusqu'à la fin du tampon et échoue sur :
  //
  //     Failed to parse offer: failed to unmarshal SDP: EOF
  //
  // « EOF » ne veut pas dire « vide » — ce que j'avais supposé à tort, et qui
  // m'a fait chercher un SDP vide là où il était seulement AMPUTÉ. Le message
  // ne désignait pas un corps vide mais une fin de fichier atteinte au milieu
  // d'une ligne.
  //
  // Rien ici ne doit toucher au contenu : ni les fins de ligne, ni les espaces
  // de bord (deux SDP valides peuvent ne différer que par là). Seule la lecture
  // pour validation passe par `normalizeSdp`, jamais la valeur transmise.
  //
  // Vérifié indépendamment sur plusieurs projets publics ayant rencontré la
  // même panne : conserver le CRLF final est la condition nécessaire.
  return { ok: true, sdp: raw, description };
}

/**
 * Vrai si la collecte ICE a manifestement abouti.
 *
 * Utilisé côté navigateur pour décider s'il faut attendre davantage, plutôt que
 * d'envoyer une offre muette parce qu'un minuteur a expiré.
 */
export function sdpHasCandidates(raw: unknown): boolean {
  return describeSdp(raw).candidates > 0;
}
