import { isIosStandaloneWebApp } from "@/browser/utils/env";

export const APP_VIEWPORT_HEIGHT_PROPERTY = "--app-viewport-height";

/** Pinch zoom. The page cannot zoom out below 1, yet iOS has reported about 0.4 with no zoom. */
function readZoom(viewport: VisualViewport): number {
  return Math.max(viewport.scale, 1);
}

const NO_KEYBOARD_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** Whether the focused element is a field iOS opens the software keyboard for. */
function canShowKeyboard(element: Element | null): boolean {
  if (element instanceof window.HTMLTextAreaElement) return !element.readOnly && !element.disabled;
  if (element instanceof window.HTMLInputElement) {
    return !element.readOnly && !element.disabled && !NO_KEYBOARD_INPUT_TYPES.has(element.type);
  }
  return element instanceof window.HTMLElement && element.isContentEditable;
}

/**
 * The visual viewport's height in its own units, or a stand-in when iOS reports a wrong one. On
 * the iPhone Duo iOS has reported -33554432 after a fold until the app restarted, and kept reporting
 * 273 of 669pt after it was unfolded while the app was in the background. Only
 * the software keyboard makes the visible area shorter than the layout viewport, and it shows only
 * for a focused text field, so a shorter height without one is wrong.
 */
function correctVisualViewportHeight(reported: number, zoom: number): number {
  const keyboardMayShow = canShowKeyboard(document.activeElement);
  if (reported > 0 && (keyboardMayShow || reported * zoom + 1 >= window.innerHeight)) {
    return reported;
  }
  return window.innerHeight / zoom;
}

function syncViewportHeight(floor: HTMLElement): void {
  const viewport = window.visualViewport;
  // The software keyboard resizes only the visual viewport: iOS fires no window resize when it
  // opens or closes. A height read from innerHeight on a resize while it was up stuck, and left a
  // blank band under the shell after it closed. Height times zoom ignores pinch zoom.
  let height = window.innerHeight;
  if (viewport != null) {
    // Reads the corrected height even when installVisualViewportHeightFix could not install.
    const prototype = Object.getPrototypeOf(viewport) as object;
    const reported = Reflect.get(prototype, "height", viewport) as number;
    const zoom = readZoom(viewport);
    height = Math.round(correctVisualViewportHeight(reported, zoom) * zoom);
  }
  document.documentElement.style.setProperty(APP_VIEWPORT_HEIGHT_PROPERTY, `${height}px`);
  // Above the keyboard the floor would only give iOS room to scroll the shell away.
  floor.style.display = height + 1 < window.innerHeight ? "none" : "";
  // To reveal the focused field over the keyboard iOS scrolls the window, which moved the whole
  // shell up and hid the header. The shell now fits above the keyboard, so undo that scroll
  // (unless pinch zoomed in, where scrolling is the user's pan).
  if (window.scrollY !== 0 && (viewport == null || viewport.scale <= 1)) {
    window.scrollTo(0, 0);
  }
}

/**
 * Floating UI sizes every popper's collision viewport from the visual viewport's height, so a wrong
 * one (see correctVisualViewportHeight) opened poppers pinned to the top of the screen.
 */
function installVisualViewportHeightFix(): () => void {
  const viewport = window.visualViewport;
  if (viewport == null) return () => undefined;
  const prototype = Object.getPrototypeOf(viewport) as object;
  if (typeof Object.getOwnPropertyDescriptor(prototype, "height")?.get !== "function") {
    return () => undefined;
  }
  try {
    Object.defineProperty(viewport, "height", {
      configurable: true,
      get: () =>
        correctVisualViewportHeight(
          Reflect.get(prototype, "height", viewport) as number,
          readZoom(viewport)
        ),
    });
  } catch (error) {
    // main.tsx calls this before React mounts, and startup must never fail on it.
    console.error("Viewport height sync: could not correct the visual viewport height", error);
    return () => undefined;
  }
  return () => {
    Reflect.deleteProperty(viewport, "height");
  };
}

/**
 * Calls the callback when the layout viewport's size actually changes: a fixed box spanning the
 * viewport resizes once the new layout exists. A display change can settle its real layout a few
 * frames after its last resize event with no event of its own, so an event-time re-read misses it
 * and this catches the settle. The keyboard does not resize the box while a pinned viewport height
 * holds the layout, and callers re-read nothing but their own state on a fire.
 *
 * Returns a remover that disconnects the observer and drops the box. Startup must never fail on
 * the probe: with no ResizeObserver, or when observing throws, it removes the box and returns a
 * remover that only does that cleanup, after one console.error.
 */
export function observeLayoutViewportSize(callback: () => void, label: string): () => void {
  const box = document.createElement("div");
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = "position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1";
  let observer: ResizeObserver | undefined;
  try {
    document.body.appendChild(box);
    if (typeof window.ResizeObserver === "function") {
      observer = new window.ResizeObserver(callback);
      observer.observe(box);
    }
  } catch (error) {
    console.error(`${label}: could not observe the viewport`, error);
    observer?.disconnect();
    box.remove();
  }
  return () => {
    observer?.disconnect();
    box.remove();
  };
}

