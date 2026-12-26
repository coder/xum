/**
 * Centralized keybind utilities for consistent keyboard shortcut handling
 * and OS-aware display across the application.
 *
 * NOTE: This file is the source of truth for keybind definitions.
 * When adding/modifying keybinds, update docs/keybinds.md ONLY if the keybind
 * is not discoverable in the UI (e.g., no tooltip, placeholder text, or visible hint).
 */

import { stopKeyboardPropagation } from "@/browser/utils/events";
import type { Keybind } from "@/common/types/keybind";

export type { Keybind };

/**
 * Detect if running on macOS
 */
export function isMac(): boolean {
  try {
    if (typeof window === "undefined") return false;

    // Prefer Electron's preload API when available.
    interface MinimalAPI {
      platform?: string;
    }
    // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
    const api = (window as unknown as { api?: MinimalAPI }).api;
    if (api?.platform != null) {
      return api.platform === "darwin";
    }

    // Browser mode fallback: detect platform via Navigator.
    if (typeof navigator === "undefined") return false;
    interface MinimalNavigator {
      platform?: string;
      userAgent?: string;
      userAgentData?: {
        platform?: string;
      };
    }
    // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
    const nav = navigator as unknown as MinimalNavigator;
    const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? "";
    return /mac|iphone|ipad|ipod/i.test(platform);
  } catch {
    return false;
  }
}

/**
 * Check if a keyboard event matches a keybind definition.
 * On macOS, ctrl in the definition defaults to matching Ctrl or Cmd unless overridden.
 */
/**
 * AltGr is commonly reported as Ctrl+Alt (Windows and many Linux layouts) and types characters
 * (e.g. AltGr+N), so Ctrl+Alt shortcuts must not claim AltGr input.
 */
export function isAltGraphPressed(event: React.KeyboardEvent | KeyboardEvent): boolean {
  return typeof event.getModifierState === "function" && event.getModifierState("AltGraph");
}

/** NEW_SIDEBAR_TAB is a Ctrl/Cmd+Alt chord, so it ignores AltGr input (see isAltGraphPressed). */
export function matchesNewSidebarTabKeybind(event: React.KeyboardEvent | KeyboardEvent): boolean {
  return !isAltGraphPressed(event) && matchesKeybind(event, KEYBINDS.NEW_SIDEBAR_TAB);
}

/** OPEN_PLAN_TAB is a Ctrl/Cmd+Alt+Shift chord, so it ignores AltGr input like NEW_SIDEBAR_TAB. */
export function matchesOpenPlanTabKeybind(event: React.KeyboardEvent | KeyboardEvent): boolean {
  return !isAltGraphPressed(event) && matchesKeybind(event, KEYBINDS.OPEN_PLAN_TAB);
}

export function matchesKeybind(
  event: React.KeyboardEvent | KeyboardEvent,
  keybind: Keybind
): boolean {
  const expectedCode = keybind.code?.trim();
  if (expectedCode) {
    // Prefer KeyboardEvent.code when provided so shifted punctuation shortcuts
    // remain stable even when event.key changes by layout (e.g. Shift+. => ">" on US).
    if (!event.code || event.code.toLowerCase() !== expectedCode.toLowerCase()) {
      return false;
    }
  } else {
    // Guard against undefined event.key (can happen with dead keys, modifier-only events, etc.)
    if (!event.key) {
      return false;
    }

    // Check key match (case-insensitive for letters)
    if (event.key.toLowerCase() !== keybind.key.toLowerCase()) {
      return false;
    }
  }

  const onMac = isMac();
  const macCtrlBehavior = keybind.macCtrlBehavior ?? "either";
  const ctrlPressed = event.ctrlKey;
  const metaPressed = event.metaKey;

  let ctrlRequired = false;
  let ctrlAllowed = false;
  let metaRequired = keybind.meta ?? false;
  let metaAllowed = metaRequired;

  if (keybind.ctrl) {
    if (onMac) {
      switch (macCtrlBehavior) {
        case "control": {
          ctrlRequired = true;
          ctrlAllowed = true;
          // Only allow Cmd if explicitly requested via meta flag
          break;
        }
        case "command": {
          metaRequired = true;
          metaAllowed = true;
          ctrlAllowed = true;
          break;
        }
        case "either": {
          ctrlAllowed = true;
          metaAllowed = true;
          if (!ctrlPressed && !metaPressed) return false;
          break;
        }
      }
    } else {
      ctrlRequired = true;
      ctrlAllowed = true;
    }
  } else {
    ctrlAllowed = false;
  }

  if (ctrlRequired && !ctrlPressed) return false;
  if (!ctrlAllowed && ctrlPressed) return false;

  const allowShift = keybind.allowShift ?? false;

  if (keybind.shift && !event.shiftKey) return false;
  if (!keybind.shift && !allowShift && event.shiftKey) return false;

  if (keybind.alt && !event.altKey) return false;
  if (!keybind.alt && event.altKey) return false;

  if (metaRequired && !metaPressed) return false;

  if (!metaAllowed) {
    // If Cmd is allowed implicitly via ctrl behavior, mark it now
    if (onMac && keybind.ctrl && macCtrlBehavior !== "control") {
      metaAllowed = true;
    }
  }

  if (!metaAllowed && metaPressed) {
    return false;
  }

  return true;
}

/**
 * Check if the event target is an editable element (input, textarea, select, contentEditable).
 * Used to prevent global keyboard shortcuts from interfering with text input.
 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) {
    return false;
  }

  const tagName = target.tagName.toLowerCase();
  return (
    tagName === "input" ||
    tagName === "textarea" ||
    tagName === "select" ||
    target.contentEditable === "true"
  );
}

/**
 * Data attribute used to identify terminal containers.
 * Used by isTerminalFocused() to detect when keyboard events should be
 * routed to the terminal instead of handled globally.
 */
