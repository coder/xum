import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { Eye, Loader2, X } from "lucide-react";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { cn } from "@/common/lib/utils";
import { formatDuration } from "@/common/utils/formatDuration";
import { useAPI } from "@/browser/contexts/API";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { isAbortError } from "@/browser/utils/isAbortError";
import { formatRelativeTimeCompact } from "@/browser/utils/ui/dateTime";
import { KEYBINDS, formatKeybind, matchesKeybind } from "@/browser/utils/ui/keybinds";
import { Tooltip, TooltipContent, TooltipTrigger } from "../Tooltip/Tooltip";
import { ACTIVITY_SHORTCUT_HINT_CLASS, ChatInputDecoration } from "../ChatPane/ChatInputDecoration";
import { formatKeyLabel } from "../Keycap/Keycap";
import { useChatActivityPanel } from "../ChatPane/chatActivityPanels";

const DAY_MS = 24 * 60 * 60 * 1000;

type WatcherBadge = "Paused" | "Backoff" | "Running" | "Waiting";

const BADGE_CLASS: Record<WatcherBadge, string> = {
  Paused: "text-muted",
  Backoff: "text-warning",
  Running: "text-success",
  Waiting: "text-secondary",
};

export function watcherBadge(watcher: WatcherListItem): WatcherBadge {
  if (watcher.state === "paused") return "Paused";
  if (watcher.failures > 0) return "Backoff";
  return watcher.running ? "Running" : "Waiting";
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** 10m, 2h, 6d: coarse spans for a row that has little room. */
function formatSpan(ms: number): string {
  return ms >= DAY_MS ? `${Math.round(ms / DAY_MS)}d` : formatDuration(ms);
}

function scheduleParts(watcher: WatcherListItem): string[] {
  if (watcher.everySecs == null) {
    // Only a live run has a start to show: a paused or restarting watcher has none.
    return watcher.runStartedAt == null
      ? ["kept alive"]
      : ["kept alive", `started ${formatRelativeTimeCompact(Date.parse(watcher.runStartedAt))}`];
  }
  const every = `every ${formatSpan(watcher.everySecs * 1000)}`;
  return watcher.lastExitAt == null
    ? [every]
    : [every, `last run ${formatRelativeTimeCompact(Date.parse(watcher.lastExitAt))}`];
}

function pausedPart(watcher: WatcherListItem): string[] {
  if (watcher.pausedBy === "archive") return ["paused while archived"];
  return watcher.pausedBy === "wake-cap" ? ["paused at the daily wake limit"] : [];
}

function wakesPart(watcher: WatcherListItem): string {
  const wakes = plural(watcher.wakes, "wake");
  return watcher.wakesLast24h > 0 && watcher.wakesLast24h < watcher.wakes
    ? `${wakes} (${watcher.wakesLast24h} in 24h)`
    : wakes;
}

function expiryPart(watcher: WatcherListItem): string {
  if (watcher.expiresAt == null) return "no expiry";
  return `expires in ${formatSpan(Math.max(0, Date.parse(watcher.expiresAt) - Date.now()))}`;
}

/** e.g. "every 10m · last run 4m ago · 3 wakes · no expiry" */
export function formatWatcherDetail(watcher: WatcherListItem): string {
  return [
    ...pausedPart(watcher),
    ...scheduleParts(watcher),
    ...(watcher.failures > 0 ? [`failed ${plural(watcher.failures, "time")}`] : []),
    wakesPart(watcher),
    expiryPart(watcher),
  ].join(" · ");
}

/** The workspace's durable watchers: the backend sends the full list on connect and per change. */
function useWatchers(workspaceId: string): WatcherListItem[] {
  const { api } = useAPI();
  const [watchers, setWatchers] = useState<WatcherListItem[]>([]);
  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    const { signal } = controller;
    const consume = async () => {
      const iterator = await api.workspace.watchers.subscribe({ workspaceId }, { signal });
      for await (const event of iterator) {
        if (signal.aborted) break;
        setWatchers(event.watchers);
      }
    };
    consume().catch((error: unknown) => {
      if (signal.aborted || isAbortError(error)) return;
      console.warn("[watchers] subscription failed", error);
    });
    return () => controller.abort();
  }, [api, workspaceId]);
  return watchers;
}

/** Ages and countdowns read the clock, and no snapshot arrives while a watcher just runs. */
function WatcherDetail(props: { watcher: WatcherListItem }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(interval);
  }, []);
  return (
    <div className="text-muted counter-nums truncate text-[10px]">
      {formatWatcherDetail(props.watcher)}
    </div>
  );
}

