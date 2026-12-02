import { isIosStandaloneWebApp } from "@/browser/utils/env";
import { observeLayoutViewportSize } from "@/browser/utils/viewportHeight";
import { IOS_STATUS_BAND_HEIGHT_PX } from "@/constants/layout";

/**
 * Takes back the status column of the folded iPhone Duo's cover display for home-screen web apps.
 *
 * That display is 466pt wide, and iOS keeps the right 84pt for its clock and status. iOS 27.2 hides
 * the column from web content: it lays the page out 382pt wide and reports no
 * `env(safe-area-inset-right)` (27.1 reported the column as that inset, which globals.css handles),
 * so the page could not paint there and the whole page lost a fifth of the width. Mike asked for the
 * full width, keeping only the area around the time and status.
 *
 * A numeric viewport width equal to the screen's does lay the page out across all 466pt (with the
 * height pinned too, see `CoverColumnViewport`), but iOS still treats the column as obscured, which
 * breaks four things this module puts back (measured on the iOS 27.2 Duo simulator, from the
 * installed web clip):
 * - WebKit hit-tests nothing past 382pt: a touch there reaches the page with the root as its target,
 *   and no click follows. The column touch bridge finds the element under the finger and replays
 *   the touch's pointer, touch and mouse events and its click on it.
 * - Nothing scrolls for a drag that starts in the column. The bridge scrolls the element under the
 *   finger itself, and keeps a flick gliding.
 * - The page can pan sideways by the column's width (a swipe, a double tap, a tap on the status bar)
 *   and iOS then holds that offset: `scrollTo(0, 0)` is undone within milliseconds. The pan guard
 *   cancels sideways drags that nothing would scroll, and whatever still pans is scrolled back or,
 *   when iOS holds it, undone by laying the page out once at device width.
 * - iOS takes the touches on its clock and status glyphs itself. globals.css keeps that band
 *   (`--ios-cover-column`) clear of controls.
 * - WebKit extends the color of a fixed or sticky box over an obscured edge, painting above the
 *   page, and keeps it there while that box renders. On the cover it sampled the composer (tall
 *   with a long draft) and hid the whole column until a reload. A guard on that edge stops it.
 */

/** Set on <html> while the column is taken back; globals.css reserves the status band from it. */
export const IOS_COVER_COLUMN_PROPERTY = "--ios-cover-column";

// iPad multitasking also lays a page out narrower than the screen, so this is limited to phone
// screens and to a column no wider than a status column.
const MAX_PHONE_SCREEN_WIDTH_PX = 600;
const MAX_STATUS_COLUMN_WIDTH_PX = 120;
/** A touch that moves further than this is a drag, not a tap. */
const TAP_SLOP_PX = 10;
const VIEWPORT_WIDTH = /\bwidth=[^,]*/;
const VIEWPORT_HEIGHT = /,\s*height=[^,]*/;

export interface CoverColumnGeometry {
  /** `screen.width`: the whole display. */
  screenWidth: number;
  /** `clientWidth` at `width=device-width`: the width iOS lays the page out on. */
  layoutWidth: number;
  layoutHeight: number;
  /** `env(safe-area-inset-right)`. */
  reportedRightInset: number;
}

/** The width iOS leaves out of the page's layout, or 0 when there is none to take back. */
export function getCoverColumnWidth(geometry: CoverColumnGeometry): number {
  const column = geometry.screenWidth - geometry.layoutWidth;
  const isPhonePortrait =
    geometry.screenWidth <= MAX_PHONE_SCREEN_WIDTH_PX &&
    geometry.layoutHeight > geometry.layoutWidth;
  const isStatusColumn = column > 0 && column <= MAX_STATUS_COLUMN_WIDTH_PX;
  // A reported inset is the 27.1 model: the page already spans the display.
  return isPhonePortrait && isStatusColumn && geometry.reportedRightInset === 0 ? column : 0;
}

interface ViewportSize {
  width: number;
  height: number;
}

