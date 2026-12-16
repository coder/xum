import { useLayoutEffect, useRef, useState, type Ref, type KeyboardEvent } from "react";
import { Volume2, VolumeOff } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/browser/components/Tooltip/Tooltip";
import { useExperimentValue } from "@/browser/hooks/useExperiments";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { useLiveAPI } from "@/browser/contexts/API";
import { useSpeechPreferences } from "@/browser/hooks/useSpeechPreferences";
import { useWorkspaceStoreRaw } from "@/browser/stores/WorkspaceStore";
import { formatKeybind, KEYBINDS, matchesKeybind } from "@/browser/utils/ui/keybinds";
import { LiveSpeech } from "./liveSpeech";

export function useSpeechControl(workspaceId: string | null) {
  const enabled = useExperimentValue(EXPERIMENT_IDS.VOICE_ASSISTANT);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const handleShortcut = (event: KeyboardEvent) => {
    if (!buttonRef.current || !matchesKeybind(event, KEYBINDS.TOGGLE_SPEECH)) return false;
    event.preventDefault();
    if (!event.repeat) buttonRef.current.click();
    return true;
  };
  return { workspaceId: enabled ? workspaceId : null, buttonRef, handleShortcut };
}

export function SpeechButton(props: {
  workspaceId: string;
  buttonRef: Ref<HTMLButtonElement>;
  providerAvailable: boolean;
  micActive: boolean;
  onError: (message: string) => void;
}) {
  const api = useLiveAPI();
  const store = useWorkspaceStoreRaw();
  const { model, voice } = useSpeechPreferences();
  const [speech, setSpeech] = useState<LiveSpeech | null>(null);

  useLayoutEffect(() => {
    if (!speech) return;
    const unsubscribe = store.subscribeToSpeech(props.workspaceId, speech);
    return () => {
      unsubscribe();
      speech.close();
    };
  }, [store, props.workspaceId, speech]);

  const toggle = () => {
    if (speech) {
      setSpeech(null);
      return;
    }
    if (!api) {
      props.onError("Reconnect to Xum to listen.");
      return;
    }
    if (!props.providerAvailable) {
      props.onError("Enable OpenAI and configure an API key in Settings → Providers to listen.");
      return;
    }
    try {
      const session = new LiveSpeech(api, { model, voice }, (message) => {
        setSpeech(null);
        props.onError(message);
      });
      setSpeech(session);
    } catch {
      props.onError("Cannot start audio. Check browser audio permissions and try again.");
    }
  };
  const label = speech ? "Mute spoken replies" : "Listen to spoken replies";
  const Icon = speech ? Volume2 : VolumeOff;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          ref={props.buttonRef}
          aria-label={label}
          aria-pressed={speech != null}
          disabled={props.micActive}
          onClick={toggle}
          className="text-muted hover:text-foreground aria-pressed:text-accent focus-visible:ring-accent inline-flex items-center justify-center rounded p-0.5 focus-visible:ring-1 disabled:opacity-40"
        >
          <Icon className="h-4 w-4" strokeWidth={1.5} />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        {label}{" "}
        <span className="mobile-hide-shortcut-hints">
          ({formatKeybind(KEYBINDS.TOGGLE_SPEECH)})
        </span>
        <br />
        While listening, new assistant text goes to OpenAI for AI-generated speech. Charges may
        apply.
      </TooltipContent>
    </Tooltip>
  );
}
