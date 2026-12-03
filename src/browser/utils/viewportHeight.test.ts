import "../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { installDom } from "../../../tests/ui/dom";
import {
  APP_VIEWPORT_HEIGHT_PROPERTY,
  installIosFocusZoomGuard,
  installIphoneDuoStatusBarStyle,
  installViewportHeightSync,
} from "./viewportHeight";

function setStandalone(value: boolean | undefined) {
  Object.defineProperty(globalThis.navigator, "standalone", {
    configurable: true,
    get: () => value,
  });
}

function setInnerHeight(value: number) {
  Object.defineProperty(globalThis.window, "innerHeight", {
    configurable: true,
    get: () => value,
  });
}

/**
 * A stand-in visual viewport; iOS resizes it, and not the window, for the software keyboard. Like
 * the real one, its height is a getter on the prototype; `nativeHeight` sets what that returns.
 */
function installVisualViewport(height: number, scale = 1) {
  class StubVisualViewport extends window.EventTarget {
    nativeHeight = height;
    scale = scale;
    get height(): number {
      return this.nativeHeight;
    }
  }
  const viewport = new StubVisualViewport();
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  return viewport;
}

/** The software keyboard shows only for a focused text field. */
function focusTextField(): HTMLTextAreaElement {
  const field = document.createElement("textarea");
  document.body.appendChild(field);
  field.focus();
  return field;
}

/** The only element the sync adds to <html> itself (its layout probe goes in <body>). */
function documentHeightFloor(): HTMLElement | undefined {
  return (
    document.documentElement.querySelector<HTMLElement>(':scope > [aria-hidden="true"]') ??
    undefined
  );
}

function appViewportHeight(): string {
  return document.documentElement.style.getPropertyValue(APP_VIEWPORT_HEIGHT_PROPERTY);
}

function withResizeObserver(value: unknown, run: () => void) {
  const originalResizeObserver = window.ResizeObserver;
  Object.defineProperty(window, "ResizeObserver", { configurable: true, value });
  try {
    run();
  } finally {
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: originalResizeObserver,
    });
  }
}