/** Lays the page out at device width, or at a fixed size. */
function setViewportSize(meta: HTMLMetaElement, size: ViewportSize | null): void {
  const width = size ? `width=${size.width}, height=${size.height}` : "width=device-width";
  meta.content = meta.content.replace(VIEWPORT_HEIGHT, "").replace(VIEWPORT_WIDTH, width);
}

function readReportedRightInset(): number {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:0;left:0;height:0;width:env(safe-area-inset-right,0px);visibility:hidden;pointer-events:none";
  document.documentElement.appendChild(probe);
  const inset = probe.getBoundingClientRect().width;
  probe.remove();
  return inset;
}

// WebKit samples with the cover's layout only once iOS hands it over, 40 to 100ms after the fold
// takes the column on the simulator. Nothing the page can observe marks that moment (a box removed
// two frames after the last viewport resize was too early in one fold of four), so the release box
// stays up well past it. Until it goes, WebKit paints the page's background over the column.
const COLOR_RELEASE_MS = 500;

function appendRightEdgeBox(style: string): HTMLElement {
  const box = document.createElement("div");
  box.style.cssText = `position:fixed;top:0;bottom:0;right:0;width:8px;z-index:2147483647;${style}`;
  document.documentElement.appendChild(box);
  return box;
}

/**
 * Keeps WebKit from painting a box's color over the column. WebKit picks that box with one hit
 * test, 4px in from the layout's right edge and halfway down (LocalFrameView::fixedContainerEdges
 * in WebKit). That test ends on this empty fixed box, which WebKit skips as transparent, so nothing
 * gets sampled. It has to take hits: WebKit hit-tests again past a box with `pointer-events: none`.
 * The column takes no native hits, so it blocks no touch.
 */
class ColorExtensionGuard {
  readonly element = appendRightEdgeBox("pointer-events:auto");
  // WebKit keeps the color it sampled last while nothing else gets sampled and that box still
  // renders, so the guard alone leaves one sampled before it in place: the composer's on the inner
  // display, where the column has no guard, stayed over the cover's column after a fold. A
  // colored box on top of the guard gets sampled instead, and takes the color with it when it
  // goes. WebKit's first hit test ignores `pointer-events`, so this box takes no touches either.
  private readonly release = appendRightEdgeBox(
    "pointer-events:none;background-color:rgba(0,0,0,0.01)"
  );
  private readonly releaseTimer = setTimeout(() => this.release.remove(), COLOR_RELEASE_MS);

  remove(): void {
    clearTimeout(this.releaseTimer);
    this.element.remove();
    this.release.remove();
  }
}

/** The column the page is laid out across, as the touch bridge reads it. */
interface TakenColumn {
  /** The column's width while the page is laid out across it, else 0. */
  readonly column: number;
  readonly guard: ColorExtensionGuard | null;
}

/** The element under a point in the column, which WebKit's own hit testing never returns. */
function hitTestColumn(x: number, y: number, taken: TakenColumn): Element | null {
  // Shift the page left by the column for one synchronous hit test: nothing paints in between, and
  // WebKit samples colors only when it commits a frame.
  const root = document.documentElement;
  const transform = root.style.getPropertyValue("transform");
  root.style.setProperty("transform", `translateX(-${taken.column}px)`);
  taken.guard?.element.style.setProperty("pointer-events", "none");
  try {
    return document.elementFromPoint(x - taken.column, y);
  } finally {
    taken.guard?.element.style.setProperty("pointer-events", "auto");
    if (transform) root.style.setProperty("transform", transform);
    else root.style.removeProperty("transform");
  }
}

function hasScrollRoom(element: Element, horizontal: boolean, delta: number): boolean {
  const style = window.getComputedStyle(element);
  const overflow = horizontal ? style.overflowX : style.overflowY;
  if (overflow !== "auto" && overflow !== "scroll") return false;
  const range = horizontal
    ? element.scrollWidth - element.clientWidth
    : element.scrollHeight - element.clientHeight;
  const position = horizontal ? element.scrollLeft : element.scrollTop;
  // A finger moving left or up scrolls toward the end.
  return range > 1 && (delta < 0 ? position < range - 1 : position > 0);
}

