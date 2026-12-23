import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Play } from "lucide-react";
import { useLiveAPI } from "@/browser/contexts/API";
import { useOptionalWorkspaceMetadata } from "@/browser/contexts/WorkspaceContext";
import { MarkdownCore } from "@/browser/features/Messages/MarkdownCore";
import { PlanMarkdownContainer } from "@/browser/features/Messages/MarkdownRenderer";
import { useCopyToClipboard } from "@/browser/hooks/useCopyToClipboard";
import { readPersistedState, updatePersistedState } from "@/browser/hooks/usePersistedState";
import { useOptionalWorkspaceSidebarState } from "@/browser/stores/WorkspaceStore";
import { showFeedbackToast } from "@/browser/utils/feedbackToast";
import { NO_RUNNABLE_PLAN_MESSAGE, runLatestPlanAction } from "@/browser/utils/latestPlanAction";
import { openInEditor } from "@/browser/utils/openInEditor";
import {
  isCommandPaletteTarget,
  isEditableElement,
  KEYBINDS,
  matchesKeybind,
} from "@/browser/utils/ui/keybinds";
import { getPlanTabScrollTopKey } from "@/common/constants/storage";
import { getErrorMessage } from "@/common/utils/errors";
import { TAB_ICONS } from "./Tabs/tabIcons";
import { usePlanFile } from "./usePlanFile";

interface PlanTabProps {
  workspaceId: string;
  /** Set when a shortcut opened the tab: the panel takes focus so its single-key shortcuts work. */
  autoFocus?: boolean;
  onAutoFocusConsumed?: () => void;
}

/**
 * The right sidebar's Plan tab: the workspace's plan file, next to the chat instead of in a
 * modal, with the plan card's main actions. Keyed by workspace, so another workspace starts
 * from an empty body instead of showing the previous plan while its own loads.
 */
export const PlanTab: React.FC<PlanTabProps> = (props) => (
  <PlanTabBody
    key={props.workspaceId}
    workspaceId={props.workspaceId}
    autoFocus={props.autoFocus}
    onAutoFocusConsumed={props.onAutoFocusConsumed}
  />
);

/** The plan reader's wording for a workspace without a plan (getWorkspacePlanContent). */
const NO_PLAN_ERROR_PREFIX = "Plan file not found";

