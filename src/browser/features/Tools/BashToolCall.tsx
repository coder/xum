import React, { useLayoutEffect, useRef, useState } from "react";
import { FileText, Info, Layers } from "lucide-react";
import type { BashToolArgs, BashToolResult } from "@/common/types/tools";
import { bashForegroundDeadlineSecs, bashInput, bashIntent } from "@/common/utils/tools/bashInput";
import {
  ToolContainer,
  ToolHeader,
  ExpandIcon,
  StatusIndicator,
  ToolDetails,
  DetailSection,
  DetailLabel,
  DetailContent,
  ToolIcon,
  ErrorBox,
  ExitCodeBadge,
} from "./Shared/ToolPrimitives";
import {
  useToolExpansion,
  getNestedToolStatus,
  getStatusDisplay,
  normalizeToolResultForRendering,
  type ToolStatus,
} from "./Shared/toolUtils";
import type { NestedToolCall } from "./Shared/codeExecutionTypes";
import { formatDuration } from "@/common/utils/formatDuration";
import { cn } from "@/common/lib/utils";
import { ElapsedTimeDisplay } from "./Shared/ElapsedTimeDisplay";
import { useBashSandboxApproval, useBashToolLiveOutput } from "@/browser/stores/WorkspaceStore";
import { useForegroundBashToolCallIds } from "@/browser/stores/BackgroundBashStore";
import { useBackgroundBashActions } from "@/browser/contexts/BackgroundBashContext";
import { useChatHostContext } from "@/browser/contexts/ChatHostContext";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/browser/components/Tooltip/Tooltip";
import { buildBashCollapsedSummary } from "./bashCollapsedSummary";
import { useBashCollapsedSummaryMode } from "./BashCollapsedSummaryModeContext";
import { BackgroundBashOutputDialog } from "@/browser/components/BackgroundBashOutputDialog/BackgroundBashOutputDialog";
import { SandboxApprovalCard, SandboxBadge } from "./SandboxApprovalCard";
import { describeSandboxDenials } from "./sandboxDenialSummary";
import { AttachedFiles } from "./AttachFileToolCall";
import { GenericToolCall } from "./GenericToolCall";

interface BashToolCallProps {
  workspaceId?: string;
  toolCallId?: string;
  args: BashToolArgs;
  result?: BashToolResult;
  status?: ToolStatus;
  startedAt?: number;
  /** Bash-only: the `xum tool` calls this bash call made (from the side log). */
  nestedCalls?: NestedToolCall[];
}

interface StoredBashToolCallProps extends Omit<BashToolCallProps, "args"> {
  /** The input as stored, in any shape bashInput reads. */
  args: unknown;
}

type BashLiveOutputView = NonNullable<ReturnType<typeof useBashToolLiveOutput>>;

const EMPTY_LIVE_OUTPUT: BashLiveOutputView = {
  stdout: "",
  stderr: "",
  combined: "",
  truncated: false,
};

/**
 * A blocking tool_pre or plugin tool.execute.before hook returns `{ error }` without `success`
 * (#6044): that shape is model-visible and replayed, so the card reads the reason from any
 * non-empty `error` instead of requiring `success: false`. The shared normalizer unwraps the SDK
 * JSON container (`{ type: "json", value }`); the object check keeps a primitive result (0,
 * false) from throwing in the `in` check below.
 */
function getResultErrorText(result: BashToolResult | undefined): string | null {
  const normalizedResult: unknown = normalizeToolResultForRendering(result);
  const errorText: unknown =
    typeof normalizedResult === "object" && normalizedResult !== null && "error" in normalizedResult
      ? normalizedResult.error
      : undefined;
  return typeof errorText === "string" && errorText.length > 0 ? errorText : null;
}

function SandboxDenialBadge(props: { summary: string | null }) {
  return props.summary === null ? null : <SandboxBadge label="Sandbox" className="ml-2" />;
}

/** Shown collapsed too: it explains the badge and why the command failed. */
function SandboxDenialFooter(props: { summary: string | null }) {
  if (props.summary === null) return null;
  return (
    <div className="text-warning mt-1 font-sans text-[11px] wrap-anywhere">{props.summary}</div>
  );
}

/**
 * Bash-only: one plain line per `xum tool` call this bash call made, its tool and status, shown
 * collapsed too. A bridged call gets no card of its own: a question's form is in the dock above
 * the chat input, and the files an attach_file call showed the user are under its line.
 */