function canScrollSideways(from: EventTarget | null): boolean {
  return findScroller(from, true, -1) != null || findScroller(from, true, 1) != null;
}

/** The innermost element that a drag along this axis would scroll, from the touched one out. */
function findScroller(
  from: EventTarget | null,
  horizontal: boolean,
  delta: number
): Element | null {
  for (
    let element = from instanceof Element ? from : null;
    element != null && element !== document.documentElement;
    element = element.parentElement
  ) {
    if (hasScrollRoom(element, horizontal, delta)) return element;
  }
  return null;
}

// A flick keeps scrolling and slows down about as fast as UIScrollView's normal rate.
const DECELERATION_PER_MS = 0.998;
const MIN_GLIDE_SPEED_PX_PER_MS = 0.02;
const VELOCITY_WINDOW_MS = 100;

interface ColumnScroll {
  element: Element;
  horizontal: boolean;
  /** The element's scroll position and the finger's position when the scroll began. */
  origin: number;
  start: number;
  samples: Array<{ time: number; finger: number }>;
}

function getScrollPosition(scroll: ColumnScroll): number {
  return scroll.horizontal ? scroll.element.scrollLeft : scroll.element.scrollTop;
}

function setScrollPosition(scroll: ColumnScroll, position: number): void {
  if (scroll.horizontal) scroll.element.scrollLeft = position;
  else scroll.element.scrollTop = position;
}

/** The finger's speed over the last moments of the drag, in px per ms. */
function getReleaseVelocity(scroll: ColumnScroll, now: number): number {
  const recent = scroll.samples.filter((sample) => now - sample.time <= VELOCITY_WINDOW_MS);
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (first == null || last == null || last.time === first.time) return 0;
  return (last.finger - first.finger) / (last.time - first.time);
}

/** Keeps a released scroll moving and slowing down; returns a function that stops it. */
function glide(scroll: ColumnScroll, velocity: number): () => void {
  let speed = velocity;
  let last = performance.now();
  let frame = 0;
  const step = (now: number) => {
    const elapsed = now - last;
    last = now;
    speed *= DECELERATION_PER_MS ** elapsed;
    const before = getScrollPosition(scroll);
    setScrollPosition(scroll, before - speed * elapsed);
    // Stop when it has slowed down or hit an end.
    if (Math.abs(speed) >= MIN_GLIDE_SPEED_PX_PER_MS && getScrollPosition(scroll) !== before) {
      frame = window.requestAnimationFrame(step);
    }
  };
  if (Math.abs(speed) >= MIN_GLIDE_SPEED_PX_PER_MS) frame = window.requestAnimationFrame(step);
  return () => window.cancelAnimationFrame(frame);
}

const TEXT_ENTRY = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

interface ColumnGesture {
  target: Element;
  x: number;
  y: number;
  pointerId: number;
  /** The last pointer event replayed, the source of the pointercancel a scroll sends. */
  pointer: PointerEvent;
  /** Not a tap any more: it moved past the tap slop, or the page or the browser cancelled it. */
  ended: boolean;
  /** Set once the drag scrolls something; its pointer events then stop. */
  scroll: ColumnScroll | null;
}

interface PanState {
  x: number;
  y: number;
  /** Decided on the first move: whether this drag would pan the page and nothing else. */
  block: boolean | null;
}

function retargetTouches(list: ArrayLike<Touch>, target: Element): Touch[] {
  return Array.from(
    list,
    (touch) =>
      new window.Touch({
        identifier: touch.identifier,
        target,
        clientX: touch.clientX,
        clientY: touch.clientY,
        screenX: touch.screenX,
        screenY: touch.screenY,
        pageX: touch.pageX,
        pageY: touch.pageY,
        radiusX: touch.radiusX,
        radiusY: touch.radiusY,
        rotationAngle: touch.rotationAngle,
        force: touch.force,
      })
  );
}

