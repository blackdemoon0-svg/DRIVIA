/**
 * Plan quotas — the single source of truth shared by the server and the
 * interface.
 *
 * This module is deliberately free of Node built-ins and of any import from
 * `server/`: the pricing page renders these numbers in the browser, and the chat
 * handler enforces them on the server. Keeping one table is what stops the page
 * from promising something the server refuses.
 *
 * The figures mirror the public catalogue in `src/lib/paddleCore.ts`:
 * - Découverte: "Analyse d'un devis" (one), no photo or PDF capability;
 * - Plus: "Devis et factures de garage illimités" and "Analyse de photos et de PDF";
 * - Pro: everything in Plus, with a larger allowance.
 *
 * `scripts/plan-limits.test.mjs` asserts the two sides against each other, so a
 * change on either side fails the build instead of shipping a contradiction.
 */

export type PlanId = "decouverte" | "plus" | "pro";

export type PlanLimits = {
  /** Messages per UTC day. `null` means unlimited. */
  messagesPerDay: number | null;
  /** Garage-quote analyses per UTC day. `null` means unlimited. */
  quoteAnalysesPerDay: number | null;
  /**
   * Whether photos and PDFs may be attached *outside* a garage-quote analysis.
   *
   * A garage-quote analysis is a separate right: Découverte may attach the
   * document it is entitled to analyse once a day, but gets no general
   * photo/PDF capability.
   */
  attachments: boolean;
  /**
   * Whether a garage-quote analysis — document attached — is available at all.
   * True on every plan: it is a catalogue promise on Découverte too.
   */
  quoteAnalysis: boolean;
  /** Requests allowed in a rolling minute, per account. */
  requestsPerMinute: number;
  /**
   * Voice Live minutes per UTC day. `0` means the feature is not part of the
   * plan at all: the route refuses it before contacting the provider.
   *
   * **Every plan has an allowance, including Découverte.** Voice Live is part of
   * the offer, not a paid privilege: the plan decides HOW LONG you may speak, it
   * no longer decides WHETHER you may. A free account is therefore never refused
   * on its plan name — only on the allowance it has left.
   *
   * The floor is not zero and cannot be: the reservation guard in
   * `voice_reserve` refuses anything under `VOICE_MIN_RESERVATION_SECONDS`
   * (60 s), so an allowance below one minute would leave the account blocked
   * even with a positive number. One minute is the smallest value that actually
   * opens a session.
   *
   * Minutes, not sessions: a Live session is billed by duration (0.05 $/min
   * active), so the allowance has to be expressed in the same unit as the cost.
   */
  voiceMinutesPerDay: number;
};

/**
 * Validated quotas. Changing a number here changes both the enforcement and the
 * wording shown on the pricing page.
 */
export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  decouverte: {
    messagesPerDay: 15,
    quoteAnalysesPerDay: 1,
    // No general photo/PDF capability, but the daily garage-quote analysis
    // (which needs its document) is part of the offer.
    attachments: false,
    quoteAnalysis: true,
    requestsPerMinute: 10,
    // Voice is open to the free plan too. 10 minutes is exactly the Plus
    // allowance: the plan still limits the duration, it no longer denies the
    // feature. Everything else on this row is untouched — the free plan keeps
    // its 15 messages, its 1 quote analysis and its 10 requests/minute.
    voiceMinutesPerDay: 10,
  },
  plus: {
    messagesPerDay: 200,
    quoteAnalysesPerDay: null,
    attachments: true,
    quoteAnalysis: true,
    requestsPerMinute: 20,
    voiceMinutesPerDay: 10,
  },
  pro: {
    messagesPerDay: 600,
    quoteAnalysesPerDay: null,
    attachments: true,
    quoteAnalysis: true,
    requestsPerMinute: 30,
    voiceMinutesPerDay: 30,
  },
};

/** Unknown plans get the most restrictive row, never a paid one. */
export function limitsFor(plan: string): PlanLimits {
  return PLAN_LIMITS[plan as PlanId] ?? PLAN_LIMITS.decouverte;
}

/**
 * Short factual sentence describing a plan's allowance, for the pricing page.
 *
 * Wording is generated from the table above so the page cannot drift from what
 * the server enforces. `null` values are rendered as "illimitées".
 */
export function describeLimits(plan: PlanId): string {
  const limits = limitsFor(plan);
  const parts: string[] = [];

  if (limits.messagesPerDay === null) {
    parts.push("Messages illimités");
  } else {
    parts.push(`${limits.messagesPerDay} messages par jour`);
  }

  if (limits.quoteAnalysesPerDay === null) {
    parts.push("analyses de devis illimitées");
  } else {
    parts.push(
      limits.quoteAnalysesPerDay === 1
        ? "1 analyse de devis par jour"
        : `${limits.quoteAnalysesPerDay} analyses de devis par jour`,
    );
  }

  if (limits.attachments) parts.push("photos et PDF acceptés");
  else if (limits.quoteAnalysis) parts.push("document joint uniquement pour l'analyse de devis");
  else parts.push("sans pièce jointe");

  return `${parts.join(", ")}.`;
}