export const TERMINAL_CONTAINER_ATTR = "data-terminal-container";

/**
 * Data attribute used to identify focused browser viewports.
 * Used by isBrowserViewportFocused() to let the live browser session keep browser-owned
 * keystrokes instead of having capture/bubble-phase app shortcuts steal them first.
 */
export const BROWSER_VIEWPORT_ATTR = "data-browser-viewport";
export const DESKTOP_VIEWPORT_ATTR = "data-desktop-viewport";

export function isDesktopViewportFocused(target: EventTarget | null): boolean {
  return hasClosestWithAttr(target, DESKTOP_VIEWPORT_ATTR);
}

/**
 * Data attribute used to opt an element (or one of its ancestors) into allowing Escape
 * to interrupt streams, even when the event target is editable (input/textarea/etc).
 *
 * This is intentionally opt-in to keep Escape safe-by-default in text inputs.
 */
export const ESCAPE_INTERRUPTS_STREAM_ATTR = "data-escape-interrupts-stream";

/**
 * Check whether the event target (or an ancestor) carries the given data attribute.
 * Shared guard for isTerminalFocused, isBrowserViewportFocused, and
 * allowsEscapeToInterruptStream — all three previously duplicated the same
 * null → HTMLElement → closest() boilerplate.
 */
function hasClosestWithAttr(target: EventTarget | null, attr: string): boolean {
  if (!target) {
    return false;
  }
  // Check if HTMLElement exists (not available in non-DOM test environments)
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  return target.closest(`[${attr}]`) !== null;
}

export function allowsEscapeToInterruptStream(target: EventTarget | null): boolean {
  return hasClosestWithAttr(target, ESCAPE_INTERRUPTS_STREAM_ATTR);
}

/**
 * Check if the event target is inside a terminal container.
 * Used to let terminal components handle their own keyboard shortcuts
 * (like Ctrl+C for SIGINT) instead of intercepting them globally.
 */
export function isTerminalFocused(target: EventTarget | null): boolean {
  return hasClosestWithAttr(target, TERMINAL_CONTAINER_ATTR);
}

/**
 * Marks each /side chat pane with its workspace ID. Multiple side tabs can be visible together,
 * so the value distinguishes their window-level chat shortcuts (see paneHandlesKeyEvent).
 */
export const SIDE_CHAT_PANE_ATTR = "data-side-chat-pane";

/** Which chat pane a set of window-level shortcuts belongs to. */
export type ChatPaneScope = "main" | `side:${string}`;

/**
 * A side pane handles only events inside its own workspace's nearest pane marker; the main pane
 * handles everything outside side panes (including when nothing is focused). Text-node targets
 * resolve through their parent so they follow the same ownership as focused elements.
 */
export function paneHandlesKeyEvent(scope: ChatPaneScope, target: EventTarget | null): boolean {
  const sideWorkspaceId = getSideChatPaneWorkspaceId(target);
  return scope === "main"
    ? sideWorkspaceId == null
    : sideWorkspaceId != null && scope === `side:${sideWorkspaceId}`;
}

/**
 * The workspace of the /side chat pane that owns the target (the nearest pane marker), or null
 * when the main pane owns it. Window-level shortcuts use it to act on the focused chat.
 */
export function getSideChatPaneWorkspaceId(target: EventTarget | null): string | null {
  const element =
    typeof HTMLElement !== "undefined" && target instanceof HTMLElement
      ? target
      : typeof Node !== "undefined" && target instanceof Node
        ? target.parentElement
        : null;
  return element?.closest(`[${SIDE_CHAT_PANE_ATTR}]`)?.getAttribute(SIDE_CHAT_PANE_ATTR) ?? null;
}

/**
 * Check if the event target is inside a browser viewport container.
 * Used by global keyboard handlers to avoid stealing keystrokes from live browser sessions.
 */
export function isBrowserViewportFocused(target: EventTarget | null): boolean {
  return hasClosestWithAttr(target, BROWSER_VIEWPORT_ATTR);
}

/**
 * Marker the shared Dialog primitive puts on its overlay so isDialogOpen() can see it. Radix
 * renders the overlay only for modal roots and sets no aria-modal on dialog content, so an OPEN
 * marked overlay is the reliable "a modal is up" signal for every dialog built on that primitive.
 */
export const MODAL_DIALOG_OVERLAY_ATTRIBUTE = "data-modal-dialog-overlay";

/**
 * Check if a modal dialog is currently open.
 * Used by capture-phase keyboard handlers to skip shortcuts while a modal is active,
 * since bubble-phase stopPropagation from dialog onKeyDown can't block capture-phase listeners.
 *
 * Matches an open overlay of the shared Dialog primitive (see MODAL_DIALOG_OVERLAY_ATTRIBUTE) or
 * an explicit aria-modal="true" dialog built outside it. Non-modal Radix popovers also use
 * role="dialog" but render neither, so they do not suppress global shortcuts.
 */
export function isDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(`[${MODAL_DIALOG_OVERLAY_ATTRIBUTE}][data-state="open"]`) !== null ||
    document.querySelector('[role="dialog"][aria-modal="true"]') !== null
  );
}

/**
 * True when a key event comes from inside the command palette. isDialogOpen() does not see the
 * palette (cmdk renders no modal overlay), so global shortcuts that move focus check this too:
 * focus must not move behind the open palette.
 */
export function isCommandPaletteTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[cmdk-root]") != null;
}

/**
 * Format a keybind for display to users.
 * Returns Mac-style symbols on macOS, or Windows-style text elsewhere.
 */
