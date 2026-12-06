/**
 * Reproducteur du HTTP 400 de `POST /v1/live/sessions`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  POURQUOI CE TEST EXISTE
 * ─────────────────────────────────────────────────────────────────────────────
 * Les tests existants ne vérifiaient que la PRÉSENCE des champs attendus
 * (`session.audio.output.voice`, `session.model`, `transport.sdp`). Ils ne
 * pouvaient donc pas voir un champ EN TROP : les deux configs envoyaient des
 * clés empruntées à la Realtime API, que GPT-Live refuse en 400.
 *
 * Ce test inverse la vérification : il n'ajoute pas une assertion de présence de
 * plus, il **refuse toute clé que le schéma documenté ne connaît pas**, comme le
 * fait le serveur. Une config ne peut donc plus passer avec un champ inventé.
 *
 * Schéma de référence : API Live > Create session > Body Parameters >
 * `session: MediaSessionConfig`, et l'énumération `audio.output.voice`.
 *   - `session.audio` : uniquement `output` (WebRTC négocie le format).
 *   - `session` : model, audio, delegation, input, instructions,
 *     safety_identifier, store, triggers, idle_timeout_s, wake_policy, client.
 *   - `delegation.responses` : model, instructions, max_output_tokens,
 *     parallel_tool_calls, reasoning, service_tier, text, tool_choice, tools.
 *   - `reasoning.effort` : none | minimal | low | medium | high | xhigh.
 *
 * Ce que ce test ne prouve PAS : que le fournisseur accepte la requête. Il
 * prouve que la requête ne contient rien que le schéma documenté ignore — ce qui
 * était exactement le défaut observé.
 */

import assert from "node:assert/strict";

import { buildLiveSessionConfig, buildSessionInput } from "../../api/_liveConfig.ts";
import { buildPreviewSessionConfig } from "../../api/_previewConfig.ts";
import { LIVE_VOICES, resolveVoice } from "../../server/ai/voiceCatalog.ts";

// ── Le schéma, tel que documenté ─────────────────────────────────────────────
const SESSION_KEYS = [
  "model",
  "audio",
  "client",
  "delegation",
  "input",
  "instructions",
  "safety_identifier",
  "store",
  "triggers",
  "idle_timeout_s",
  "wake_policy",
];
const AUDIO_KEYS = ["output"];
const OUTPUT_KEYS = ["voice"];
const DELEGATION_KEYS = ["type", "responses", "decisions", "acknowledgement_delay_ms"];
const RESPONSES_KEYS = [
  "model",
  "instructions",
  "max_output_tokens",
  "parallel_tool_calls",
  "reasoning",
  "service_tier",
  "text",
  "tool_choice",
  "tools",
];
const REASONING_KEYS = ["effort", "summary"];
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];
const VOICES = new Set(
  (
    "alloy ash ballad beacon bossa brise calandria cedar cinder compas coral delta " +
    "destello echo flitz gleam halo harema hornero juni luciernaga marin meridian " +
    "nira noeul nuri pearl quartz ripple sage shida shimmer sillage stone tempo " +
    "verse vesper willow"
  ).split(" "),
);
// Un item d'historique : type "message", rôle autorisé, UNE partie texte typée.
const INPUT_ROLES = ["developer", "user", "assistant"];
const USER_PART_TYPES = ["input_text"];
const ASSISTANT_PART_TYPES = ["text", "output_text"];