function normalizeScrollTop(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

const ACTION_CLASS =
  "text-subtle hover:text-foreground inline-flex items-center gap-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50";

function PlanTabBody(props: PlanTabProps) {
  const api = useLiveAPI();
  const runtimeConfig = useOptionalWorkspaceMetadata()?.workspaceMetadata.get(
    props.workspaceId
  )?.runtimeConfig;

  // The plan has no push channel, so it is re-read at the moments it can have changed: a turn
  // ending (the plan agent writes the file during its turn) and the window regaining focus
  // (an external editor).
  const [refreshKey, setRefreshKey] = useState(0);
  const isStreaming = useOptionalWorkspaceSidebarState(props.workspaceId)?.canInterrupt === true;
  const [wasStreaming, setWasStreaming] = useState(isStreaming);
  if (wasStreaming !== isStreaming) {
    setWasStreaming(isStreaming);
    if (!isStreaming) setRefreshKey((key) => key + 1);
  }
  useEffect(() => {
    const handleFocus = () => setRefreshKey((key) => key + 1);
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, []);

  const { isLoading, error, content, path } = usePlanFile(props.workspaceId, refreshKey);
  const { copied, copyToClipboard } = useCopyToClipboard();
  const hasPlan = content !== null && content.length > 0;

  // Leaving the workspace or switching tabs unmounts this body: keep the plan's scroll offset
  // per workspace. The ref starts from the saved offset, so an unmount before the plan rendered
  // (a slow read, no client) saves it back unchanged; scrolling updates it, unmount saves it,
  // and the restore runs once the plan renders (the body has its height only then). A re-read
  // keeps the body, so its offset stays. A body mounted in a hidden sidebar (the narrow
  // layout's `display: none`, shown full-screen later without a remount) has no layout box, and
  // setting scrollTop there does nothing: the restore then waits until the body gets one.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [savedScrollTop] = useState(() =>
    normalizeScrollTop(readPersistedState<unknown>(getPlanTabScrollTopKey(props.workspaceId), 0))
  );
  const scrollTopRef = useRef(savedScrollTop);
  useEffect(() => {
    const body = bodyRef.current;
    if (!hasPlan || body == null) return;
    const restore = () => {
      body.scrollTop = scrollTopRef.current;
    };
    if (body.getClientRects().length > 0 || typeof ResizeObserver === "undefined") {
      restore();
      return;
    }
    const observer = new ResizeObserver(() => {
      if (body.getClientRects().length === 0) return;
      observer.disconnect();
      restore();
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [hasPlan]);
  useEffect(() => {
    return () => {
      updatePersistedState<number>(
        getPlanTabScrollTopKey(props.workspaceId),
        scrollTopRef.current,
        0
      );
    };
  }, [props.workspaceId]);

  const handleImplement = async () => {
    const outcome = runLatestPlanAction(props.workspaceId);
    if (outcome === null) {
      showFeedbackToast({ type: "error", message: NO_RUNNABLE_PLAN_MESSAGE });
      return;
    }
    // The plan card shows a failure under itself, but the narrow layout's full-screen sidebar
    // covers the transcript: without this the button would seem to do nothing.
    const error = await outcome;
    if (error !== null) showFeedbackToast({ type: "error", message: error });
  };

  // One editor launch at a time: a second press (or click) while one is in flight would open
  // another editor window, or another placeholder window in a browser.
  const editorLaunchRef = useRef(false);
  const handleOpenInEditor = async () => {
    if (path === null || editorLaunchRef.current) return;
    editorLaunchRef.current = true;
    try {
      const result = await openInEditor({
        api,
        workspaceId: props.workspaceId,
        targetPath: path,
        runtimeConfig,
        isFile: true,
      });
      if (!result.success) {
        showFeedbackToast({ type: "error", message: result.error ?? "Failed to open editor" });
      }
    } catch (error) {
      // Editor discovery for a remote or devcontainer workspace rejects when the connection
      // drops mid-call; the user still needs to hear why nothing opened.
      showFeedbackToast({ type: "error", message: getErrorMessage(error) });
    } finally {
      editorLaunchRef.current = false;
    }
  };

  const handleCopy = () => {
    if (hasPlan) void copyToClipboard(content ?? "");
  };

  // Opened by its shortcut: take focus so the single-key shortcuts below work at once. Never
  // from the command palette, which renders no modal dialog but keeps its keystrokes: checked
  // here, where focus moves, so every way of requesting it (the open shortcut, a Ctrl/Cmd+1-9
  // tab switch, the Stats row) is covered.
  const panelRef = useRef<HTMLDivElement>(null);
  // Read before the effect: calling it as `props.onAutoFocusConsumed()` would make the whole
  // props object a dependency.
  const onAutoFocusConsumed = props.onAutoFocusConsumed;
  useEffect(() => {
    if (props.autoFocus !== true) return;
    if (!isCommandPaletteTarget(document.activeElement)) panelRef.current?.focus();
    onAutoFocusConsumed?.();
  }, [props.autoFocus, onAutoFocusConsumed]);

  // Single-key shortcuts while focus is inside the tab, never from a text field.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // A held key auto-repeats; that is not another request.
    if (event.repeat || isEditableElement(event.target)) return;
    if (matchesKeybind(event, KEYBINDS.PLAN_TAB_EDIT)) {
      if (path === null) return;
      event.preventDefault();
      void handleOpenInEditor();
    } else if (matchesKeybind(event, KEYBINDS.PLAN_TAB_COPY)) {
      if (!hasPlan) return;
      event.preventDefault();
      handleCopy();
    }
  };

  return (
    <div
      ref={panelRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="flex h-full min-h-0 flex-col"
      data-testid="plan-tab"
    >
      <div className="border-border-primary flex flex-col gap-1 border-b px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-foreground inline-flex items-center gap-1.5 text-xs font-medium">
            <TAB_ICONS.plan className="h-3.5 w-3.5 shrink-0" />
            Plan
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              className={ACTION_CLASS}
              onClick={() => void handleImplement()}
              disabled={!hasPlan}
            >
              <Play className="h-3 w-3" />
              Implement
            </button>
            <button
              type="button"
              className={ACTION_CLASS}
              onClick={() => void handleOpenInEditor()}
              disabled={path === null}
            >
              <ExternalLink className="h-3 w-3" />
              Edit
            </button>
            <button type="button" className={ACTION_CLASS} onClick={handleCopy} disabled={!hasPlan}>
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        {path && (
          <code className="text-muted truncate font-mono text-[10px]" data-testid="plan-tab-path">
            {path}
          </code>
        )}
      </div>

      <div
        ref={bodyRef}
        className="min-h-0 flex-1 overflow-y-auto p-3"
        data-testid="plan-tab-body"
        onScroll={(event) => {
          scrollTopRef.current = normalizeScrollTop(event.currentTarget.scrollTop);
        }}
      >
        {error ? (
          <div className="flex flex-col gap-2">
            <div className="text-muted text-[11px] italic" data-testid="plan-tab-error">
              {error}
            </div>
            {error.startsWith(NO_PLAN_ERROR_PREFIX) && (
              <div className="text-muted text-[11px]">
                Switch to the Plan agent and ask for a plan; it shows here as the agent writes it.
              </div>
            )}
          </div>
        ) : isLoading ? (
          <div className="text-muted text-[11px] italic">Loading plan…</div>
        ) : content !== null ? (
          hasPlan ? (
            <PlanMarkdownContainer>
              {/* Keyed by the text: a reload replaces the plan in place, and Streamdown's
                  elements re-render only when their source position changes, so an edit that
                  keeps the positions would otherwise stay stale on screen. */}
              <MarkdownCore key={content} content={content} />
            </PlanMarkdownContainer>
          ) : (
            <div className="text-muted text-[11px] italic">Plan file is empty</div>
          )
        ) : (
          <div className="text-muted text-[11px] italic">No plan loaded</div>
        )}
      </div>
    </div>
  );
}