export function formatKeybind(keybind: Keybind): string {
  const parts: string[] = [];

  if (isMac()) {
    // Mac-style formatting with symbols (using Unicode escapes for safety)
    // For ctrl on Mac, we actually mean Cmd in most cases since matcher treats them as equivalent
    if (keybind.ctrl && !keybind.meta) {
      const macCtrlBehavior = keybind.macCtrlBehavior ?? "either";
      if (macCtrlBehavior === "control") {
        parts.push("\u2303"); // ⌃ Control
      } else {
        parts.push("\u2318"); // ⌘ Command
      }
    } else if (keybind.ctrl) {
      parts.push("\u2303"); // ⌃ Control
    }
    if (keybind.alt) parts.push("\u2325"); // ⌥ Option
    if (keybind.shift) parts.push("\u21E7"); // ⇧ Shift
    if (keybind.meta) parts.push("\u2318"); // ⌘ Command
  } else {
    // Windows/Linux-style formatting with text
    if (keybind.ctrl) parts.push("Ctrl");
    if (keybind.alt) parts.push("Alt");
    if (keybind.shift) parts.push("Shift");
    if (keybind.meta) parts.push("Meta");
  }

  parts.push(formatKeyName(keybind.key));

  return isMac() ? parts.join("\u00B7") : parts.join("+"); // · on Mac, + elsewhere
}

/**
 * Format a keybind as an `aria-keyshortcuts` value, so assistive technology can announce a
 * shortcut that is otherwise only shown in a tooltip. Uses the same modifier as formatKeybind.
 */
export function formatKeybindForAria(keybind: Keybind): string {
  const commandOnMac =
    isMac() &&
    keybind.ctrl === true &&
    keybind.meta !== true &&
    keybind.macCtrlBehavior !== "control";
  const modifiers: Array<[boolean | undefined, string]> = [
    [keybind.ctrl && !commandOnMac, "Control"],
    [keybind.alt, "Alt"],
    [keybind.shift, "Shift"],
    [keybind.meta === true || commandOnMac, "Meta"],
  ];
  const names = modifiers.filter(([enabled]) => enabled === true).map(([, name]) => name);
  return [...names, formatKeyName(keybind.key)].join("+");
}

function formatKeyName(key: string): string {
  if (key === " ") return "Space";
  return key.length === 1 ? key.toUpperCase() : key;
}

/**
 * Whether a keybind is deprecated. Deprecated keybinds still match/fire, but
 * generated keybind references (e.g. Settings → Keybinds) filter them out so we
 * don't advertise legacy shortcuts to users.
 */
export function isKeybindDeprecated(keybind: Keybind): boolean {
  return keybind.deprecated === true;
}

/**
 * Centralized registry of application keybinds.
 * Single source of truth for all keyboard shortcuts.
 * In general we try to use shortcuts the user would naturally expect.
 * We also like vim keybinds.
 */