function BridgeCallList(props: { calls: NestedToolCall[] | undefined; interrupted: boolean }) {
  if (props.calls === undefined || props.calls.length === 0) return null;
  return (
    <ul aria-label="xum tool calls" className="mt-1 space-y-0.5 pl-5">
      {props.calls.map((call) => {
        const status = getNestedToolStatus(call.state, call.output, props.interrupted, call.failed);
        return (
          <li key={call.toolCallId} className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-muted min-w-0 truncate">xum tool {call.toolName}</span>
              <StatusIndicator status={status}>{getStatusDisplay(status)}</StatusIndicator>
            </div>
            {call.toolName === "attach_file" && <AttachedFiles result={call.output} />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Where the call runs and how long it may: a bash-only call starts in the background at
 * async_after_ms 0 and moves there later otherwise, with no kill deadline; a flat call keeps its
 * stored run_in_background, also after a send to background.
 */
function describeBashRun(args: BashToolArgs, backgroundProcessId: string | null) {
  const isBackground =
    args.async_after_ms != null
      ? args.async_after_ms === 0 || backgroundProcessId !== null
      : (args.run_in_background ?? Boolean(backgroundProcessId));
  const deadlineSecs = bashForegroundDeadlineSecs(args);
  const timeoutLabel = deadlineSecs === undefined ? null : `timeout: ${deadlineSecs}s`;
  return { isBackground, timeoutLabel, durationSeparator: timeoutLabel === null ? "" : " • " };
}

/** The bash card for a stored input: maps it once to the internal view the card reads. */
export function StoredBashToolCall(props: StoredBashToolCallProps) {
  const args = bashInput(props.args);
  // The card picker routes an input bashInput cannot read to the generic card already.
  if (args === null) {
    return (
      <GenericToolCall
        toolName="bash"
        args={props.args}
        result={props.result}
        status={props.status}
        workspaceId={props.workspaceId}
        toolCallId={props.toolCallId}
      />
    );
  }
  return <BashToolCall {...props} args={args} />;
}

export const BashToolCall: React.FC<BashToolCallProps> = ({
  workspaceId,
  toolCallId,
  args,
  result,
  status = "pending",
  startedAt,
  nestedCalls,
}) => {
  // Bash uses the per-workspace sticky auto-expand preference like every other tool
  // (via useToolExpansion), keyed by tool name. It no longer special-cases the latest
  // streaming command; live output still renders below when the row is expanded.
  const { expanded, toggleExpanded } = useToolExpansion();
  const [outputDialogOpen, setOutputDialogOpen] = useState(false);
  const bashCollapsedSummaryMode = useBashCollapsedSummaryMode();

  const resultHasOutput = typeof result?.output === "string";
  const shouldTrackLiveBashState = Boolean(
    workspaceId &&
    toolCallId &&
    (status === "executing" || (status === "completed" && !resultHasOutput))
  );

  const foregroundBashToolCallIds = useForegroundBashToolCallIds(
    status === "executing" ? workspaceId : undefined
  );
  const { sendToBackground } = useBackgroundBashActions();
  // Hosts that cannot send a foreground bash to the background (the VS Code webview) hide the
  // control instead of offering an action their bridge refuses.
  const { uiSupport } = useChatHostContext();
  const canHostSendToBackground = uiSupport.bashForegroundControls === "supported";
  // Hosts without the output dialog hide its button.
  const canViewOutput = uiSupport.backgroundBashOutput === "supported";

  // Set while the backend waits for the user to let this call run once outside the sandbox.
  const sandboxApproval = useBashSandboxApproval(workspaceId, toolCallId);

  const liveOutput = useBashToolLiveOutput(
    shouldTrackLiveBashState ? workspaceId : undefined,
    shouldTrackLiveBashState ? toolCallId : undefined
  );

  const outputRef = useRef<HTMLPreElement>(null);
  const outputPinnedRef = useRef(true);

  const updatePinned = (el: HTMLPreElement) => {
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    outputPinnedRef.current = distanceToBottom < 40;
  };

  const liveOutputView = liveOutput ?? EMPTY_LIVE_OUTPUT;
  const combinedLiveOutput = liveOutputView.combined;

  const resultError = getResultErrorText(result);

  const isPending = status === "executing" || status === "pending";
  const backgroundProcessId =
    result && "backgroundProcessId" in result ? result.backgroundProcessId : null;
  const { isBackground, timeoutLabel, durationSeparator } = describeBashRun(
    args,
    backgroundProcessId
  );
  const intent = bashIntent(args);

  const bashCollapsedSummary = buildBashCollapsedSummary({
    args,
    result,
    isBackground,
    mode: bashCollapsedSummaryMode,
  });
  const showsDurationInCollapsedSummary = bashCollapsedSummary.kind === "intent-command";

  // Override status for backgrounded processes: the aggregator sees success=true and marks "completed",
  // but for a foreground→background migration we want to show "backgrounded"
  const effectiveStatus: ToolStatus =
    status === "completed" && backgroundProcessId !== null ? "backgrounded" : status;

  const showLiveOutput =
    !isBackground && (status === "executing" || (Boolean(liveOutput) && !resultHasOutput));

  useLayoutEffect(() => {
    const el = outputRef.current;
    if (!el || !expanded || !showLiveOutput) return;
    if (outputPinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [combinedLiveOutput, expanded, showLiveOutput]);

  const canSendToBackground = Boolean(
    toolCallId && workspaceId && foregroundBashToolCallIds.has(toolCallId)
  );
  const handleSendToBackground =
    canHostSendToBackground && toolCallId && workspaceId
      ? () => {
          sendToBackground(toolCallId);
        }
      : undefined;
  const truncatedInfo = result && "truncated" in result ? result.truncated : undefined;
  const note = result && "note" in result ? result.note : undefined;

  const isBackgroundResult = backgroundProcessId !== null;
  const completedOutput = isBackgroundResult ? undefined : result?.output;
  const completedHasOutput = typeof completedOutput === "string" && completedOutput.length > 0;
  const showCompletedOutputSection = !isBackgroundResult && (completedHasOutput || Boolean(note));
  const sandboxDenialSummary = describeSandboxDenials(result);

  if (sandboxApproval) {
    // The script the backend runs, which a plugin hook may have rewritten: not args.script.
    return <SandboxApprovalCard {...sandboxApproval} />;
  }

  return (
    <ToolContainer expanded={expanded}>
      <ToolHeader onClick={toggleExpanded}>
        <ExpandIcon expanded={expanded}>▶</ExpandIcon>
        <ToolIcon toolName="bash" />
        {bashCollapsedSummary.kind === "intent-command" ? (
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="text-text truncate">{bashCollapsedSummary.intent}</span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="text-muted font-monospace min-w-0 flex-1 truncate text-[10px]">
                {bashCollapsedSummary.command}
              </span>
              {!isBackground && (
                <span
                  className={cn(
                    "shrink-0 text-[10px] tabular-nums whitespace-nowrap [@container(max-width:500px)]:hidden",
                    isPending ? "text-pending" : "text-text-secondary"
                  )}
                >
                  {bashCollapsedSummary.durationLabel ? (
                    <>for {bashCollapsedSummary.durationLabel}</>
                  ) : (
                    <>
                      {timeoutLabel}
                      <ElapsedTimeDisplay
                        startedAt={startedAt}
                        isActive={isPending}
                        prefix="for "
                        separator={durationSeparator}
                      />
                    </>
                  )}
                </span>
              )}
            </span>
          </span>
        ) : bashCollapsedSummary.kind === "intent" ? (
          <span className="text-text max-w-96 truncate">{bashCollapsedSummary.intent}</span>
        ) : (
          <span className="text-text font-monospace max-w-96 truncate">
            {bashCollapsedSummary.command}
          </span>
        )}
        {isBackground && backgroundProcessId && workspaceId && canViewOutput && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setOutputDialogOpen(true);
                }}
                aria-label="View output"
                className="text-muted hover:text-secondary ml-2 rounded p-1 transition-colors"
              >
                <FileText size={12} />
              </button>
            </TooltipTrigger>
            <TooltipContent>View output</TooltipContent>
          </Tooltip>
        )}
        {isBackground && (
          // Background mode: show icon and display name
          <span className="text-muted ml-2 flex items-center gap-1 text-[10px] whitespace-nowrap">
            <Layers size={10} />
            {args.display_name}
          </span>
        )}
        {!isBackground && !showsDurationInCollapsedSummary && (
          // Normal mode: show timeout and duration
          <span
            className={cn(
              "ml-2 text-[10px] tabular-nums whitespace-nowrap [@container(max-width:500px)]:hidden",
              isPending ? "text-pending" : "text-text-secondary"
            )}
          >
            {timeoutLabel}
            {/* Kernel-mode nested reloads reconstruct partial results without
                wall_duration_ms/exitCode; skip those fields instead of
                rendering "took —" and an empty exit-code pill. */}
            {typeof result?.wall_duration_ms === "number" &&
              `${durationSeparator}took ${formatDuration(result.wall_duration_ms)}`}
            {!result && (
              <ElapsedTimeDisplay
                startedAt={startedAt}
                isActive={isPending}
                separator={durationSeparator}
              />
            )}
          </span>
        )}
        {!isBackground && typeof result?.exitCode === "number" && (
          <ExitCodeBadge exitCode={result.exitCode} className="ml-2" />
        )}
        <SandboxDenialBadge summary={sandboxDenialSummary} />
        <StatusIndicator status={effectiveStatus}>
          {getStatusDisplay(effectiveStatus)}
        </StatusIndicator>
        {/* Show "Background" button when bash is executing and can be sent to background.
            Use invisible when executing but not yet confirmed as foreground to avoid layout flash. */}
        {status === "executing" && !isBackground && handleSendToBackground && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Send to background"
                onClick={(e) => {
                  e.stopPropagation(); // Don't toggle expand
                  handleSendToBackground();
                }}
                disabled={!canSendToBackground}
                className={cn(
                  "ml-2 flex cursor-pointer items-center gap-1 rounded p-1 text-[10px] font-medium transition-colors",
                  "bg-[var(--color-pending)]/20 text-[var(--color-pending)]",
                  "hover:bg-[var(--color-pending)]/30",
                  "disabled:pointer-events-none disabled:invisible"
                )}
              >
                <Layers size={12} />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              Send to background — process continues but agent stops waiting
            </TooltipContent>
          </Tooltip>
        )}
      </ToolHeader>
      <BridgeCallList calls={nestedCalls} interrupted={status === "interrupted"} />
      {backgroundProcessId && workspaceId && (
        <BackgroundBashOutputDialog
          open={outputDialogOpen}
          onOpenChange={setOutputDialogOpen}
          workspaceId={workspaceId}
          processId={backgroundProcessId}
          displayName={args.display_name}
          script={args.script}
        />
      )}

      {expanded && (
        <ToolDetails>
          {intent !== undefined && intent.trim().length > 0 && (
            <DetailSection>
              <DetailLabel>Intent</DetailLabel>
              <DetailContent className="px-2 py-1.5 whitespace-pre-wrap">{intent}</DetailContent>
            </DetailSection>
          )}
          <DetailSection>
            <DetailLabel>Script</DetailLabel>
            {/* Capped at the block's max height; the bottom edge fades while more of the command
                is below the cut, since phones hide the scrollbar (#5769). */}
            <DetailContent className="scroll-fade-y px-2 py-1.5">{args.script}</DetailContent>
          </DetailSection>

          {/* Truncation notices */}
          {showLiveOutput && liveOutputView.truncated && (
            <div className="text-muted px-2 text-[10px] italic">
              Live output truncated (showing last ~1MB)
            </div>
          )}

          {result && (
            <>
              {resultError !== null && (
                <DetailSection>
                  <DetailLabel>Error</DetailLabel>
                  {/* Hook reasons can carry long unbroken paths: wrap them at phone width. */}
                  <ErrorBox className="wrap-anywhere whitespace-pre-wrap">{resultError}</ErrorBox>
                </DetailSection>
              )}

              {truncatedInfo && (
                <div className="text-muted px-2 text-[10px] italic">
                  Output truncated — reason: {truncatedInfo.reason} • totalLines:{" "}
                  {truncatedInfo.totalLines}
                </div>
              )}
            </>
          )}

          {/* Unified output section — single DOM tree for streaming + completed output
              so React reconciles the same elements instead of unmounting/remounting,
              which preserves scroll position and prevents layout flash. */}
          {(showLiveOutput || showCompletedOutputSection) && (
            <DetailSection>
              <DetailLabel className="flex items-center gap-1">
                <span>Output</span>
                {note && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="View notice"
                        className="text-muted hover:text-secondary translate-y-[-1px] rounded p-0.5 transition-colors"
                      >
                        <Info size={12} />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <div className="max-w-xs break-words whitespace-pre-wrap">{note}</div>
                    </TooltipContent>
                  </Tooltip>
                )}
              </DetailLabel>
              <div className="relative">
                <DetailContent
                  ref={outputRef}
                  onScroll={showLiveOutput ? (e) => updatePinned(e.currentTarget) : undefined}
                  className={cn(
                    "px-2 py-1.5",
                    (showLiveOutput ? combinedLiveOutput.length === 0 : !completedHasOutput) &&
                      "text-muted italic"
                  )}
                >
                  {showLiveOutput
                    ? combinedLiveOutput.length > 0
                      ? combinedLiveOutput
                      : status === "redacted"
                        ? "Output excluded from shared transcript"
                        : "No output yet"
                    : completedHasOutput
                      ? completedOutput
                      : "No output"}
                </DetailContent>
              </div>
            </DetailSection>
          )}

          {/* Background process info */}
          {backgroundProcessId && (
            <div className="flex items-center gap-2 text-[11px]">
              <Layers size={12} className="text-muted shrink-0" />
              <span className="text-muted">Background process</span>
              <code className="bg-surface-tertiary rounded px-1.5 py-0.5 font-mono text-[10px]">
                {backgroundProcessId}
              </code>
            </div>
          )}
        </ToolDetails>
      )}
      <SandboxDenialFooter summary={sandboxDenialSummary} />
    </ToolContainer>
  );
};
