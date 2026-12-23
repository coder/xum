import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { expect, jest, test } from "bun:test";
import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import { APIProvider } from "@/browser/contexts/API";
import { createTestApiClient } from "@/browser/testUtils";
import { installDom } from "../../../../tests/ui/dom";
import { SpeechButton } from "./SpeechButton";

test("a denied audio start releases Listen for retry and leaving the chat closes playback", async () => {
  const restore = installDom();
  const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  const firstStart = Promise.withResolvers<void>();
  const onError = jest.fn();
  const close = jest.fn(() => Promise.resolve());
  let starts = 0;
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    value: class {
      resume() {
        return ++starts === 1 ? firstStart.promise : Promise.resolve();
      }
      close = close;
    },
  });
  try {
    const view = render(
      <APIProvider client={createTestApiClient()} skipAppConfigStore>
        <TooltipProvider>
          <SpeechButton
            workspaceId="w"
            buttonRef={null}
            providerAvailable
            micActive={false}
            onError={onError}
          />
        </TooltipProvider>
      </APIProvider>
    );
    const button = view.getByRole("button");
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    await act(() => {
      firstStart.reject(new Error("Playback blocked"));
      return firstStart.promise.catch(() => undefined);
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(close).toHaveBeenCalledTimes(1);

    fireEvent.click(button);
    expect(starts).toBe(2);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    view.unmount();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
    if (original) Object.defineProperty(globalThis, "AudioContext", original);
    else Reflect.deleteProperty(globalThis, "AudioContext");
    restore();
  }
});
