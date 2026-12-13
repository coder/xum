import { useEffect, useState, type KeyboardEvent } from "react";
import { Eye, Loader2, X } from "lucide-react";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { cn } from "@/common/lib/utils";
import { getErrorMessage } from "@/common/utils/errors";
import { formatDuration } from "@/common/utils/formatDuration";
import { useAPI } from "@/browser/contexts/API";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { isAbortError } from "@/browser/utils/isAbortError";
import { KEYBINDS, formatKeybind, matchesKeybind } from "@/browser/utils/ui/keybinds";
import { Tooltip, TooltipContent, TooltipTrigger } from "../Tooltip/Tooltip";
import { ACTIVITY_SHORTCUT_HINT_CLASS, ChatInputDecoration } from "../ChatPane/ChatInputDecoration";
import { formatKeyLabel } from "../Keycap/Keycap";
import { useChatActivityPanel } from "../ChatPane/chatActivityPanels";

type WatcherBadge = "Backoff" | "Running" | "Stopping" | "Waiting";

const BADGE_CLASS: Record<WatcherBadge, string> = {
  Backoff: "text-warning",
  Running: "text-success",
  Stopping: "text-warning",
  Waiting: "text-secondary",
};

function watcherBadge(watcher: WatcherListItem): WatcherBadge {
  if (watcher.stopping) return "Stopping";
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
  if (watcher.stopping) return "Cleanup pending";
  return [
    ...(watcher.nextRunAt != null && !watcher.running ? [nextRun(watcher.nextRunAt, nowMs)] : []),
    ...(watcher.failures > 0 ? [`failed ${plural(watcher.failures, "time")}`] : []),
    watcher.expiresAt != null
      ? `expires in ${untilFromNow(watcher.expiresAt, nowMs)}`
      : "no expiry",
  ].join(" · ");
}

type Watcher = WatcherListItem & { stopRequest?: "pending" | { error: string } };

function useWatchers(workspaceId: string) {
  const { api } = useAPI();
  const [watchers, setWatchers] = useState<Watcher[]>([]);
  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    const { signal } = controller;
    const consume = async () => {
      const iterator = await api.workspace.watchers.subscribe({ workspaceId }, { signal });
      for await (const event of iterator) {
        if (signal.aborted) break;
        setWatchers((current) => {
          const requests = new Map(current.map((row) => [row.name, row.stopRequest]));
          return event.watchers.map((row) => ({ ...row, stopRequest: requests.get(row.name) }));
        });
      }
    };
    consume().catch((error: unknown) => {
      if (signal.aborted || isAbortError(error)) return;
      console.warn("[watchers] subscription failed", error);
    });
    return () => controller.abort();
  }, [api, workspaceId]);

  const stop = useWatcherStop(workspaceId, (name, stopRequest) => {
    setWatchers((current) =>
      current.map((row) => (row.name === name ? { ...row, stopRequest } : row))
    );
  });
  return { watchers, stop };
}

function useWatcherStop(
  workspaceId: string,
  update: (name: string, request: Watcher["stopRequest"]) => void
) {
  const { api } = useAPI();
  return async (watcher: Watcher) => {
    if (!api || watcher.stopRequest === "pending") return;
    const name = watcher.name;
    update(name, "pending");
    try {
      const result = await api.workspace.watchers.stop({ workspaceId, name });
      update(name, result.success ? undefined : { error: result.error });
    } catch (error) {
      update(name, { error: getErrorMessage(error) });
    }
  };
}

function WatcherRows(props: { watchers: Watcher[]; stop: (watcher: Watcher) => Promise<void> }) {
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  return props.watchers.map((watcher) => (
    <WatcherRow
      key={watcher.name}
      watcher={watcher}
      detail={formatWatcherDetail(watcher, nowMs)}
      onStop={() => void props.stop(watcher)}
    />
  ));
}

function WatcherRow(props: { watcher: Watcher; detail: string; onStop: () => void }) {
  const badge = watcherBadge(props.watcher);
  const request = props.watcher.stopRequest;
  const pending = request === "pending";
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!matchesKeybind(event, KEYBINDS.WATCHER_STOP)) return;
    event.preventDefault();
    stopKeyboardPropagation(event);
    props.onStop();
  };
  return (
    <div
      data-watcher-row=""
      onKeyDown={handleKeyDown}
      tabIndex={0}
      className={cn(
        "hover:bg-hover flex items-center justify-between gap-3 rounded px-2 py-1.5",
        "focus-visible:ring-accent focus-visible:bg-hover outline-none focus-visible:ring-1",
        pending && "pointer-events-none opacity-50"
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-foreground text-xs break-words">{props.watcher.name}</div>
        <div className="text-muted counter-nums text-[10px] break-words">{props.detail}</div>
        {request != null && !pending && (
          <div role="alert" className="text-error text-xs break-words">
            Stop failed: {request.error}
          </div>
        )}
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
              disabled={pending}
              onClick={props.onStop}
              className="text-muted hover:text-error rounded p-1"
            >
              {pending ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}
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

/** The live line's watchers chip: durable bash monitors Xum keeps running across restarts. */
export function WatchersList(props: { workspaceId: string }) {
  const { watchers, stop } = useWatchers(props.workspaceId);
  const [isExpanded, setIsExpanded] = useChatActivityPanel("watchers");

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
      renderExpanded={() => <WatcherRows watchers={watchers} stop={stop} />}
    />
  );
}