function isColumnTouch(event: PointerEvent, column: number): boolean {
  return (
    column > 0 &&
    event.isPrimary &&
    event.pointerType === "touch" &&
    event.clientX >= window.innerWidth &&
    // The status band paints over whatever scrolls under it, so a tap there must not reach a
    // control the user cannot see (a transcript's Run command button, say). iOS takes no touches
    // there either, and the header keeps its controls left of the column.
    event.clientY >= IOS_STATUS_BAND_HEIGHT_PX
  );
}

/** The innermost element a drag by (dx, dy) would scroll, and whether along the x axis. */
function findDragScroller(
  from: EventTarget | null,
  dx: number,
  dy: number
): { element: Element; horizontal: boolean } | null {
  const horizontal = Math.abs(dx) > Math.abs(dy);
  const element = findScroller(from, horizontal, horizontal ? dx : dy);
  return element == null ? null : { element, horizontal };
}

/** Moves a column scroll with the finger, which iOS does not. */
function dragColumnScroll(scroll: ColumnScroll, touch: Touch, time: number): void {
  const finger = scroll.horizontal ? touch.clientX : touch.clientY;
  setScrollPosition(scroll, scroll.origin - (finger - scroll.start));
  scroll.samples.push({ time, finger });
}

function listen<K extends keyof WindowEventMap>(
  type: K,
  listener: (event: WindowEventMap[K]) => void,
  options?: AddEventListenerOptions
): () => void {
  window.addEventListener(type, listener, options);
  return () => window.removeEventListener(type, listener, options);
}

const CAPTURE = { capture: true } as const;
const ACTIVE_CAPTURE = { capture: true, passive: false } as const;

/**
 * Replays touches that start in the column on the element under them, which WebKit does not find
 * (see the module comment), and blocks sideways pans of the page everywhere.
 */
class ColumnTouchBridge {
  private readonly taken: TakenColumn;
  private readonly replayed = new WeakSet<Event>();
  private gesture: ColumnGesture | null = null;
  private pan: PanState | null = null;
  private stopGlide: () => void = () => undefined;

  constructor(taken: TakenColumn) {
    this.taken = taken;
  }

  install(): () => void {
    const removers = [
      listen("pointerdown", (event) => this.onPointerDown(event), CAPTURE),
      ...(["pointermove", "pointerup", "pointercancel"] as const).map((type) =>
        listen(type, (event) => this.onPointerFollowUp(event), CAPTURE)
      ),
      listen("touchstart", (event) => this.onTouchStart(event), CAPTURE),
      listen("touchmove", (event) => this.onTouchMove(event), ACTIVE_CAPTURE),
      listen("touchend", (event) => this.onTouchEnd(event), ACTIVE_CAPTURE),
      listen("touchcancel", (event) => this.onTouchEnd(event), ACTIVE_CAPTURE),
    ];
    return () => {
      this.stopGlide();
      for (const remove of removers) remove();
    };
  }

  /** Dispatches a copy on the gesture's element; false when the page cancelled the copy. */
  private dispatchCopy(copy: Event, target: Element): boolean {
    this.replayed.add(copy);
    return target.dispatchEvent(copy);
  }

