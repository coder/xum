export const SPEECH_MODELS = ["gpt-4o-mini-tts", "tts-1"] as const;
export const SPEECH_VOICES = ["alloy", "nova", "echo"] as const;
export const SPEECH_MAX_CHARS = 400;

export type SpeechModel = (typeof SPEECH_MODELS)[number];
export type SpeechVoice = (typeof SPEECH_VOICES)[number];
