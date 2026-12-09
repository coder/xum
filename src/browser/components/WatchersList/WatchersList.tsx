import { useEffect, useState } from "react";
import { Eye, Loader2, X } from "lucide-react";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { cn } from "@/common/lib/utils";
import { formatDuration } from "@/common/utils/formatDuration";
import { useAPI } from "@/browser/contexts/API";
import { isAbortError } from "@/browser/utils/isAbortError";
import { formatRelativeTimeCompact } from "@/browser/utils/ui/dateTime";
import { KEYBINDS } from "@/browser/utils/ui/keybinds";
import { Tooltip, TooltipContent, TooltipTrigger } from "../Tooltip/Tooltip";
import { ChatInputDecoration } from "../ChatPane/ChatInputDecoration";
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

function WatcherRow(props: {
  watcher: WatcherListItem;
  stopping: boolean;
  onStop: (name: string) => void;
}) {
  const badge = watcherBadge(props.watcher);
  return (
    <div
      className={cn(
        "hover:bg-hover flex items-center justify-between gap-3 rounded px-2 py-1.5 transition-colors",
        props.stopping && "pointer-events-none opacity-50"
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-foreground truncate text-xs">{props.watcher.name}</div>
        <div className="text-muted counter-nums truncate text-[10px]">
          {formatWatcherDetail(props.watcher)}
        </div>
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
          <TooltipContent>Stop watcher</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

/** The live line's watchers chip: durable bash monitors that Xum keeps alive through a restart. */
export function WatchersList(props: { workspaceId: string }) {
  const { api } = useAPI();
  const watchers = useWatchers(props.workspaceId);
  const [isExpanded, setIsExpanded] = useChatActivityPanel("watchers");
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());

  const handleStop = async (name: string) => {
    if (!api) return;
    setStopping((current) => new Set(current).add(name));
    try {
      const result = await api.workspace.watchers.stop({ workspaceId: props.workspaceId, name });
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
            onStop={(name) => void handleStop(name)}
          />
        ))
      }
    />
  );
}