  private replayPointer(type: string, source: PointerEvent, target: Element): void {
    const copy = new window.PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      pointerId: source.pointerId,
      pointerType: source.pointerType,
      isPrimary: source.isPrimary,
      clientX: source.clientX,
      clientY: source.clientY,
      screenX: source.screenX,
      screenY: source.screenY,
      width: source.width,
      height: source.height,
      pressure: source.pressure,
      button: source.button,
      buttons: source.buttons,
    });
    this.dispatchCopy(copy, target);
  }

  private replayTouch(event: TouchEvent, gesture: ColumnGesture): void {
    // The page must not see the original either: its target is the root.
    event.stopImmediatePropagation();
    const copy = new window.TouchEvent(event.type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      touches: retargetTouches(event.touches, gesture.target),
      targetTouches: retargetTouches(event.targetTouches, gesture.target),
      changedTouches: retargetTouches(event.changedTouches, gesture.target),
    });
    if (!this.dispatchCopy(copy, gesture.target)) gesture.ended = true;
  }

  private dispatchMouse(type: string, gesture: ColumnGesture): boolean {
    const event = new window.MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: gesture.x,
      clientY: gesture.y,
      button: 0,
      buttons: type === "mousedown" ? 1 : 0,
      detail: 1,
    });
    return this.dispatchCopy(event, gesture.target);
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.replayed.has(event)) return;
    // Any new touch stops a glide, as it stops a native one, including a touch left of the column.
    this.stopGlide();
    if (!isColumnTouch(event, this.taken.column)) return;
    const target = hitTestColumn(event.clientX, event.clientY, this.taken);
    if (target == null) return;
    this.gesture = {
      target,
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      pointer: event,
      ended: false,
      scroll: null,
    };
    // Radix reads a root-targeted pointerdown as a press outside every open layer and closes it.
    event.stopImmediatePropagation();
    this.replayPointer(event.type, event, target);
  }

  private onPointerFollowUp(event: PointerEvent): void {
    const gesture = this.gesture;
    if (this.replayed.has(event) || gesture?.pointerId !== event.pointerId) return;
    event.stopImmediatePropagation();
    if (gesture.scroll != null) return;
    if (event.type === "pointercancel") gesture.ended = true;
    gesture.pointer = event;
    this.replayPointer(event.type, event, gesture.target);
  }

  /** Starts scrolling a column drag, which iOS does not scroll; null when nothing would. */
  private startColumnScroll(gesture: ColumnGesture, touch: Touch): ColumnScroll | null {
    const scroller = findDragScroller(
      gesture.target,
      touch.clientX - gesture.x,
      touch.clientY - gesture.y
    );
    if (scroller == null) return null;
    // A native scroll cancels the touch's pointer, so the press does not turn into a drag.
    this.replayPointer("pointercancel", gesture.pointer, gesture.target);
    const start = scroller.horizontal ? touch.clientX : touch.clientY;
    const scroll: ColumnScroll = { ...scroller, origin: 0, start, samples: [] };
    scroll.origin = getScrollPosition(scroll);
    return scroll;
  }

  private moveColumnGesture(gesture: ColumnGesture, touch: Touch, event: TouchEvent): void {
    // iOS neither scrolls nor clicks for a touch in the column, and would only pan the page.
    if (event.cancelable) event.preventDefault();
    if (Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) > TAP_SLOP_PX) {
      gesture.ended = true;
    }
    if (gesture.ended && gesture.scroll == null) {
      gesture.scroll = this.startColumnScroll(gesture, touch);
    }
    if (gesture.scroll != null) dragColumnScroll(gesture.scroll, touch, event.timeStamp);
  }

  private onTouchStart(event: TouchEvent): void {
    if (this.replayed.has(event)) return;
    const touch = event.touches.length === 1 ? event.touches[0] : undefined;
    this.pan = touch ? { x: touch.clientX, y: touch.clientY, block: null } : null;
    const gesture = this.gesture;
    if (gesture == null) return;
    if (touch == null) this.cancelColumnGesture(event, gesture);
    else this.replayTouch(event, gesture);
  }

  /**
   * A second finger makes it a pinch: it must not end as a tap or keep scrolling. The target hears
   * a touchcancel rather than the two-finger touchstart, so a long-press timer it started stops.
   */
  private cancelColumnGesture(event: TouchEvent, gesture: ColumnGesture): void {
    event.stopImmediatePropagation();
    const joined = new Set(Array.from(event.changedTouches, (touch) => touch.identifier));
    const pressed = Array.from(event.touches).filter((touch) => !joined.has(touch.identifier));
    const cancel = new window.TouchEvent("touchcancel", {
      bubbles: true,
      composed: true,
      view: window,
      changedTouches: retargetTouches(pressed, gesture.target),
    });
    this.dispatchCopy(cancel, gesture.target);
    if (gesture.scroll == null)
      this.replayPointer("pointercancel", gesture.pointer, gesture.target);
    this.gesture = null;
  }

  private blockPagePan(touch: Touch, event: TouchEvent): void {
    const pan = this.pan;
    if (pan == null) return;
    if (pan.block === null) {
      const dx = touch.clientX - pan.x;
      const dy = touch.clientY - pan.y;
      // iOS still clicks a tap that drifts, so a move within the tap slop must not be cancelled.
      // Deciding later also keeps a vertical scroll that first wobbles sideways from being blocked;
      // a pan that starts before then slips through, and the viewport heals it.
      if (Math.hypot(dx, dy) <= TAP_SLOP_PX) return;
      // Only a sideways drag over nothing that scrolls sideways, in either direction, can only pan
      // the page. A vertical drag is never blocked: the page has no height to pan.
      pan.block = Math.abs(dx) > Math.abs(dy) && !canScrollSideways(event.target);
    }
    if (pan.block && event.cancelable) event.preventDefault();
  }

  private onTouchMove(event: TouchEvent): void {
    const touch = event.touches[0];
    if (this.replayed.has(event) || touch == null || this.taken.column === 0) return;
    if (this.gesture == null) {
      this.blockPagePan(touch, event);
      return;
    }
    this.moveColumnGesture(this.gesture, touch, event);
    this.replayTouch(event, this.gesture);
  }

  private finishColumnGesture(gesture: ColumnGesture, event: TouchEvent): void {
    if (gesture.scroll != null) {
      this.stopGlide = glide(gesture.scroll, getReleaseVelocity(gesture.scroll, event.timeStamp));
      return;
    }
    if (gesture.ended || event.type === "touchcancel") return;
    // Focus follows an unprevented mousedown, as it does for a native tap. It runs inside the
    // touchend, so iOS still opens the keyboard for it.
    const field = gesture.target.closest<HTMLElement>(TEXT_ENTRY);
    if (this.dispatchMouse("mousedown", gesture)) field?.focus();
    this.dispatchMouse("mouseup", gesture);
    this.dispatchMouse("click", gesture);
  }

  private onTouchEnd(event: TouchEvent): void {
    if (this.replayed.has(event) || event.touches.length > 0) return;
    const gesture = this.gesture;
    this.gesture = null;
    this.pan = null;
    if (gesture == null) return;
    // WebKit's own click for a column tap lands on an element left of the column, or nowhere.
    if (event.cancelable) event.preventDefault();
    this.replayTouch(event, gesture);
    this.finishColumnGesture(gesture, event);
  }
}

