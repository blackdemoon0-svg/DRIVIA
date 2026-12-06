/**
 * Session configuration for a voice PREVIEW.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY IT IS SEPARATE FROM `_liveConfig`
 * ─────────────────────────────────────────────────────────────────────────────
 * A preview and a conversation must share the same model and the same voice —
 * otherwise the sample would not be the voice the user is choosing. They must
 * NOT share the instructions: a preview is a six-second introduction, and
 * sending the full VEYVRO persona would make the voice recite its first
 * paragraph and stop mid-sentence, which is a poor sample of the voice and a
 * waste of tokens.
 *
 * The instructions below are deliberately short and neutral. They ask for one
 * sentence, in the voice's own language, so the sample exercises the actual
 * phonetics of that voice instead of three adjectives in English.
 */

import { LIVE_MODEL, type LiveVoice } from "../server/ai/voiceCatalog.js";

export type PreviewSessionConfig = {
  model: string;
  instructions: string;
  audio: { output: { voice: string } };
  /**
   * L'amorce de parole : ce qui fait PARLER la session. Une session GPT-Live
   * s'ouvre en écoute — sans ce champ, elle n'émet aucun paquet audio.
   */
  input: PreviewInputMessage[];
  /**
   * No delegation, and NO output-token cap.
   *
   * `max_response_output_tokens` existed only in the Realtime API. The GPT-Live
   * session schema (`MediaSessionConfig`) has no such field: it would be rejected
   * with HTTP 400, which the client shows as "the voice preview could not be
   * played". Brevity is already enforced by the instructions below, which ask for
   * exactly one sentence and then stop.
   */
};

/**
 * One short sentence per documented voice language.
 *
 * Chosen so the sample contains the sounds that actually distinguish the voices
 * — accented vowels, rolled and guttural consonants — and readable enough that a
 * user recognises the language without being told.
 */
const SAMPLE_SENTENCE: Record<string, string> = {
  Français: "Bonjour, je suis la voix que vous venez de choisir.",
  Anglais: "Hello, I am the voice you are about to use.",
  Espagnol: "Hola, soy la voz que acabas de elegir.",
  Portugais: "Olá, sou a voz que acabou de escolher.",
  Allemand: "Hallo, ich bin die Stimme, die Sie gerade ausgewählt haben.",
  Hindi: "नमस्ते, मैं वह आवाज़ हूँ जिसे आपने अभी चुना है।",
  Japonais: "こんにちは、今選んだ声です。",
  Coréen: "안녕하세요, 방금 선택한 목소리입니다.",
};

const FALLBACK_SENTENCE = "Hello, I am the voice you are about to use.";

/**
 * Instructions for a preview session.
 *
 * `voice` is the resolved catalogue entry; its `language` field is the
 * documented regional influence, which is the best hint we have about the
 * phonetics the sample should demonstrate.
 */
export function buildPreviewSessionConfig(voice: LiveVoice): PreviewSessionConfig {
  const sentence = SAMPLE_SENTENCE[voice.language] ?? FALLBACK_SENTENCE;

  return {
    model: LIVE_MODEL,
    instructions: [
      "You are giving a short voice sample. Say exactly the sentence below, once, with natural intonation, then stop.",
      "Do not add words, do not greet, do not ask questions, do not describe yourself.",
      `Sentence: ${sentence}`,
    ].join(" "),
    // One sentence only: the instructions above already stop the model, and the
    // session schema offers no per-response token cap to enforce it here.
    audio: { output: { voice: voice.id } },
    // Sans ce message, la session reste en écoute et n'émet RIEN. C'est la
    // cause du silence, pas la lecture côté navigateur.
    input: buildPreviewInput(voice),
  };
}

/** Every sentence is non-empty and ends like a sentence: guards the table above. */
/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  L'AMORCE DE PAROLE — sans elle, l'aperçu est MUET
 * ─────────────────────────────────────────────────────────────────────────────
 * Une session GPT-Live s'ouvre en ÉCOUTE, pas en parole. C'est écrit dans
 * `_liveConfig.ts` à propos du mode conversation, et c'est exactement ce qui
 * arrivait ici : l'aperçu négociait une piste audio `recvonly`, le fournisseur
 * n'avait aucune raison de parler, aucun paquet n'était émis — et l'interface
 * affichait un chargement puis « aucun son ».
 *
 * Le mode conversation évite ce piège en envoyant un message `developer` dans
 * `session.input` (« A Live session starts listening, not talking: without
 * this, the user opens the microphone and hears silence »). L'aperçu, lui,
 * n'envoyait que `instructions` — qui DÉCRIT la scène sans jamais la déclencher.
 * Un modèle qui écoute n'interprète pas une consigne comme une demande de
 * parler.
 *
 * On envoie donc le même mécanisme, avec un contenu propre à l'aperçu : une
 * seule réplique, celle qu'on veut entendre, puis silence.
 *
 * Forme validée par le mode conversation (`buildGreetingMessage`) : message
 * `developer` à contenu `input_text`. On n'invente aucun champ.
 */
export type PreviewInputMessage = {
  type: "message";
  role: "developer";
  content: Array<{ type: "input_text"; text: string }>;
};

export function buildPreviewInput(voice: LiveVoice): PreviewInputMessage[] {
  const sentence = SAMPLE_SENTENCE[voice.language] ?? FALLBACK_SENTENCE;

  return [
    {
      type: "message",
      role: "developer",
      content: [
        {
          type: "input_text",
          text: [
            "Speak now, without waiting for the user to say anything.",
            "Say exactly this sentence once, with natural intonation, then stop:",
            sentence,
            "Do not add words, do not greet, do not ask questions.",
          ].join(" "),
        },
      ],
    },
  ];
}

export function sampleSentenceFor(language: string): string {
  return SAMPLE_SENTENCE[language] ?? FALLBACK_SENTENCE;
}

export { SAMPLE_SENTENCE };
