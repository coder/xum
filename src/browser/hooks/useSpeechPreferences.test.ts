import { act, renderHook } from "@testing-library/react";
import { expect, test } from "bun:test";
import { SPEECH_MODEL_KEY, SPEECH_VOICE_KEY } from "@/common/constants/storage";
import { installDom } from "../../../tests/ui/dom";
import { useSpeechPreferences } from "./useSpeechPreferences";

test("speech choices recover from malformed storage and survive a remount", () => {
  const restore = installDom();
  try {
    window.localStorage.setItem(SPEECH_MODEL_KEY, JSON.stringify("chat-only-model"));
    window.localStorage.setItem(SPEECH_VOICE_KEY, JSON.stringify(["echo"]));
    const settings = renderHook(useSpeechPreferences);
    expect(settings.result.current).toMatchObject({ model: "gpt-4o-mini-tts", voice: "alloy" });
    act(() => {
      settings.result.current.setModel("tts-1");
      settings.result.current.setVoice("nova");
    });
    settings.unmount();
    const composer = renderHook(useSpeechPreferences);
    expect(composer.result.current).toMatchObject({ model: "tts-1", voice: "nova" });
    composer.unmount();
  } finally {
    restore();
  }
});