describe("iOS standalone viewport", () => {
  let cleanupDom: (() => void) | null = null;
  let cleanupSync: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    cleanupSync?.();
    cleanupSync = null;
    cleanupDom?.();
    cleanupDom = null;
  });

  test("uses the native status-bar layout for new installs", async () => {
    const html = await readFile(path.join(process.cwd(), "index.html"), "utf8");
    const page = new window.DOMParser().parseFromString(html, "text/html");
    const statusBarStyle = page
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.getAttribute("content");

    expect(statusBarStyle ?? "default").toBe("default");
  });

  // WCAG 1.4.4 (#5972): users must be able to pinch-zoom the app. Lighthouse's meta-viewport audit
  // fails `user-scalable=no` and any `maximum-scale` below 5.
  test("lets users zoom the page", async () => {
    const html = await readFile(path.join(process.cwd(), "index.html"), "utf8");
    const page = new window.DOMParser().parseFromString(html, "text/html");
    const content = page.querySelector('meta[name="viewport"]')?.getAttribute("content");
    if (content == null) throw new Error("index.html has no viewport meta");

    const tokens = new Map(
      content.split(",").map((token) => {
        const [key, value = ""] = token.split("=").map((part) => part.trim().toLowerCase());
        return [key, value] as const;
      })
    );
    const userScalable = tokens.get("user-scalable");
    expect(userScalable === "no" || userScalable === "0").toBe(false);
    const maximumScale = tokens.get("maximum-scale");
    if (maximumScale !== undefined) expect(Number(maximumScale)).toBeGreaterThanOrEqual(5);
  });

  test("leaves the CSS dvh fallback in place outside iOS standalone", () => {
    setStandalone(undefined);
    setInnerHeight(700);

    cleanupSync = installViewportHeightSync();
    window.dispatchEvent(new window.Event("resize"));

    expect(appViewportHeight()).toBe("");
  });

  test("tracks innerHeight on iOS standalone and clears it on cleanup", () => {
    setStandalone(true);
    setInnerHeight(852);

    cleanupSync = installViewportHeightSync();
    expect(appViewportHeight()).toBe("852px");

    setInnerHeight(500);
    window.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("500px");

    cleanupSync();
    cleanupSync = null;
    expect(appViewportHeight()).toBe("");

    setInnerHeight(852);
    window.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("");
  });

  test("follows the keyboard, which resizes only the visual viewport", () => {
    setStandalone(true);
    setInnerHeight(657);
    const viewport = installVisualViewport(657);
    cleanupSync = installViewportHeightSync();
    focusTextField();

    viewport.nativeHeight = 324;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("324px");

    viewport.nativeHeight = 657;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("657px");
  });

  test("replaces the bogus visual viewport height iOS reports after the Duo folds", () => {
    setStandalone(true);
    setInnerHeight(678);
    const viewport = installVisualViewport(678);
    cleanupSync = installViewportHeightSync();
    expect(window.visualViewport?.height).toBe(678);

    focusTextField();
    viewport.nativeHeight = 324;
    expect(window.visualViewport?.height).toBe(324);

    viewport.nativeHeight = -33554432;
    expect(window.visualViewport?.height).toBe(678);
    viewport.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("678px");

    cleanupSync();
    cleanupSync = null;
    expect(window.visualViewport?.height).toBe(-33554432);
  });

  test("leaves the visual viewport height alone outside iOS standalone", () => {
    setStandalone(undefined);
    setInnerHeight(678);
    installVisualViewport(-33554432);
    cleanupSync = installViewportHeightSync();

    expect(window.visualViewport?.height).toBe(-33554432);
  });

  test("still syncs the height when the visual viewport height cannot be corrected", () => {
    setStandalone(true);
    setInnerHeight(678);
    const viewport = Object.preventExtensions(installVisualViewport(678));
    const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      cleanupSync = installViewportHeightSync();

      expect(consoleError).toHaveBeenCalledTimes(1);
      const field = focusTextField();
      viewport.nativeHeight = 324;
      viewport.dispatchEvent(new window.Event("resize"));
      expect(appViewportHeight()).toBe("324px");

      field.blur();
      expect(appViewportHeight()).toBe("678px");

      viewport.nativeHeight = -33554432;
      viewport.dispatchEvent(new window.Event("resize"));
      expect(appViewportHeight()).toBe("678px");
    } finally {
      consoleError.mockRestore();
    }
  });

  // Unfolding the Duo while the app was in the background left iOS reporting 273 of 669pt.
  test("ignores a short visual viewport height while no text field has focus", () => {
    setStandalone(true);
    setInnerHeight(669);
    const viewport = installVisualViewport(669);
    cleanupSync = installViewportHeightSync();

    viewport.nativeHeight = 273;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(appViewportHeight()).toBe("669px");
    expect(window.visualViewport?.height).toBe(669);

    const field = focusTextField();
    expect(appViewportHeight()).toBe("273px");

    field.blur();
    expect(appViewportHeight()).toBe("669px");
  });

  test("ignores a short visual viewport height while a field that opens no keyboard has focus", () => {
    setStandalone(true);
    setInnerHeight(669);
    const viewport = installVisualViewport(669);
    cleanupSync = installViewportHeightSync();

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const readOnly = document.createElement("textarea");
    readOnly.readOnly = true;
    for (const field of [checkbox, readOnly]) {
      document.body.appendChild(field);
      field.focus();
      viewport.nativeHeight = 273;
      viewport.dispatchEvent(new window.Event("resize"));
      expect(appViewportHeight()).toBe("669px");
    }
  });

  test("ignores a zoom below 1, which the page cannot have", () => {
    setStandalone(true);
    setInnerHeight(678);
    const viewport = installVisualViewport(678);
    cleanupSync = installViewportHeightSync();

    viewport.scale = 0.4017;
    viewport.dispatchEvent(new window.Event("resize"));

    expect(appViewportHeight()).toBe("678px");
    expect(window.visualViewport?.height).toBe(678);
  });

  // The viewport only grows as far as the document reaches, so a shell sized from a shrunken
  // viewport kept it shrunken (the unfolded Duo after a trip to the background).
  test("keeps the document as tall as the web view, except above the keyboard", () => {
    setStandalone(true);
    setInnerHeight(669);
    const viewport = installVisualViewport(669);
    cleanupSync = installViewportHeightSync();
    expect(documentHeightFloor()?.style.display).toBe("");

    focusTextField();
    viewport.nativeHeight = 324;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(documentHeightFloor()?.style.display).toBe("none");

    viewport.nativeHeight = 669;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(documentHeightFloor()?.style.display).toBe("");

    cleanupSync();
    cleanupSync = null;
    expect(documentHeightFloor()).toBeUndefined();
  });

  test("keeps the full height while pinch zoomed in", () => {
    setStandalone(true);
    setInnerHeight(657);
    const viewport = installVisualViewport(657);
    cleanupSync = installViewportHeightSync();

    viewport.nativeHeight = 328.5;
    viewport.scale = 2;
    viewport.dispatchEvent(new window.Event("resize"));

    expect(appViewportHeight()).toBe("657px");
  });

  test("keeps the full height when the Duo folds while pinch zoomed in", () => {
    setStandalone(true);
    setInnerHeight(678);
    const viewport = installVisualViewport(339, 2);
    cleanupSync = installViewportHeightSync();

    viewport.nativeHeight = -33554432;
    viewport.dispatchEvent(new window.Event("resize"));

    expect(window.visualViewport?.height).toBe(339);
    expect(appViewportHeight()).toBe("678px");
  });

  test("undoes the window scroll iOS adds for the keyboard, but not a zoomed-in pan", () => {
    setStandalone(true);
    setInnerHeight(657);
    const viewport = installVisualViewport(657);
    const scrollTo = spyOn(window, "scrollTo").mockImplementation(() => undefined);
    Object.defineProperty(window, "scrollY", { configurable: true, get: () => 333 });
    try {
      cleanupSync = installViewportHeightSync();
      expect(scrollTo).toHaveBeenLastCalledWith(0, 0);

      scrollTo.mockClear();
      viewport.scale = 2;
      viewport.dispatchEvent(new window.Event("scroll"));
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      scrollTo.mockRestore();
    }
  });

  test("syncs again when the rotated layout resizes the viewport after a stale resize event", () => {
    const callbacks: Array<() => void> = [];
    class RecordingResizeObserver {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
    withResizeObserver(RecordingResizeObserver, () => {
      setStandalone(true);
      setInnerHeight(820);
      cleanupSync = installViewportHeightSync();

      // iPad landscape to portrait: the resize event still sees the landscape height.
      window.dispatchEvent(new window.Event("resize"));
      setInnerHeight(1180);
      for (const callback of callbacks) callback();

      expect(appViewportHeight()).toBe("1180px");
    });
  });

  test("keeps the resize sync and removes the probe when the observer cannot be built", () => {
    class FailingResizeObserver {
      constructor() {
        throw new Error("observer failed");
      }
      observe() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
    const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      withResizeObserver(FailingResizeObserver, () => {
        setStandalone(true);
        setInnerHeight(852);
        const bodyChildren = document.body.childElementCount;

        cleanupSync = installViewportHeightSync();

        expect(document.body.childElementCount).toBe(bodyChildren);
        expect(consoleError).toHaveBeenCalledTimes(1);
        setInnerHeight(500);
        window.dispatchEvent(new window.Event("resize"));
        expect(appViewportHeight()).toBe("500px");

        // No observer was built, so the remover must still clean up without throwing.
        cleanupSync();
        cleanupSync = null;
        expect(document.body.childElementCount).toBe(bodyChildren);
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  test("removes the probe cleanly when no ResizeObserver exists at all", () => {
    withResizeObserver(undefined, () => {
      setStandalone(true);
      setInnerHeight(852);

      cleanupSync = installViewportHeightSync();
      setInnerHeight(500);
      window.dispatchEvent(new window.Event("resize"));
      expect(appViewportHeight()).toBe("500px");

      cleanupSync();
      cleanupSync = null;
      expect(appViewportHeight()).toBe("");
    });
  });
});

describe("iOS focus-zoom guard", () => {
  let cleanupDom: (() => void) | null = null;
  const originalCss = globalThis.CSS;

  /** Mirrors index.html's viewport meta and reports whether iOS's touch-callout probe passes. */
  async function setup(isIosWebKit: boolean): Promise<HTMLMetaElement> {
    const html = await readFile(path.join(process.cwd(), "index.html"), "utf8");
    const source = new window.DOMParser().parseFromString(html, "text/html");
    const content = source.querySelector('meta[name="viewport"]')?.getAttribute("content");
    if (content == null) throw new Error("index.html has no viewport meta");

    const meta = document.createElement("meta");
    meta.name = "viewport";
    meta.content = content;
    document.head.appendChild(meta);
    globalThis.CSS = {
      supports: (property: string, value?: string) =>
        isIosWebKit && property === "-webkit-touch-callout" && value === "none",
    } as unknown as typeof CSS;
    return meta;
  }

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    globalThis.CSS = originalCss;
    cleanupDom?.();
    cleanupDom = null;
  });

  test("adds maximum-scale=1 once on iOS WebKit", async () => {
    const meta = await setup(true);
    const original = meta.content;

    installIosFocusZoomGuard();
    installIosFocusZoomGuard();

    expect(meta.content).toBe(`${original}, maximum-scale=1`);
  });

  test("leaves the viewport zoomable elsewhere", async () => {
    const meta = await setup(false);
    const original = meta.content;

    installIosFocusZoomGuard();

    expect(meta.content).toBe(original);
  });
});

describe("iPhone Duo status-bar style", () => {
  let cleanupDom: (() => void) | null = null;

  function statusBarStyle(width: number, height: number): string | null | undefined {
    Object.defineProperty(window.screen, "width", { configurable: true, get: () => width });
    Object.defineProperty(window.screen, "height", { configurable: true, get: () => height });
    installIphoneDuoStatusBarStyle();
    return document
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.getAttribute("content");
  }

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    cleanupDom?.();
    cleanupDom = null;
  });

  test("goes black-translucent on the Duo, which reports one screen size on both displays", () => {
    expect(statusBarStyle(466, 678)).toBe("black-translucent");
  });

  test("leaves other screens on the native status-bar layout, even one that shares a side", () => {
    for (const [width, height] of [
      [402, 874],
      [466, 874],
      [402, 678],
    ]) {
      expect(statusBarStyle(width, height)).toBeUndefined();
    }
  });
});