function WatcherRow(props: {
  watcher: WatcherListItem;
  stopping: boolean;
  onStop: (name: string) => void;
  onFocus: () => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
}) {
  const badge = watcherBadge(props.watcher);
  return (
    <div
      data-watcher-row=""
      data-watcher-name={props.watcher.name}
      tabIndex={0}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      className={cn(
        "hover:bg-hover flex items-center justify-between gap-3 rounded px-2 py-1.5",
        "focus-visible:ring-accent focus-visible:bg-hover outline-none focus-visible:ring-1",
        "transition-colors",
        props.stopping && "pointer-events-none opacity-50"
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-foreground truncate text-xs">{props.watcher.name}</div>
        <WatcherDetail watcher={props.watcher} />
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className={cn("text-[10px] font-medium", BADGE_CLASS[badge])}>{badge}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={`Stop watcher ${props.watcher.name}`}
              disabled={props.stopping}
              onClick={() => props.onStop(props.watcher.name)}
              className="text-muted hover:text-error rounded p-1 transition-colors"
            >
              {props.stopping ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}
            </button>
          </TooltipTrigger>
          <TooltipContent>
            Stop watcher
            <kbd className={ACTIVITY_SHORTCUT_HINT_CLASS}>
              {formatKeybind(KEYBINDS.WATCHER_STOP)}
            </kbd>
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

/** Stops watchers by name; `stopping` holds the names whose stop is still in flight. */
function useWatcherStop(workspaceId: string) {
  const { api } = useAPI();
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());

  const stop = async (name: string) => {
    if (!api) return;
    setStopping((current) => new Set(current).add(name));
    try {
      const result = await api.workspace.watchers.stop({ workspaceId, name });
      if (!result.success) console.warn("[watchers] stop failed", result.error);
    } catch (error) {
      console.warn("[watchers] stop failed", error);
    } finally {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(name);
        return next;
      });
    }
  };

  return { stopping, stop };
}

interface FocusedRow {
  name: string;
  index: number;
}

/** Whether focus fell to the body, not moved by the user elsewhere meanwhile. */
function focusDropped(): boolean {
  return document.activeElement == null || document.activeElement === document.body;
}

/** Focuses the row at `index`, clamped to the rows that exist. */
function focusRowAt(list: HTMLElement | null, index: number): void {
  const rows = list?.querySelectorAll<HTMLElement>("[data-watcher-row]");
  if (!rows || rows.length === 0) return;
  rows[Math.min(index, rows.length - 1)].focus();
}

/** Only a removed row keeps the focus record, for the removal effect. */
function forgetUnlessRemoved(
  focusedRowRef: { current: FocusedRow | null },
  event: FocusEvent<HTMLElement>
): void {
  if (event.relatedTarget != null || event.currentTarget.isConnected) {
    focusedRowRef.current = null;
  }
}

/**
 * When a stop removes the focused row, focus moves to the row now at its index, or to the last
 * row when it was last, as in the background-bashes list, instead of dropping to the body.
 */
function useRowFocusAfterRemoval(names: readonly string[]) {
  const listRef = useRef<HTMLDivElement>(null);
  const focusedRowRef = useRef<FocusedRow | null>(null);

  const namesKey = names.join("\u0000");
  useEffect(() => {
    const removed = focusedRowRef.current;
    if (removed == null || namesKey.split("\u0000").includes(removed.name)) return;
    focusedRowRef.current = null;
    if (focusDropped()) focusRowAt(listRef.current, removed.index);
  }, [namesKey]);

  const rowFocusHandlers = (name: string, index: number) => ({
    onFocus: () => {
      focusedRowRef.current = { name, index };
    },
    onBlur: (event: FocusEvent<HTMLElement>) => forgetUnlessRemoved(focusedRowRef, event),
  });

  return { listRef, rowFocusHandlers };
}

/** The watcher whose row (or one of its controls) has focus when the stop key is pressed. */
function watcherStoppedByKey(event: KeyboardEvent<HTMLElement>): string | null {
  if (!matchesKeybind(event, KEYBINDS.WATCHER_STOP)) return null;
  const row =
    event.target instanceof HTMLElement
      ? event.target.closest<HTMLElement>("[data-watcher-row]")
      : null;
  return row?.dataset.watcherName ?? null;
}

/** The live line's watchers chip: durable bash monitors that Xum keeps alive through a restart. */
export function WatchersList(props: { workspaceId: string }) {
  const watchers = useWatchers(props.workspaceId);
  const [isExpanded, setIsExpanded] = useChatActivityPanel("watchers");
  const { stopping, stop } = useWatcherStop(props.workspaceId);
  const { listRef, rowFocusHandlers } = useRowFocusAfterRemoval(
    watchers.map((watcher) => watcher.name)
  );

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const name = watcherStoppedByKey(event);
    if (name == null || stopping.has(name)) return;
    event.preventDefault();
    // Keeps window-level handlers from also acting on the key.
    stopKeyboardPropagation(event);
    void stop(name);
  };

  const count = watchers.length;
  if (count === 0) return null;
  const label = plural(count, "watcher");

  return (
    <ChatInputDecoration
      expanded={isExpanded}
      onToggle={() => setIsExpanded((prev) => !prev)}
      contentClassName="max-h-48 space-y-1.5 overflow-y-auto py-2"
      dataComponent="WatchersList"
      activityId="watchers"
      chipLabel={label}
      chip={
        <>
          <Eye className="size-3.5 shrink-0" />
          <span className="counter-nums">{count}</span>
        </>
      }
      panelTitle="Watchers"
      panelMeta="Xum keeps these alive through a restart."
      panelKeybind={KEYBINDS.OPEN_WATCHERS_PANEL}
      panelFooter={`${formatKeyLabel(KEYBINDS.WATCHER_STOP.key)} stop · ${formatKeyLabel(KEYBINDS.CANCEL.key)} close`}
      contentRef={listRef}
      onContentKeyDown={handleListKeyDown}
      tab={
        <>
          <Eye className="size-4 shrink-0" />
          <span>Watchers</span>
          <span className="counter-nums text-muted">{count}</span>
        </>
      }
      summary={
        <>
          <Eye className="text-muted group-hover:text-secondary size-3.5 transition-colors" />
          <span className="text-muted group-hover:text-secondary counter-nums transition-colors">
            {label}
          </span>
        </>
      }
      renderExpanded={() =>
        watchers.map((watcher, index) => (
          <WatcherRow
            key={watcher.name}
            watcher={watcher}
            stopping={stopping.has(watcher.name)}
            onStop={(name) => void stop(name)}
            {...rowFocusHandlers(watcher.name, index)}
          />
        ))
      }
    />
  );
}