let pass = 0;
let fail = 0;
function check(label, condition, detail = "") {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Clés présentes mais absentes du schéma : c'est ce que le serveur refuse. */
function unknownKeys(object, allowed) {
  return Object.keys(object).filter((key) => !allowed.includes(key));
}

/** Le refus du fournisseur, tel qu'il répondrait : 400 + le champ fautif. */
function schemaRejection(config) {
  const problems = [];
  const sessionExtra = unknownKeys(config, SESSION_KEYS);
  if (sessionExtra.length) problems.push(`session: inconnu(s) ${sessionExtra.join(", ")}`);

  if (config.audio) {
    const audioExtra = unknownKeys(config.audio, AUDIO_KEYS);
    if (audioExtra.length) problems.push(`session.audio: inconnu(s) ${audioExtra.join(", ")}`);
    if (config.audio.output) {
      const outExtra = unknownKeys(config.audio.output, OUTPUT_KEYS);
      if (outExtra.length) problems.push(`audio.output: inconnu(s) ${outExtra.join(", ")}`);
      if (!VOICES.has(config.audio.output.voice)) {
        problems.push(`audio.output.voice: "${config.audio.output.voice}" hors énumération`);
      }
    }
  }

  if (config.delegation) {
    const delegExtra = unknownKeys(config.delegation, DELEGATION_KEYS);
    if (delegExtra.length) problems.push(`delegation: inconnu(s) ${delegExtra.join(", ")}`);
    const responses = config.delegation.responses;
    if (responses) {
      const respExtra = unknownKeys(responses, RESPONSES_KEYS);
      if (respExtra.length) problems.push(`delegation.responses: inconnu(s) ${respExtra.join(", ")}`);
      if (responses.reasoning) {
        const reasonExtra = unknownKeys(responses.reasoning, REASONING_KEYS);
        if (reasonExtra.length) problems.push(`reasoning: inconnu(s) ${reasonExtra.join(", ")}`);
        if (!EFFORTS.includes(responses.reasoning.effort)) {
          problems.push(`reasoning.effort: "${responses.reasoning.effort}" hors énumération`);
        }
      }
    }
  }

  for (const [index, item] of (config.input ?? []).entries()) {
    if (item.type !== "message") problems.push(`input[${index}].type: "${item.type}"`);
    if (!INPUT_ROLES.includes(item.role)) problems.push(`input[${index}].role: "${item.role}"`);
    if (!Array.isArray(item.content) || item.content.length !== 1) {
      problems.push(`input[${index}].content: exactement une partie attendue`);
      continue;
    }
    const part = item.content[0];
    const allowed =
      item.role === "assistant" ? ASSISTANT_PART_TYPES : USER_PART_TYPES;
    if (!allowed.includes(part.type)) {
      problems.push(`input[${index}].content[0].type: "${part.type}" (rôle ${item.role})`);
    }
    if (typeof part.text !== "string" || !part.text.trim()) {
      problems.push(`input[${index}].content[0].text: vide`);
    }
  }

  return problems;
}

function ok(label, config) {
  const problems = schemaRejection(config);
  check(label, problems.length === 0, problems.join(" · ") || "aucun champ inconnu");
}

console.log("─── Le 400 observé, reproduit sur l'ANCIENNE config ───");
{
  // La config telle qu'elle était déployée : `audio.input.transcription` est un
  // champ de la Realtime API, absent du schéma GPT-Live.
  const previous = {
    model: "gpt-live-1.1",
    instructions: "…",
    audio: {
      output: { voice: "brise" },
      input: { transcription: { model: "whisper-1" } },
    },
    delegation: {
      type: "responses",
      responses: { model: "gpt-6-luna", instructions: "…", reasoning: { effort: "low" } },
    },
    store: false,
  };
  const problems = schemaRejection(previous);
  check(
    "l'ancienne config est refusée, comme le fit le fournisseur",
    problems.some((p) => p.startsWith("session.audio:")),
    problems.join(" · "),
  );
  check(
    "le champ fautif est nommé précisément",
    problems.some((p) => p === "session.audio: inconnu(s) input"),
  );

  // Et l'aperçu, avec son plafond de jetons emprunté à la Realtime API.
  const previousPreview = {
    model: "gpt-live-1.1",
    instructions: "…",
    audio: { output: { voice: "brise" } },
    max_response_output_tokens: 60,
  };
  const previewProblems = schemaRejection(previousPreview);
  check(
    "l'ancienne config d'aperçu est refusée pour le même motif",
    previewProblems.includes("session: inconnu(s) max_response_output_tokens"),
  );
}

console.log("\n─── La config corrigée passe le schéma ───");
{
  const voice = resolveVoice("brise");
  assert.ok(voice, "la voix brise existe");
  const config = buildLiveSessionConfig(voice);
  ok("session vocale : aucun champ hors schéma", config);
  check("session.model = gpt-live-1.1", config.model === "gpt-live-1.1", config.model);
  check("audio.output.voice = la voix demandée", config.audio.output.voice === "brise");
  check("aucun audio.input envoyé", config.audio.input === undefined);
  check("aucun audio.format envoyé (WebRTC négocie)", config.audio.format === undefined);
  check("délégation Responses active", config.delegation.type === "responses");
  check(
    "modèle de délégation issu du catalogue",
    config.delegation.responses.model === "gpt-6-luna",
    config.delegation.responses.model,
  );
  check("effort de raisonnement valide", EFFORTS.includes(config.delegation.responses.reasoning.effort));
  check("store = false", config.store === false);

  // Délégation alignée sur la configuration de référence GPT-Live.
  check(
    "parallel_tool_calls = false",
    config.delegation.responses.parallel_tool_calls === false,
    String(config.delegation.responses.parallel_tool_calls),
  );
  check(
    "tools contient web_search",
    Array.isArray(config.delegation.responses.tools) &&
      config.delegation.responses.tools.some((t) => t.type === "web_search"),
    JSON.stringify(config.delegation.responses.tools),
  );

  const preview = buildPreviewSessionConfig(voice);
  ok("aperçu : aucun champ hors schéma", preview);
  check("aperçu sans plafond de jetons inventé", preview.max_response_output_tokens === undefined);
  check("aperçu sans délégation", preview.delegation === undefined);
}

console.log("\n─── Historique initial (session.input) ───");
{
  ok("input complet : aucun champ hors schéma", { input: buildSessionInput([]) });
  ok("input avec conversation : idem", {
    input: buildSessionInput([
      { role: "user", content: "Ma voiture fait un bruit." },
      { role: "assistant", content: "Depuis quand ?" },
    ]),
  });
}

console.log("\n─── Toutes les voix du catalogue sont dans l'énumération ───");
{
  const outside = LIVE_VOICES.filter((v) => !VOICES.has(v.id)).map((v) => v.id);
  check(
    `les ${LIVE_VOICES.length} voix sont acceptées par l'API`,
    outside.length === 0,
    outside.length ? `hors énumération : ${outside.join(", ")}` : "aucune hors énumération",
  );

  // Chaque voix produit une config valide : aucune ne casse le schéma.
  const broken = [];
  for (const voice of LIVE_VOICES) {
    if (schemaRejection(buildLiveSessionConfig(voice)).length) broken.push(voice.id);
    if (schemaRejection(buildPreviewSessionConfig(voice)).length) broken.push(`${voice.id} (aperçu)`);
  }
  check("aucune voix ne produit une config refusée", broken.length === 0, broken.join(", "));
}

console.log(
  `\n  ${fail === 0 ? "✅" : "❌"} ${pass}/${pass + fail} — conformité au schéma GPT-Live`,
);
process.exit(fail === 0 ? 0 : 1);