export const KEYBINDS = {
  /** Copy selected transcript Markdown while its context menu is open. */
  COPY_MARKDOWN: { key: "m" },

  /** Open agent picker (focuses search) */
  TOGGLE_AGENT: { key: "A", ctrl: true, shift: true },

  /** Cycle to next manual agent without opening picker */
  // Use the physical Period key so Cmd+. keeps working on macOS and layouts
  // where KeyboardEvent.key varies for this shortcut.
  CYCLE_AGENT: { key: ".", code: "Period", ctrl: true, allowShift: true },

  /** Send message / Submit form */
  SEND_MESSAGE: { key: "Enter" },

  /** Send an existing queued message immediately */
  SEND_QUEUED_MESSAGE_NOW: { key: "Enter", ctrl: true, shift: true },

  /** Send the oldest held (refused, unsent) message from an empty composer */
  SEND_HELD_INPUT: { key: "Enter", ctrl: true, alt: true },

  /** Discard the oldest held (refused, unsent) message from an empty composer */
  DISCARD_HELD_INPUT: { key: "Backspace", ctrl: true, alt: true },

  /**
   * New-workspace page: make the shown isolation the project's default ("Set as default").
   * Shift keeps Ctrl+Alt+D (AltGr+D on Windows layouts) free for typing in the composer.
   */
  SET_DEFAULT_ISOLATION: { key: "d", code: "KeyD", ctrl: true, alt: true, shift: true },

  /**
   * New-workspace page: open the environment panel (where it runs, isolation, base branch).
   * Shift for the same reason as SET_DEFAULT_ISOLATION: AltGr+E types a character on some layouts.
   */
  OPEN_CREATION_ENVIRONMENT: { key: "e", code: "KeyE", ctrl: true, alt: true, shift: true },

  /** Send message after current turn ends */
  SEND_MESSAGE_AFTER_TURN: { key: "Enter", ctrl: true },

  /** Insert newline in text input */
  NEW_LINE: { key: "Enter", shift: true },

  /** Cancel current action / Close modal (excludes stream interruption) */
  CANCEL: { key: "Escape" },

  /** Cancel editing message (exit edit mode) */
  CANCEL_EDIT: { key: "Escape" },

  /** Save edit (Cmd/Ctrl+Enter) */
  SAVE_EDIT: { key: "Enter", ctrl: true },

  /** Toggle a Markdown file between rendered preview and the editor (memory file view) */
  // macOS uses Cmd so that the Control chord keeps its native text-editing meaning in the textarea.
  TOGGLE_MARKDOWN_PREVIEW: { key: "e", ctrl: true, macCtrlBehavior: "command" },

  /** Interrupt active stream (destructive - stops AI generation) */
  // Vim mode: Ctrl+C (familiar from terminal interrupt)
  // Non-Vim mode: Esc (intuitive cancel/stop key)
  INTERRUPT_STREAM_VIM: { key: "c", ctrl: true, macCtrlBehavior: "control" },
  INTERRUPT_STREAM_NORMAL: { key: "Escape" },

  /** Retry a failed stream or continue an interrupted one (R = resume; transcript-focused, like Shift+G) */
  RESUME_STREAM: { key: "R", shift: true },

  /** Focus chat input */
  FOCUS_INPUT_I: { key: "i" },

  /** Focus chat input (alternate) */
  FOCUS_INPUT_A: { key: "a" },

  /** Create new workspace for current project */
  NEW_WORKSPACE: { key: "n", ctrl: true },

  /** Create a project-less scratch chat */
  NEW_SCRATCH_CHAT: { key: "n", ctrl: true, shift: true },

  /** Edit title of current workspace (inline edit) */
  EDIT_WORKSPACE_TITLE: { key: "F2" },

  /** Generate new title for current workspace via AI */
  GENERATE_WORKSPACE_TITLE: { key: "F2", shift: true },

  /** Archive current workspace */
  // macOS: Cmd+Shift+Backspace, Win/Linux: Ctrl+Shift+Backspace
  ARCHIVE_WORKSPACE: { key: "Backspace", ctrl: true, shift: true, macCtrlBehavior: "command" },

  /** Pin/unpin current workspace (chat) in the sidebar */
  // Use the physical P key: macOS Option+P produces "π" for event.key, so match on code.
  PIN_WORKSPACE: { key: "p", code: "KeyP", ctrl: true, alt: true },

  /** Move the selected pinned chat up/down within its pinned block */
  // Same ctrl+alt layer as PIN_WORKSPACE. Arrow keys are unaffected by macOS
  // Option remapping, so matching on key alone is safe here.
  MOVE_PINNED_UP: { key: "ArrowUp", ctrl: true, alt: true },
  MOVE_PINNED_DOWN: { key: "ArrowDown", ctrl: true, alt: true },

  // Workspace actions menu rows (#6328), on the Ctrl+Alt+Shift layer: no other keybind, browser
  // or common OS shortcut uses these. Physical codes, because macOS Option remaps event.key.
  // While a row's actions menu is open, the menu handles these keys for its own workspace.
  /** Fork the current workspace onto a new branch (B = branch) */
  FORK_WORKSPACE: { key: "b", code: "KeyB", ctrl: true, alt: true, shift: true },
  /** Stop the current workspace's running devcontainer */
  STOP_WORKSPACE_RUNTIME: { key: "x", code: "KeyX", ctrl: true, alt: true, shift: true },
  /** Mark a workspace unread (only in its actions menu: the selected workspace is always read) */
  MARK_WORKSPACE_UNREAD: { key: "m", code: "KeyM", ctrl: true, alt: true, shift: true },
  /** Show or hide a workspace's sub-agents in the sidebar (only in its actions menu) */
  TOGGLE_SUB_AGENTS: { key: "a", code: "KeyA", ctrl: true, alt: true, shift: true },
  /** Fold every workspace's sub-agents in the sidebar, or unfold all when none are open */
  FOLD_ALL_SUB_AGENTS: { key: "c", code: "KeyC", ctrl: true, alt: true, shift: true },

  /** Jump to bottom of chat */
  JUMP_TO_BOTTOM: { key: "G", shift: true },

  /** Load older transcript messages when pagination is available */
  LOAD_OLDER_MESSAGES: { key: "h", shift: true },

  /** Show newer transcript messages below a detached slice (the pair of LOAD_OLDER_MESSAGES).
   * Not Shift+L: immersive review's quick like (REVIEW_QUICK_LIKE) uses it. */
  SHOW_NEWER_MESSAGES: { key: "j", shift: true },

  /** Navigate to next workspace in current project */
  NEXT_WORKSPACE: { key: "j", ctrl: true },

  /** Navigate to previous workspace in current project */
  PREV_WORKSPACE: { key: "k", ctrl: true },

  /** Toggle sidebar visibility */
  // VS Code-style quick toggle
  // macOS: Cmd+P, Win/Linux: Ctrl+P
  TOGGLE_SIDEBAR: { key: "P", ctrl: true },

  /** Collapse or expand the right sidebar */
  // VS Code uses this letter for its sidebars. "command": on macOS only Cmd matches, so the
  // Ctrl form of the chord stays free.
  TOGGLE_RIGHT_SIDEBAR: { key: "B", ctrl: true, shift: true, macCtrlBehavior: "command" },

  /** Cycle through configured models */
  CYCLE_MODEL: { key: "/", ctrl: true },

  /** Open new integrated terminal tab in sidebar */
  // macOS: Cmd+T, Win/Linux: Ctrl+T
  OPEN_TERMINAL: { key: "T", ctrl: true },

  /** Open workspace in editor */
  // macOS: Cmd+Shift+E, Win/Linux: Ctrl+Shift+E
  OPEN_IN_EDITOR: { key: "E", ctrl: true, shift: true },

  /** Configure MCP servers for current workspace */
  // macOS: Cmd+Shift+M, Win/Linux: Ctrl+Shift+M
  CONFIGURE_MCP: { key: "M", ctrl: true, shift: true },

  /** Configure heartbeat settings for current workspace */
  // macOS: Cmd+Shift+H, Win/Linux: Ctrl+Shift+H
  CONFIGURE_HEARTBEAT: { key: "H", ctrl: true, shift: true },

  /** Configure whether unrelated workspaces may discover/message the current workspace */
  // macOS: Cmd+Shift+U, Win/Linux: Ctrl+Shift+U
  CONFIGURE_UNRELATED_MESSAGING: { key: "U", ctrl: true, shift: true },

  /** Open Command Palette */
  // VS Code-style palette
  // macOS: Cmd+Shift+P, Win/Linux: Ctrl+Shift+P
  OPEN_COMMAND_PALETTE: { key: "P", ctrl: true, shift: true },

  /** Open Command Palette directly in command mode (prefills ">") */
  // F4 avoids browser-level collisions with Ctrl/Cmd+Shift+P in Firefox.
  OPEN_COMMAND_PALETTE_ACTIONS: { key: "F4" },

  /**
   * @deprecated Superseded by INCREASE_THINKING / DECREASE_THINKING.
   * Cycles the thinking level forward, wrapping at the ends. Still honored so
   * existing muscle memory keeps working, but marked `deprecated` so it stays
   * out of generated keybind references (Settings → Keybinds, docs).
   */
  // macOS: Cmd+Shift+T, Win/Linux: Ctrl+Shift+T
  TOGGLE_THINKING: { key: "T", ctrl: true, shift: true, deprecated: true },

  /** Increase thinking level by one step (clamps at the model's maximum) */
  // macOS: Cmd+Shift+], Win/Linux: Ctrl+Shift+]
  // `code` pins the physical bracket key so Shift producing "}" doesn't break matching.
  INCREASE_THINKING: { key: "]", code: "BracketRight", ctrl: true, shift: true },

  /** Decrease thinking level by one step (clamps at the model's minimum / off) */
  // macOS: Cmd+Shift+[, Win/Linux: Ctrl+Shift+[
  // `code` pins the physical bracket key so Shift producing "{" doesn't break matching.
  DECREASE_THINKING: { key: "[", code: "BracketLeft", ctrl: true, shift: true },

  /** Toggle OpenAI fast mode for the selected workspace model */
  // macOS: Cmd+Shift+F, Win/Linux: Ctrl+Shift+F
  TOGGLE_FAST_MODE: { key: "F", ctrl: true, shift: true },

  /** Toggle OpenAI Ultrafast mode for the selected workspace model (supported models only) */
  // code keeps the chord layout-safe: macOS Option changes the produced key.
  TOGGLE_ULTRAFAST_MODE: { key: "U", code: "KeyU", ctrl: true, alt: true, shift: true },

  /** Turn computer use on or off for the selected workspace (desktop app only) */
  TOGGLE_COMPUTER_USE: { key: "X", ctrl: true, shift: true },

  /**
   * Turn computer use off from anywhere. Display only: the desktop main process registers it as
   * a global OS shortcut (COMPUTER_USE_STOP_ACCELERATOR) so it works while another app is focused.
   */
  STOP_COMPUTER_USE: { key: "Escape", ctrl: true, shift: true },

  // Open the live line's background bashes, TODO, sub-agents or reviews panel and focus it; again
  // (or Esc) closes it. All four share one modifier pair so the chips' chords read as one family.
  // Ctrl/Cmd+Alt, like NEW_SIDEBAR_TAB: Ctrl/Cmd+Shift has no free letters left for them, and
  // Ctrl+Alt+T is GNOME's terminal. Matched by `code`: Option+letter is a dead key on macOS.
  // The VS Code webview forwards every keydown to the workbench: avoid VS Code's global chords
  // (its secondary side bar toggle takes the "bash" mnemonic letter).
  // The settings backup chords reuse these keys only inside the Settings dialog.
  FOCUS_BACKGROUND_PROCESSES: { key: "j", code: "KeyJ", ctrl: true, alt: true },
  OPEN_TODO_PANEL: { key: "o", code: "KeyO", ctrl: true, alt: true },
  OPEN_SUB_AGENTS_PANEL: { key: "a", code: "KeyA", ctrl: true, alt: true },
  OPEN_REVIEWS_PANEL: { key: "r", code: "KeyR", ctrl: true, alt: true },
  // K for "kept alive": Safari binds Cmd+Option+W to closing the other tabs.
  OPEN_WATCHERS_PANEL: { key: "k", code: "KeyK", ctrl: true, alt: true },
  // Scoped to a focused row of the background processes strip.
  BACKGROUND_PROCESS_NEXT: { key: "ArrowDown" },
  BACKGROUND_PROCESS_PREV: { key: "ArrowUp" },
  BACKGROUND_PROCESS_VIEW_OUTPUT: { key: "Enter" },
  // Backspace, not Delete: macOS keyboards' delete key reports Backspace.
  BACKGROUND_PROCESS_TERMINATE: { key: "Backspace" },
  // Scoped to a focused row of the watchers panel.
  WATCHER_STOP: { key: "Backspace" },

  /** Focus chat input from anywhere */
  // Works even when focus is already in an input field
  // macOS: Cmd+I, Win/Linux: Ctrl+I
  FOCUS_CHAT: { key: "I", ctrl: true },

  /** Open (or show) a New tab, the tool launcher, in the focused right-sidebar pane */
  // macOS: Cmd+Option+N, Win/Linux: Ctrl+Alt+N. "New" mnemonic without Ctrl/Cmd+N (new
  // workspace) or Ctrl/Cmd+Shift+N (new scratch chat). Ctrl/Cmd+Alt+T would mirror
  // OPEN_TERMINAL, but GNOME/Ubuntu reserve Ctrl+Alt+T for a system terminal. Matched by
  // `code` because Option+N is a dead key on macOS (event.key is "Dead").
  NEW_SIDEBAR_TAB: { key: "n", code: "KeyN", ctrl: true, alt: true },

  /** Close the active tab of the focused right-sidebar pane */
  // macOS: Cmd+W (matches Ghostty), Win/Linux: Ctrl+W
  CLOSE_TAB: { key: "w", ctrl: true, macCtrlBehavior: "command" },

  /** Reveal the selected timeline event in the transcript */
  REVEAL_TIMELINE_EVENT: { key: "Enter", ctrl: true, shift: true },

  /** Show the Timeline tab full-screen on small viewports, where the right sidebar is hidden */
  OPEN_TIMELINE_DIALOG: { key: "t", shift: true },

  /** Show the Stats tab full-screen on small viewports, where the right sidebar is hidden */
  OPEN_STATS_DIALOG: { key: "s", shift: true },

  /** Open or focus the Artifacts tab in the right sidebar, or collapse the sidebar when focus is in it */
  OPEN_ARTIFACTS_TAB: { key: "K", ctrl: true, shift: true },

  /** Agent interface view: switch the main pane between the agent's status page and the chat */
  TOGGLE_AGENT_INTERFACE_VIEW: { key: "S", ctrl: true, shift: true },

  /** Agent interface view: show or hide the transcript peek under the status page's bar */
  TOGGLE_STATUS_TRANSCRIPT_PEEK: { key: "p", code: "KeyP", ctrl: true, alt: true, shift: true },

  /** Agent interface view: open Start Here from the agent's last reply, from the status page's bar */
  STATUS_START_HERE: { key: "h", code: "KeyH", ctrl: true, alt: true, shift: true },

  /** Open (or focus) the Plan tab in the right sidebar */
  OPEN_PLAN_TAB: { key: "l", code: "KeyL", ctrl: true, alt: true, shift: true },

  // Artifacts tab shortcuts: only handled while focus is inside the Artifacts panel,
  // like the Review panel's single-key hunk navigation.
  /** Toggle fullscreen for the selected artifact */
  TOGGLE_ARTIFACT_FULLSCREEN: { key: "F", shift: true },
  /** Select the next artifact */
  NEXT_ARTIFACT: { key: "j" },
  /** Select the previous artifact */
  PREV_ARTIFACT: { key: "k" },
  /** Reload the selected artifact */
  RELOAD_ARTIFACT: { key: "r" },
  /** Unpin the selected pinned workspace file */
  UNPIN_ARTIFACT_FILE: { key: "u" },
  // Image artifact zoom: handled while focus is inside the image viewer (its controls or the
  // image itself). `code` so both "=" and Shift+"=" ("+") zoom in.
  /** Zoom in on an image artifact */
  ZOOM_IN_ARTIFACT_IMAGE: { key: "=", code: "Equal", allowShift: true },
  /** Zoom out of an image artifact */
  ZOOM_OUT_ARTIFACT_IMAGE: { key: "-" },
  /** Fit an image artifact to the panel */
  FIT_ARTIFACT_IMAGE: { key: "0" },
  /** Show an image artifact at actual size (100%) */
  ACTUAL_SIZE_ARTIFACT_IMAGE: { key: "1" },
  /** Pin the shown artifact to the project shelf */
  PIN_ARTIFACT_TO_PROJECT_SHELF: { key: "p" },
  /** Pin the shown artifact to the global shelf */
  PIN_ARTIFACT_TO_GLOBAL_SHELF: { key: "P", shift: true },
  /** Unpin the selected shelf entry */
  UNPIN_SHELF_ENTRY: { key: "u" },
  /** Toggle annotate (comment) mode for the selected artifact */
  TOGGLE_ARTIFACT_ANNOTATE: { key: "c" },
  // The confirm strip an artifact's window.xum.send opens. Chords, not single keys: they confirm
  // a message the artifact (untrusted) wrote. Not Ctrl+Alt+Backspace: that discards held input.
  /** Send the message an artifact asked to send */
  SEND_ARTIFACT_MESSAGE: { key: "Enter", ctrl: true },
  /** Dismiss the message an artifact asked to send */
  DISMISS_ARTIFACT_MESSAGE: { key: "Backspace", ctrl: true },

  /** Reveal the last prompt in the transcript while its popup is open */
  REVEAL_LAST_PROMPT: { key: "Enter", ctrl: true, alt: true },

  /** Switch to tab by position in right sidebar (1-9) */
  // macOS: Cmd+N, Win/Linux: Ctrl+N
  // NOTE: Both Ctrl and Cmd work for switching tabs on Mac (macOS has no standard Cmd+number behavior)
  SIDEBAR_TAB_1: { key: "1", ctrl: true, description: "Tab 1" },
  SIDEBAR_TAB_2: { key: "2", ctrl: true, description: "Tab 2" },
  SIDEBAR_TAB_3: { key: "3", ctrl: true, description: "Tab 3" },
  SIDEBAR_TAB_4: { key: "4", ctrl: true, description: "Tab 4" },
  SIDEBAR_TAB_5: { key: "5", ctrl: true, description: "Tab 5" },
  SIDEBAR_TAB_6: { key: "6", ctrl: true, description: "Tab 6" },
  SIDEBAR_TAB_7: { key: "7", ctrl: true, description: "Tab 7" },
  SIDEBAR_TAB_8: { key: "8", ctrl: true, description: "Tab 8" },
  SIDEBAR_TAB_9: { key: "9", ctrl: true, description: "Tab 9" },

  /** Refresh diff in Code Review panel */
  // macOS: Cmd+R, Win/Linux: Ctrl+R
  REFRESH_REVIEW: { key: "r", ctrl: true },

  /** Focus search input in Code Review panel */
  // macOS: Cmd+F, Win/Linux: Ctrl+F
  FOCUS_REVIEW_SEARCH: { key: "f", ctrl: true },

  /** Focus search input in Code Review panel (quick) */
  // GitHub-style: / to focus search
  FOCUS_REVIEW_SEARCH_QUICK: { key: "/", allowShift: true },

  /** Mark selected hunk as read/unread in Code Review panel */
  TOGGLE_HUNK_READ: { key: "m" },

  /** Mark selected hunk as read in Code Review panel */
  MARK_HUNK_READ: { key: "r" },

  /** Mark selected hunk as unread in Code Review panel, or undo the last read hunk in immersive review */
  MARK_HUNK_UNREAD: { key: "u" },

  /** Mark entire file (all hunks) as read in Code Review panel */
  MARK_FILE_READ: { key: "M", shift: true },

  /** Toggle hunk expand/collapse in Code Review panel */
  TOGGLE_HUNK_COLLAPSE: { key: " " },

  /** Open settings modal */
  // macOS: Cmd+, Win/Linux: Ctrl+,
  OPEN_SETTINGS: { key: ",", ctrl: true },

  /** Focus the search field in Settings (only while Settings is open) */
  // macOS: Cmd+F, Win/Linux: Ctrl+F
  FOCUS_SETTINGS_SEARCH: { key: "f", ctrl: true },

  /** Open a window for the xum server running on this Xum root (desktop only, #4846) */
  // macOS: Cmd+Shift+O, Win/Linux: Ctrl+Shift+O
  OPEN_SERVER_WINDOW: { key: "O", ctrl: true, shift: true },

  /** Open analytics dashboard */
  // macOS: Cmd+Shift+Y, Win/Linux: Ctrl+Shift+Y
  // "Y" for analYtics — Ctrl+. is reserved for CYCLE_AGENT
  OPEN_ANALYTICS: { key: "Y", ctrl: true, shift: true },

  /** Write a local "Report slowness" bundle (experiment perfFlightRecorder; no-op while off) */
  // macOS: Cmd+Option+Shift+S, Win/Linux: Ctrl+Alt+Shift+S
  // Matched by code: Option changes event.key on macOS. Shift keeps it apart from
  // SETTINGS_BACKUP_SAVE (Ctrl+Alt+S).
  REPORT_SLOWNESS: { key: "S", code: "KeyS", ctrl: true, alt: true, shift: true },

  /** Save open session tapes (experiment sessionTapes) */
  // macOS: Cmd+Option+Shift+T, Win/Linux: Ctrl+Alt+Shift+T
  // Matched by code: Option changes event.key on macOS.
  SAVE_SESSION_TAPES: { key: "T", code: "KeyT", ctrl: true, alt: true, shift: true },

  /** Reveal the session tapes folder (experiment sessionTapes) */
  // macOS: Cmd+Option+Shift+F, Win/Linux: Ctrl+Alt+Shift+F
  REVEAL_SESSION_TAPES: { key: "F", code: "KeyF", ctrl: true, alt: true, shift: true },

  /** Toggle voice input (dictation) */
  // macOS: Cmd+D, Win/Linux: Ctrl+D
  // "D" for Dictate - intuitive and available
  TOGGLE_VOICE_INPUT: { key: "d", ctrl: true },

  /** Navigate back in history */
  // macOS: Cmd+[, Win/Linux: Ctrl+[
  // Standard browser/editor back navigation
  NAVIGATE_BACK: { key: "[", ctrl: true },

  /** Navigate forward in history */
  // macOS: Cmd+], Win/Linux: Ctrl+]
  // Standard browser/editor forward navigation
  NAVIGATE_FORWARD: { key: "]", ctrl: true },

  /** Toggle notifications on response for current workspace */
  // macOS: Cmd+Shift+Comma, Win/Linux: Ctrl+Shift+Comma
  // Not Ctrl/Cmd+Shift+N: NEW_SCRATCH_CHAT owns it. Every free Ctrl+Shift+letter is a browser
  // or OS shortcut, and Ctrl+Alt+letter is AltGr on Windows layouts (this listener fires while
  // typing). `code` keeps it working when Shift turns event.key into "<".
  TOGGLE_NOTIFICATIONS: { key: ",", code: "Comma", ctrl: true, shift: true },

  TOGGLE_DRIFT_MODE: { key: "G", ctrl: true, shift: true },

  SHOW_WORKSPACE_DETAILS: { key: "D", ctrl: true, shift: true },

  SHOW_LAST_PROMPT: { key: "L", ctrl: true, shift: true },

  SETTINGS_BACKUP_SAVE: { key: "s", code: "KeyS", ctrl: true, alt: true },
  SETTINGS_BACKUP_VALIDATE: { key: "v", code: "KeyV", ctrl: true, alt: true },
  SETTINGS_BACKUP_PREVIEW: { key: "e", code: "KeyE", ctrl: true, alt: true },
  SETTINGS_BACKUP_PUSH: { key: "b", code: "KeyB", ctrl: true, alt: true },
  SETTINGS_BACKUP_RESTORE: { key: "r", code: "KeyR", ctrl: true, alt: true },
  SETTINGS_BACKUP_OVERRIDE_SECRET_SCAN: { key: "o", code: "KeyO", ctrl: true, alt: true },
  SETTINGS_BACKUP_APPROVE_COMMANDS: { key: "a", code: "KeyA", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_INSTRUCTIONS: { key: "i", code: "KeyI", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_AGENTS: { key: "g", code: "KeyG", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_SKILLS: { key: "k", code: "KeyK", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_GLOBAL_MEMORY: { key: "m", code: "KeyM", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_PREFERENCES: { key: "f", code: "KeyF", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_MCP: { key: "c", code: "KeyC", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_MCP_HEADERS: { key: "h", code: "KeyH", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_MCP_COMMANDS: { key: "d", code: "KeyD", ctrl: true, alt: true },
  // Not Ctrl+Alt+P: that is PIN_WORKSPACE, which is global.
  SETTINGS_BACKUP_TOGGLE_PROJECTS: { key: "j", code: "KeyJ", ctrl: true, alt: true },
  SETTINGS_BACKUP_TOGGLE_GLOBAL_ARTIFACTS: { key: "u", code: "KeyU", ctrl: true, alt: true },
  // Not Ctrl+Alt+P (PIN_WORKSPACE) or Ctrl+Alt+L (the lock-screen key on several desktops).
  SETTINGS_BACKUP_TOGGLE_PLUGINS: { key: "x", code: "KeyX", ctrl: true, alt: true },
  SETTINGS_BACKUP_REVIEW_PLUGINS: { key: "y", code: "KeyY", ctrl: true, alt: true },
  SETTINGS_BACKUP_CONFIRM_PLUGIN_REMOVAL: { key: "z", code: "KeyZ", ctrl: true, alt: true },

  /** Confirm action in confirmation dialogs */
  CONFIRM_DIALOG_YES: { key: "y", allowShift: true },

  /** Cancel/dismiss confirmation dialogs */
  CONFIRM_DIALOG_NO: { key: "n", allowShift: true },

  /** Toggle immersive review mode */
  TOGGLE_REVIEW_IMMERSIVE: { key: "i", shift: true },

  /**
   * Toggle the Assisted (agent-flagged hunks only) filter in the Code Review panel.
   *
   * Plain "p" (Pin filter) — chosen to avoid the global FOCUS_INPUT_A
   * collision on plain "a" and the dual-handler clash with
   * `TOGGLE_PLAN_ANNOTATE` on Shift+A. The review-panel handler already
   * gates on `isPanelFocused` + `isEditableElement`, so this single-letter
   * binding only fires when the user is genuinely in the review pane.
   */
  TOGGLE_ASSISTED_REVIEW: { key: "p" },

  /** Navigate to next file in immersive review */
  REVIEW_NEXT_FILE: { key: "l" },

  /** Navigate to previous file in immersive review */
  REVIEW_PREV_FILE: { key: "h" },

  /** Navigate to next hunk in immersive review */
  REVIEW_NEXT_HUNK: { key: "j" },

  /** Navigate to previous hunk in immersive review */
  REVIEW_PREV_HUNK: { key: "k" },

  /** Move line cursor down in immersive review */
  REVIEW_CURSOR_DOWN: { key: "ArrowDown", allowShift: true },

  /** Move line cursor up in immersive review */
  REVIEW_CURSOR_UP: { key: "ArrowUp", allowShift: true },

  /** Jump line cursor 10 lines down in immersive review */
  REVIEW_CURSOR_JUMP_DOWN: { key: "ArrowDown", ctrl: true, allowShift: true },

  /** Jump line cursor 10 lines up in immersive review */
  REVIEW_CURSOR_JUMP_UP: { key: "ArrowUp", ctrl: true, allowShift: true },

  /** Quick "I like this" feedback in immersive review */
  REVIEW_QUICK_LIKE: { key: "l", shift: true },

  /** Quick "I don't like this" feedback in immersive review */
  REVIEW_QUICK_DISLIKE: { key: "d", shift: true },

  /** Add comment in immersive review */
  REVIEW_COMMENT: { key: "c", shift: true },

  /** Toggle focus between diff and notes sidebar in immersive review */
  REVIEW_FOCUS_NOTES: { key: "Tab" },

  /** Copy the active file's full contents to the clipboard in immersive review */
  REVIEW_COPY_FILE: { key: "y" },

  // Plan tab shortcuts: only handled while focus is inside the Plan tab, like the Artifacts
  // panel's single-key shortcuts.
  /** Open the plan file in the external editor (Plan tab) */
  PLAN_TAB_EDIT: { key: "e" },
  /** Copy the plan to the clipboard (Plan tab) */
  PLAN_TAB_COPY: { key: "y" },

  /** Toggle plan annotation mode in propose_plan */
  TOGGLE_PLAN_ANNOTATE: { key: "a", shift: true },

  /**
   * Run the latest plan's primary action (Implement, or Continue in Auto in Auto mode).
   * Not while typing: only from an empty or unfocused field.
   */
  RUN_LATEST_PLAN_ACTION: { key: "Enter", alt: true },

  /** Answer the latest pending sandbox approval card. A chord, so no stray key approves. */
  RUN_OUTSIDE_SANDBOX: { key: "y", code: "KeyY", ctrl: true, alt: true, shift: true },
  DENY_OUTSIDE_SANDBOX: { key: "n", code: "KeyN", ctrl: true, alt: true, shift: true },

  /** Copy image to clipboard (scoped to image lightbox / image context menu) */
  IMAGE_COPY: { key: "c", ctrl: true },

  /** Download image (scoped to image lightbox / image context menu) */
  IMAGE_DOWNLOAD: { key: "s", ctrl: true },

  TOGGLE_POWER_MODE: { key: "F12", shift: true },
} as const;

/**
 * Create a keyboard event handler for inline edit inputs.
 * Handles Enter to save and Escape to cancel (with stopPropagation to prevent modal close).
 */
export function createEditKeyHandler(options: {
  onSave: () => void;
  onCancel: () => void;
}): (e: React.KeyboardEvent) => void {
  return (e) => {
    if (e.key === "Enter") {
      options.onSave();
    } else if (e.key === "Escape") {
      e.preventDefault();
      stopKeyboardPropagation(e);
      options.onCancel();
    }
  };
}

/**
 * Format a numbered quick-select keybind (Cmd/Ctrl+1 through Cmd/Ctrl+9).
 * Returns empty string for indices outside 0-8 range.
 * @param index Zero-based index (0 = Cmd/Ctrl+1, 8 = Cmd/Ctrl+9)
 */
export function formatNumberedKeybind(index: number): string {
  if (index < 0 || index > 8) return "";
  const num = index + 1;
  return isMac() ? `\u2318${num}` : `Ctrl+${num}`;
}

/**
 * Check if a keyboard event matches a numbered quick-select keybind (Cmd/Ctrl+1-9).
 * @returns The zero-based index (0-8) if matched, or -1 if not matched
 */
export function matchNumberedKeybind(event: KeyboardEvent): number {
  const modKey = isMac() ? event.metaKey : event.ctrlKey;
  if (!modKey) return -1;
  if (event.key < "1" || event.key > "9") return -1;
  return parseInt(event.key, 10) - 1;
}
