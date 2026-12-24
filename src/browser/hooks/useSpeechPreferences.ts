import { SPEECH_MODELS, SPEECH_VOICES } from "@/common/constants/speech";
import { SPEECH_MODEL_KEY, SPEECH_VOICE_KEY } from "@/common/constants/storage";
import { usePersistedState } from "./usePersistedState";

function useSpeechChoice<T extends string>(key: string, choices: readonly [T, ...T[]]) {
  const [stored, setStored] = usePersistedState<unknown>(key, choices[0], { listener: true });
  const resolve = (value: unknown) => choices.find((choice) => choice === value) ?? choices[0];
  return [resolve(stored), (value: string) => setStored(resolve(value))] as const;
}

export function useSpeechPreferences() {
  const [model, setModel] = useSpeechChoice(SPEECH_MODEL_KEY, SPEECH_MODELS);
  const [voice, setVoice] = useSpeechChoice(SPEECH_VOICE_KEY, SPEECH_VOICES);
  return { model, setModel, voice, setVoice };
}
