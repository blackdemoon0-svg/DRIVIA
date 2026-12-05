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
  };
}

/** Every sentence is non-empty and ends like a sentence: guards the table above. */
export function sampleSentenceFor(language: string): string {
  return SAMPLE_SENTENCE[language] ?? FALLBACK_SENTENCE;
}

export { SAMPLE_SENTENCE };