/**
 * Keeps the document as tall as the web view. iOS grows a web app's viewport only as far as the
 * document reaches, and the shell is sized from that viewport, so the two can lock each other at
 * a smaller height. The unfolded iPhone Duo did this on each trip to the background: iOS lays the
 * page out at its other display sizes for the app switcher, the viewport comes back at 596 of 669pt,
 * the shell followed, and the bottom of the app stayed cut off until a fold. `100lvh` stays the web
 * view's full height through that, and a document that reaches it brings the viewport back.
 */
function createDocumentHeightFloor(): HTMLElement {
  const floor = document.createElement("div");
  floor.setAttribute("aria-hidden", "true");
  floor.style.cssText =
    "position:absolute;top:0;left:0;width:1px;height:100lvh;visibility:hidden;pointer-events:none";
  document.documentElement.appendChild(floor);
  return floor;
}

/**
 * Size the app shell from the visual viewport on iOS home-screen web apps, where iOS 26 can
 * resolve 100dvh as if a browser toolbar were still present and leave a blank band under
 * the footer, and the keyboard resizes nothing else. Other environments keep the CSS dvh
 * fallback.
 */
export function installViewportHeightSync(): () => void {
  if (!isIosStandaloneWebApp()) {
    return () => undefined;
  }

  const removeVisualViewportHeightFix = installVisualViewportHeightFix();
  const floor = createDocumentHeightFloor();
  const sync = () => syncViewportHeight(floor);
  sync();
  window.addEventListener("resize", sync);
  window.visualViewport?.addEventListener("resize", sync);
  window.visualViewport?.addEventListener("scroll", sync);
  // A wrong visual viewport height is ignored only while no text field has focus, and blurring one
  // in that state changes no size, so focus changes re-read it.
  document.addEventListener("focusin", sync);
  document.addEventListener("focusout", sync);

  // Turning an iPad from landscape to portrait can fire resize while innerHeight still holds the
  // landscape height, and no later resize follows, so the app kept filling only the old height.
  // Folding the iPhone Duo does the same once iosCoverColumn.ts has taken the cover display's
  // column back, and its height arrives about three frames later, so a next-frame re-read misses
  // it. observeLayoutViewportSize syncs again once the new layout exists.
  const removeLayoutObserver = observeLayoutViewportSize(sync, "Viewport height sync");

  return () => {
    window.removeEventListener("resize", sync);
    window.visualViewport?.removeEventListener("resize", sync);
    window.visualViewport?.removeEventListener("scroll", sync);
    document.removeEventListener("focusin", sync);
    document.removeEventListener("focusout", sync);
    removeLayoutObserver();
    floor.remove();
    document.documentElement.style.removeProperty(APP_VIEWPORT_HEIGHT_PROPERTY);
    removeVisualViewportHeightFix();
  };
}

/**
 * iOS WebKit zooms the page when a text field below 16px gets focus. `maximum-scale=1` stops that
 * focus zoom, and iOS 10+ ignores it for pinch zoom, so users can still enlarge text (WCAG 1.4.4).
 * Android honors `maximum-scale` and would lose pinch zoom, so index.html leaves it out (#5972) and
 * only iOS gets it here. The earlier fix forced text fields to 16px on phones instead, which made
 * the composer larger than the 14px transcript and unlike desktop.
 * `-webkit-touch-callout` is supported only by iOS WebKit (same probe as the `ios-standalone` variant).
 */
export function installIosFocusZoomGuard(): void {
  // jsdom (tests/ui) has no global CSS.
  if (typeof CSS === "undefined" || !CSS.supports("-webkit-touch-callout", "none")) return;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta == null || /maximum-scale/i.test(meta.content)) return;
  meta.content = `${meta.content}, maximum-scale=1`;
}

/**
 * On the unfolded iPhone Duo, iOS 27.2 shrinks a home-screen web app by 82pt (the inner display's
 * portrait status bar) when it comes back from the background, and only a fold cycle restores it.
 * A black-translucent web clip keeps the full size there. Its status bar is a side column on the
 * cover display and the landscape inner display, so the header blur that keeps the style out of
 * index.html elsewhere (#5656) did not show on either. iOS reads the style once, when the user adds
 * the page to the Home Screen. The Duo reports a 466x678 screen on both displays.
 */
export function installIphoneDuoStatusBarStyle(): void {
  // iOS reports the portrait size in either orientation.
  if (window.screen.width !== 466 || window.screen.height !== 678) return;
  const meta = document.createElement("meta");
  meta.name = "apple-mobile-web-app-status-bar-style";
  meta.content = "black-translucent";
  document.head.appendChild(meta);
}