// The software keyboard changes innerHeight and the layout height, so the key leaves them out.
function readGeometryKey(): string {
  return `${window.screen.width}:${window.innerWidth}:${window.matchMedia("(orientation: portrait)").matches}`;
}

function isPagePannedSideways(): boolean {
  const zoomed = (window.visualViewport?.scale ?? 1) > 1;
  return window.scrollX !== 0 && !zoomed;
}

function afterTwoFrames(callback: () => void): void {
  window.requestAnimationFrame(() => window.requestAnimationFrame(callback));
}

/** The viewport size that lays the page out across the column, kept in step with the display. */
class CoverColumnViewport implements TakenColumn {
  column = 0;
  guard: ColorExtensionGuard | null = null;
  private readonly meta: HTMLMetaElement;
  // A numeric width alone keeps the device's aspect ratio (466x827 here) and leaves the page room
  // to scroll down, so the height is pinned to the device-width layout's height too.
  private size: ViewportSize | null = null;
  private geometryKey = "";
  private healing = false;
  private undoingScroll = false;

  constructor(meta: HTMLMetaElement) {
    this.meta = meta;
  }

  sync(): void {
    const root = document.documentElement;
    setViewportSize(this.meta, null);
    this.column = getCoverColumnWidth({
      screenWidth: window.screen.width,
      layoutWidth: root.clientWidth,
      layoutHeight: root.clientHeight,
      reportedRightInset: readReportedRightInset(),
    });
    this.size = this.column > 0 ? { width: window.screen.width, height: root.clientHeight } : null;
    setViewportSize(this.meta, this.size);
    if (this.size) root.style.setProperty(IOS_COVER_COLUMN_PROPERTY, `${this.column}px`);
    else root.style.removeProperty(IOS_COVER_COLUMN_PROPERTY);
    // At device width the guard's edge is inside the page, where it would take taps.
    this.showGuard(this.size != null);
    this.geometryKey = readGeometryKey();
  }

