import { useEffect, useState, type KeyboardEvent } from "react";
import { Eye, Loader2, X } from "lucide-react";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { cn } from "@/common/lib/utils";
import { formatDuration } from "@/common/utils/formatDuration";
import { useAPI } from "@/browser/contexts/API";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { isAbortError } from "@/browser/utils/isAbortError";
import { KEYBINDS, formatKeybind, matchesKeybind } from "@/browser/utils/ui/keybinds";
import { Tooltip, TooltipContent, TooltipTrigger } from "../Tooltip/Tooltip";
import { ACTIVITY_SHORTCUT_HINT_CLASS, ChatInputDecoration } from "../ChatPane/ChatInputDecoration";
import { formatKeyLabel } from "../Keycap/Keycap";
import { useChatActivityPanel } from "../ChatPane/chatActivityPanels";

type WatcherBadge = "Backoff" | "Running" | "Waiting";

const BADGE_CLASS: Record<WatcherBadge, string> = {
  Backoff: "text-warning",
  Running: "text-success",
  Waiting: "text-secondary",
};

function watcherBadge(watcher: WatcherListItem): WatcherBadge {
  if (watcher.running) return "Running";
  return watcher.failures > 0 ? "Backoff" : "Waiting";
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const DAY_MS = 24 * 3_600_000;

function untilFromNow(at: string, nowMs: number): string {
  const ms = Math.max(0, Date.parse(at) - nowMs);
  return ms >= 2 * DAY_MS ? `${Math.floor(ms / DAY_MS)}d` : formatDuration(ms);
}

function nextRun(at: string, nowMs: number): string {
  return Date.parse(at) <= nowMs ? "next run due now" : `next run in ${untilFromNow(at, nowMs)}`;
}

/** e.g. "next run in 4m · failed 2 times · expires in 6d" */
export function formatWatcherDetail(watcher: WatcherListItem, nowMs: number): string {
  return [
    ...(watcher.nextRunAt != null && !watcher.running ? [nextRun(watcher.nextRunAt, nowMs)] : []),
    ...(watcher.failures > 0 ? [`failed ${plural(watcher.failures, "time")}`] : []),
    watcher.expiresAt != null
      ? `expires in ${untilFromNow(watcher.expiresAt, nowMs)}`
      : "no expiry",
  ].join(" · ");
}

/** The backend sends the full list on connect, after each watcher pass and each process change. */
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

function WatcherRow(props: {
  watcher: WatcherListItem;
  stopping: boolean;
  onStop: (name: string) => void;
}) {
  const badge = watcherBadge(props.watcher);
  return (
    <div
      data-watcher-row=""
      data-watcher-name={props.watcher.name}
      tabIndex={0}
      className={cn(
        "hover:bg-hover flex items-center justify-between gap-3 rounded px-2 py-1.5",
        "focus-visible:ring-accent focus-visible:bg-hover outline-none focus-visible:ring-1",
        props.stopping && "pointer-events-none opacity-50"
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-foreground text-xs break-words">{props.watcher.name}</div>
        <div className="text-muted counter-nums text-[10px] break-words">
          {formatWatcherDetail(props.watcher, Date.now())}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span data-watcher-badge="" className={cn("text-[10px] font-medium", BADGE_CLASS[badge])}>
          {badge}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={`Stop watcher ${props.watcher.name}`}
              disabled={props.stopping}
              onClick={() => props.onStop(props.watcher.name)}
              className="text-muted hover:text-error rounded p-1"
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
    if (!api || stopping.has(name)) return;
    setStopping((current) => new Set(current).add(name));
    try {
      const result = await api.workspace.watchers.stop({ workspaceId, name });
      if (!result.success) console.warn("[watchers] stop failed", result.error);
    } catch (error) {
      console.warn("[watchers] stop failed", error);
    } finally {
      setStopping((current) => new Set([...current].filter((entry) => entry !== name)));
    }
  };
  return { stopping, stop };
}

/** The watcher whose row (or one of its controls) has focus when the stop key is pressed. */
function watcherStoppedByKey(event: KeyboardEvent<HTMLElement>): string | undefined {
  if (!matchesKeybind(event, KEYBINDS.WATCHER_STOP) || !(event.target instanceof HTMLElement)) {
    return undefined;
  }
  return event.target.closest<HTMLElement>("[data-watcher-row]")?.dataset.watcherName;
}

/** The live line's watchers chip: durable bash monitors Xum keeps running across restarts. */
export function WatchersList(props: { workspaceId: string }) {
  const watchers = useWatchers(props.workspaceId);
  const [isExpanded, setIsExpanded] = useChatActivityPanel("watchers");
  const { stopping, stop } = useWatcherStop(props.workspaceId);

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const name = watcherStoppedByKey(event);
    if (name == null) return;
    event.preventDefault();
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
      panelMeta="Xum keeps these running across restarts."
      panelKeybind={KEYBINDS.OPEN_WATCHERS_PANEL}
      panelFooter={`${formatKeyLabel(KEYBINDS.WATCHER_STOP.key)} stop · ${formatKeyLabel(KEYBINDS.CANCEL.key)} close`}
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
        watchers.map((watcher) => (
          <WatcherRow
            key={watcher.name}
            watcher={watcher}
            stopping={stopping.has(watcher.name)}
            onStop={(name) => void stop(name)}
          />
        ))
      }
    />
  );
}