  private showGuard(show: boolean): void {
    if (show) {
      this.guard ??= new ColorExtensionGuard();
      return;
    }
    this.guard?.remove();
    this.guard = null;
  }

  // Re-laying the page out fires resize too, so only a change of display or orientation syncs.
  // The layout viewport box's resize (see installIosCoverColumn) re-checks through the same path: a
  // fold's real layout can settle a few frames after its last resize event with no event of its
  // own (the same settle installViewportHeightSync observes), which would leave the takeover on
  // the wrong display. The keyboard also resizes that box while the takeover is off, but changes
  // neither the geometry key nor a pinned layout, so it re-syncs nothing.
  onResize(): void {
    if (readGeometryKey() !== this.geometryKey) this.sync();
  }

  // Typing past the column's left edge makes WebKit scroll the page sideways to reveal the caret,
  // on every keystroke, since it treats the column as hidden. Re-laying the page out each time
  // made the composer flicker between widths on every letter (Mike, on the folded Duo). That scroll
  // comes from the page, so scrollTo undoes it for good. A pan from a gesture comes from iOS, which
  // holds it against scrollTo: when the page is still panned two frames after the first undo, heal
  // it. A scroll inside that window is only undone again, since key repeat can reveal the caret
  // twice in it; the window is not extended, so a pan iOS keeps forcing back still heals on time.
  onScroll(): void {
    if (this.size == null || this.healing || !isPagePannedSideways()) return;
    window.scrollTo(0, window.scrollY);
    if (this.undoingScroll) return;
    this.undoingScroll = true;
    afterTwoFrames(() => {
      this.undoingScroll = false;
      if (isPagePannedSideways()) this.healPan();
    });
  }

  // Laying the page out at device width clamps a pan iOS holds back to 0. iOS applies that only
  // from the next frame it draws, so the size returns two frames later (about 50ms on the
  // simulator): in the same task the layout never reaches iOS. The guard goes for those frames
  // too, as at device width it would take taps, and comes back with a release box that clears
  // whatever WebKit sampled meanwhile.
  private healPan(): void {
    if (this.size == null || this.healing) return;
    this.healing = true;
    setViewportSize(this.meta, null);
    this.showGuard(false);
    afterTwoFrames(() => {
      this.healing = false;
      setViewportSize(this.meta, this.size);
      this.showGuard(this.size != null);
    });
  }

  dispose(): void {
    setViewportSize(this.meta, null);
    document.documentElement.style.removeProperty(IOS_COVER_COLUMN_PROPERTY);
    this.showGuard(false);
  }
}

/**
 * Lays the page out across the cover display's status column when iOS leaves the column out (see
 * the module comment). Everywhere else it changes nothing.
 */
export function installIosCoverColumn(): () => void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!isIosStandaloneWebApp() || meta == null) return () => undefined;
  const viewport = new CoverColumnViewport(meta);
  viewport.sync();
  // Unfolding fires the window resize while the page still has the cover display's layout, so the
  // sync there took the column again and kept the 466pt width on the open display. The rest of the
  // change arrives as visual viewport resizes only, so check on those too.
  const onResize = (): void => viewport.onResize();
  const visualViewport = window.visualViewport;
  visualViewport?.addEventListener("resize", onResize);
  const removers = [
    new ColumnTouchBridge(viewport).install(),
    listen("resize", onResize),
    listen("scroll", () => viewport.onScroll()),
    observeLayoutViewportSize(onResize, "iOS cover column"),
    () => visualViewport?.removeEventListener("resize", onResize),
  ];
  return () => {
    for (const remove of removers) remove();
    viewport.dispose();
  };
}
