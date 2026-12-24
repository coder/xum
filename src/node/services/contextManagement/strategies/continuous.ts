import assert from "@/common/utils/assert";
import type { SendMessageOptions, ProvidersConfigMap } from "@/common/orpc/types";
import type { MuxMessage, CompactionFollowUpRequest } from "@/common/types/message";
import { FORCE_COMPACTION_BUFFER_PERCENT } from "@/common/constants/ui";
import { getEffectiveContextLimit } from "@/common/utils/compaction/contextLimit";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import { isAnthropic1MEffectivelyEnabled } from "@/common/utils/ai/providerOptions";
import { injectPostCompactionAttachments } from "@/browser/utils/messages/modelMessageTransform";
import { estimateMuxMessageTokens } from "@/common/utils/messages/messageTokenEstimate";
import { extractEditedFileDiffs } from "@/common/utils/messages/extractEditedFiles";
import { extractReadFilePaths, mergeReadFilePaths } from "@/common/utils/messages/extractReadFiles";
import { nodeClock } from "@/node/utils/hostClock";
import { streamContinuationMuxMetadata } from "@/node/config/delegatedWork";
import {
  extractLoadedSkillSnapshotsFromMessages,
  mergeLoadedSkillSnapshots,
  messagesCarryProjectSkillContent,
  withholdProjectSkillContentFromRequest,
} from "../../agentSkills/loadedSkillSnapshots";
import {
  attachmentsCarryProjectSkillContent,
  excludeProjectSkillContentFromAttachments,
} from "../../postCompactionAttachmentProvenance";
import { ContinuousCompactor, type ContinuousCompactionContext } from "../../continuousCompactor";
import { summarizeContinuousCompaction } from "../../continuousCompactionSummary";
import type { CompactionHandler } from "../../compactionHandler";
import type { CompactionMonitor } from "../../compactionMonitor";
import type { CompactionToken } from "../../turnCoordinator";
import { eventSpine } from "../../events/eventSpine";
import { log } from "../../log";
import { resolveContextStrategy } from "../selection";
import { buildAutoCompactionFollowUp, isCompactionRequestMetadata } from "../compactionRequests";
import type { ContextManagementDependencies } from "../contextManagementService";
import type { SessionContextHost } from "../sessionContextHost";
import type { StreamContextSnapshot } from "../types";

type SessionCompactionContext = ContinuousCompactionContext & {
  sendOptions?: SendMessageOptions;
  /**
   * The observed turn is skill-routed (its compactionBaseOptions were set):
   * its summaries and swapped prefixes leave for the routed/compact provider
   * under the routed request's consent rules.
   */
  routedTurn?: boolean;
};

function is1MContextEnabledForModel(
  model: string,
  options?: SendMessageOptions,
  providers?: ProvidersConfigMap | null
): boolean {
  return isAnthropic1MEffectivelyEnabled(model, options?.providerOptions, providers);
}

/** Owns eager work, prefix swaps and observation latches; the session retains dispatch authority. */
export class ContinuousStrategy {
  readonly continuousCompactor: ContinuousCompactor;
  private continuousCompactionObservation: Promise<void> | null = null;
  /** Model/threshold last handed to continuous compaction; a persisted change resets it. */
  private lastThreshold: { model: string; threshold: number } | undefined;

  constructor(
    private readonly deps: ContextManagementDependencies,
    private readonly host: SessionContextHost,
    private readonly handler: CompactionHandler,
    private readonly monitor: CompactionMonitor,
    /** Persisted per-model threshold (fraction, `1` = disabled); resolved once per decision. */
    private readonly resolveThreshold: (model: string) => number
  ) {
    this.continuousCompactor = new ContinuousCompactor({
      workspaceId: this.host.workspaceId,
      enterExecution: () => this.host.coordinator.enterExecution(),
      historyService: this.deps.historyService,
      compactionHandler: handler,
      streamManager: {
        isStreaming: (workspaceId) => this.host.streams.isStreaming(workspaceId),
        setPrefixSwap: (workspaceId, swap) =>
          this.host.streams.setPrefixSwap?.(workspaceId, swap) ?? false,
        clearPrefixSwap: (workspaceId) => this.host.streams.clearPrefixSwap?.(workspaceId),
        getPrefixSwapState: (workspaceId) =>
          this.host.streams.getPrefixSwapState?.(workspaceId) ?? "none",
        getStreamInfo: (workspaceId) => {
          const info = this.host.streams.getStreamInfo(workspaceId);
          return (
            info && {
              ...info,
              stepStartIndices: info.stepStartIndices ?? [],
              currentStepStartIndex: info.currentStepStartIndex ?? 0,
            }
          );
        },
      },
      prepare: () =>
        eventSpine.run("compaction.prepare", {
          workspaceId: this.host.workspaceId,
          reason: "continuous-eager",
        }),
      estimateAttachmentTokens: async (head) => {
        const attachments = await this.buildContinuousCompactionAttachments(head);
        return injectPostCompactionAttachments([], attachments).reduce(
          (sum, row) => sum + estimateMuxMessageTokens(row),
          0
        );
      },
      prepareSwap: async (head) => {
        // A consumed swap may need the fast-stop fallback on a provider-family hop.
        const stream = this.host.state.stream;
        if (!stream?.options) return null;
        const prepared = this.host.streams.getPrefixSwapPreparation?.(this.host.workspaceId);
        if (!prepared) return null;
        // The swapped prefix is rebuilt from history copies and ships to the
        // live (possibly routed) provider mid-stream: the same provider-copy
        // rules as the summarizer head, applied at rebuild time so the durable
        // journal keeps the unfiltered sources. Post-compaction loaded-skill
        // attachments are a second channel for the same content.
        const eligible = await this.host.prepareContinuousCompactionRows(
          head,
          stream.compactionBaseOptions != null
        );
        if (eligible === null) return null;
        const attachments = await this.buildContinuousCompactionAttachments(eligible.rows);
        const swapAttachments = eligible.projectContentWithheld
          ? (excludeProjectSkillContentFromAttachments(attachments) ?? [])
          : attachments;
        return {
          ...prepared,
          attachments: swapAttachments,
          prefixRows: (rows: MuxMessage[]) => {
            const filtered = this.host.excludeRejectedRows(rows);
            return eligible.projectContentWithheld
              ? withholdProjectSkillContentFromRequest(filtered)
              : filtered;
          },
          // The swap's own consent verdict for the per-step gate: content kept
          // under trust arms it (a revocation before the swapped prefix ships
          // then refuses the step); withheld content never does — withheld
          // copies keep their provenance stamps, so they must not be rescanned.
          prefixCarriesProjectSkillContent: eligible.projectContentWithheld
            ? () => false
            : (rows: MuxMessage[]) =>
                messagesCarryProjectSkillContent(rows) ||
                attachmentsCarryProjectSkillContent(swapAttachments),
        };
      },
      summarize: async (head, signal, context: SessionCompactionContext, receiptRows) => {
        const baseOptions = context.sendOptions ?? { model: context.model, agentId: "exec" };
        const request = this.host.buildAutoCompactionRequest({
          baseOptions,
          followUpContent: { text: "Continue", model: context.model, agentId: "exec" },
          reason: "on-send",
        });
        // The compactor reads RAW history; what its summarizer sends is a
        // provider request like any other (see prepareContinuousCompactionRows).
        const eligible = await this.host.prepareContinuousCompactionRows(
          head,
          context.routedTurn === true
        );
        if (eligible === null || eligible.rows.length === 0) return null;
        return summarizeContinuousCompaction({
          workspaceId: this.host.workspaceId,
          config: this.deps.config,
          aiService: this.deps.aiService,
          sessionUsageService: this.deps.sessionUsageService,
          head: eligible.rows,
          receiptRows,
          signal,
          context,
          baseOptions,
          compactOptions: request.sendOptions,
          beforeDispatch: () => this.host.continuousCompactionRowsStillEligible(eligible),
        });
      },
      fastApply: (apply) => this.interruptForContinuousCompaction(apply),
    });
  }

  private async buildContinuousCompactionAttachments(head: MuxMessage[]) {
    const pending = await this.handler.peekPendingState();
    const warm = await this.handler.peekCarryoverState();
    return this.host.buildAttachments({
      diffs: [...(pending?.diffs ?? []), ...extractEditedFileDiffs(head)],
      loadedSkills: mergeLoadedSkillSnapshots([
        ...(warm?.loadedSkills ?? []),
        ...(pending?.loadedSkills ?? []),
        ...extractLoadedSkillSnapshotsFromMessages(
          head,
          await this.deps.historyService.readBridgedCalls(this.host.workspaceId)
        ),
      ]),
      readFilePaths: mergeReadFilePaths(warm?.readFiles ?? [], [
        ...(pending?.readFiles ?? []),
        ...extractReadFilePaths(head),
      ]),
      // Wall clock on purpose: TaskService and WorkflowService stamp report
      // completion with Date.now() (#7282).
      reportsCompletedBeforeMs: nodeClock.nowMs(),
    });
  }

  /**
   * Builds the context one continuous-compaction decision works against. `threshold` lets a
   * caller that already resolved this decision's threshold share it; otherwise it is resolved
   * here. Either way the pair is remembered so a persisted-preference change can reset an
   * in-flight fold for exactly this model (see `onPersistedThresholdMaybeChanged`).
   */
  getContinuousCompactionContext(
    model: string,
    options?: SendMessageOptions,
    threshold: number = this.resolveThreshold(model),
    routedTurn = false
  ): SessionCompactionContext {
    this.lastThreshold = { model, threshold };
    const providersConfig = this.host.state.providersConfig;
    const selection = resolveContextStrategy({
      isEnabled: (id) => this.host.isWindowExperimentEnabled(id),
      isCompactionRequest: isCompactionRequestMetadata(options?.muxMetadata),
    });
    return {
      enabled:
        selection.configured === "continuous" &&
        threshold < 1 &&
        !this.host.coordinator.disposed &&
        !this.host.coordinator.closing &&
        !this.host.coordinator.compactionIntent.abandoned &&
        !this.host.coordinator.admissionBlocked &&
        !this.host.coordinator.editReserved &&
        !this.host.isWorkspaceArchivedOnDisk(),
      model,
      capabilityModel: this.resolveCapabilityModel(model),
      contextWindowTokens:
        getEffectiveContextLimit(
          model,
          is1MContextEnabledForModel(model, options, providersConfig),
          providersConfig
        ) ?? 0,
      thresholdPercent: threshold * 100,
      systemMessageTokens:
        this.host.streams.getStreamInfo(this.host.workspaceId)?.initialMetadata
          ?.systemMessageTokens ?? this.host.state.systemMessageTokens,
      sendOptions: options,
      routedTurn,
    };
  }

  /**
   * `model` with a mappedToModel alias resolved. The prefix swap guard reads it mid-stream, so
   * the running request's config snapshot resolves it: an alias edited while the stream runs
   * cannot hide the model that request was built for.
   */
  private resolveCapabilityModel(model: string): string {
    return resolveModelForMetadata(
      model,
      this.host.state.stream?.providersConfig ?? this.host.state.providersConfig
    );
  }

  /** Persisted threshold changed: drop a staged fold whose model now has a different threshold. */
  onPersistedThresholdMaybeChanged(): void {
    const last = this.lastThreshold;
    if (!last) return;
    if (this.resolveThreshold(last.model) !== last.threshold) {
      this.lastThreshold = undefined;
      this.continuousCompactor.reset("threshold-changed");
    }
  }

  async observeContinuousCompactionAtStreamEnd(
    model: string,
    options?: SendMessageOptions,
    routedTurn = false
  ): Promise<void> {
    // fastApply waits for this handler to reach IDLE; waiting on its latch here
    // (or re-entering it from the generated Continue send) would deadlock.
    if (
      this.host.coordinator.midStreamCompactionPending ||
      this.continuousCompactor.isApplying() ||
      this.host.coordinator.editBlocked()
    )
      return;
    try {
      // One threshold per stream-end decision, shared by the context and the pressure check.
      const threshold = this.resolveThreshold(model);
      const context = this.getContinuousCompactionContext(model, options, threshold, routedTurn);
      if (!context.enabled && !this.continuousCompactor.hasConsumedSwap()) {
        this.continuousCompactor.reset("disabled");
        return;
      }
      const usage = this.monitor.checkBeforeSend({
        model,
        threshold,
        usage: this.host.state.usage,
        use1MContext: is1MContextEnabledForModel(model, options, this.host.state.providersConfig),
        providersConfig: this.host.state.providersConfig,
      });
      const result = await this.observeCompaction(usage.usagePercentage, {
        ...context,
        phase: "stream-end",
      });
      if (result === "applied") this.host.transitionContextState("invalidate");
    } catch (error) {
      await this.recoverContinuousCompactionFailure(error);
    }
  }

  async recoverContinuousCompactionFailure(error: unknown, ownsObservation = false): Promise<void> {
    log.warn(
      "[continuous-compaction] observation failed; preserving durable recovery state",
      error
    );
    try {
      // An invalidated prepareStep waits for abort. If failure preceded the stop,
      // release that wait without resetting the consumed journal or saved follow-up.
      if (
        (!ownsObservation && this.host.coordinator.midStreamCompactionPending) ||
        !this.host.streams.isStreaming(this.host.workspaceId) ||
        this.host.streams.getPrefixSwapState?.(this.host.workspaceId) !== "invalidated"
      )
        return;
      const result = await this.host.streams.stopStream(this.host.workspaceId, {
        abortReason: "system",
      });
      if (!result.success) log.warn("[continuous-compaction] recovery stop failed", result.error);
    } catch (stopError) {
      log.warn("[continuous-compaction] recovery stop failed", stopError);
    }
  }

  async waitForContinuousCompactionObservation(): Promise<void> {
    while (this.continuousCompactionObservation) await this.continuousCompactionObservation;
  }

  async runContinuousCompactionObservation<T>(
    observe: (token: CompactionToken) => Promise<T>
  ): Promise<T | undefined> {
    if (this.host.coordinator.closing) return undefined;
    // Own the actual apply and its continuation; the compactor separately owns detached eager work.
    using _execution = this.host.coordinator.enterExecution();
    if (this.continuousCompactionObservation) {
      await this.continuousCompactionObservation;
      return undefined;
    }
    const token = this.host.coordinator.beginCompactionObservation("continuous");
    if (token == null) return undefined;
    let finish!: () => void;
    const observation = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.continuousCompactionObservation = observation;
    try {
      return await observe(token);
    } catch (error) {
      await this.recoverContinuousCompactionFailure(error, true);
      return undefined;
    } finally {
      // Reserve through dispatch and cleanup, not just the compactor's apply latch.
      // Waiters/duplicate invalidations never own or clear these flags.
      if (this.continuousCompactionObservation === observation) {
        this.host.coordinator.finishCompactionObservation(token);
        this.continuousCompactionObservation = null;
        try {
          this.host.onCompactionObservationSettled();
        } catch (error) {
          log.warn("[continuous-compaction] queued drain failed", error);
        }
      }
      finish();
    }
  }

  async interruptForContinuousCompaction(
    apply: (pendingFollowUp?: CompactionFollowUpRequest) => Promise<boolean>
  ): Promise<boolean> {
    const context = this.host.state.stream;
    const observation = this.host.coordinator.compactionIntent.observation;
    if (
      observation?.kind !== "continuous" ||
      this.host.coordinator.midStreamCompactionPending ||
      !context?.options ||
      this.host.coordinator.disposed ||
      this.host.coordinator.closing
    ) {
      return false;
    }
    this.host.coordinator.setCompactionStage(observation.token, "stopping");
    const stopped = await this.host.streams.stopStream(this.host.workspaceId, {
      abortReason: "system",
    });
    if (!stopped.success) return false;
    this.host.coordinator.setCompactionStage(observation.token, "stopped");
    await this.host.waitForIdle();
    if (
      this.host.coordinator.disposed ||
      this.host.coordinator.closing ||
      this.host.coordinator.compactionIntent.abandoned ||
      this.host.isWorkspaceArchivedOnDisk()
    )
      return false;
    const followUp = this.buildContinuousCompactionFollowUp(context);
    // observe owns the apply latch. Its caller dispatches this continuation only
    // after observe returns, so the resumed send can observe normally.
    return apply(followUp);
  }

  private buildContinuousCompactionFollowUp(
    context: StreamContextSnapshot
  ): CompactionFollowUpRequest {
    assert(context.options, "Continuous compaction requires the interrupted send options");
    const followUp = buildAutoCompactionFollowUp({
      messageText: "Continue",
      modelForStream: context.modelString,
      options: context.options,
      agentInitiated: context.agentInitiated,
      goalKind: context.goalKind,
      goalId: context.goalId,
      taskTurnKind: context.taskTurnKind,
      muxMetadata: streamContinuationMuxMetadata(context),
      // The continuation streams on the routed options with the folded
      // history (tail copies, post-compaction attachments): it inherits the
      // stream's consent obligation, durably — the fast-apply dispatch or a
      // post-restart recovery reads it back from the summary row.
      routedProjectConsent: context.routedConsentRejection != null,
      autoModelRouting: context.autoModelRouting,
    });
    followUp.dispatchOptions = { ...followUp.dispatchOptions, source: "internal-resume" };
    return followUp;
  }

  async finishContinuousCompaction(
    applied: boolean,
    context: StreamContextSnapshot,
    token: CompactionToken
  ): Promise<void> {
    assert(
      !this.continuousCompactor.isApplying(),
      "Continue must dispatch after the apply latch clears"
    );
    const observation = this.host.coordinator.compactionIntent.observation;
    if (observation?.token !== token || observation.stage !== "stopped" || !context.options) return;
    // A consumed journal is an outstanding durable obligation, not a failed
    // speculative summary. Leave it retryable instead of resetting into legacy compaction.
    if (!applied && this.continuousCompactor.hasConsumedSwap()) return;
    if (!applied) {
      const followUp = this.buildContinuousCompactionFollowUp(context);
      // The completed step can outgrow the staged tail budget during stop.
      // We already interrupted the turn, so recover using its captured context
      // rather than relying on activeStreamContext (cleared by stream-abort).
      if (
        this.host.coordinator.compactionIntent.abandoned ||
        this.host.coordinator.disposed ||
        this.host.coordinator.closing ||
        this.host.isWorkspaceArchivedOnDisk() ||
        this.host.coordinator.admissionBlocked
      )
        return;
      const threshold = this.resolveThreshold(context.modelString);
      const pressure = this.monitor.checkBeforeSend({
        model: context.modelString,
        threshold,
        usage: this.host.state.usage,
        use1MContext: is1MContextEnabledForModel(
          context.modelString,
          context.options,
          context.providersConfig
        ),
        providersConfig: context.providersConfig,
      });
      // Same no-relief guard as the legacy paths (#4421, #4796): after an auto-compaction that
      // brought no relief, resume the turn with a plain Continue instead of compacting again.
      const forceCompact =
        pressure.shouldForceCompact &&
        !this.monitor.suppressRepeatedAutoCompaction("mid-stream", pressure.usagePercentage);
      if (forceCompact) {
        await eventSpine.run("compaction.prepare", {
          workspaceId: this.host.workspaceId,
          reason: "mid-stream",
        });
        // The guard arms only if this compaction completes.
        this.monitor.noteAutoCompactionRequested(threshold * 100 + FORCE_COMPACTION_BUFFER_PERCENT);
      }
      const fallback = forceCompact
        ? this.host.buildAutoCompactionRequest({
            baseOptions: context.options,
            followUpContent: followUp,
            reason: "mid-stream",
          })
        : undefined;
      this.continuousCompactor.reset("failed-fast-apply");
      await this.host.sendCompactionRequest(
        {
          messageText: fallback?.messageText ?? followUp.text,
          sendOptions: fallback
            ? { ...fallback.sendOptions, muxMetadata: fallback.metadata }
            : context.options,
          agentInitiated: fallback?.agentInitiated ?? context.agentInitiated,
          goalKind: fallback ? undefined : context.goalKind,
          goalId: fallback ? undefined : context.goalId,
          taskTurnKind: fallback ? undefined : context.taskTurnKind,
        },
        {
          stream: context,
          admissionStale: () => this.host.coordinator.compactionIntent.abandoned,
          failureDisposition: "continuous-fallback",
        }
      );
      return;
    }
    this.host.transitionContextState("clear-usage");
    const summaryId = this.host.coordinator.compactionIntent.summaryId;
    await this.host.dispatchPendingFollowUp(
      summaryId,
      () => this.host.coordinator.compactionIntent.abandoned,
      // The stream's own gate is still in hand here; the persisted
      // routedProjectConsent flag covers dispatches that are not.
      context.routedConsentRejection
    );
    if (this.host.coordinator.compactionIntent.summaryId === summaryId)
      this.host.coordinator.recordCompactionSummary(null);
  }

  async recoverCompaction(): Promise<boolean> {
    const admissionStale = this.host.captureCompactionAdmission("automatic");
    return (
      !(await this.host.isCompactionRecoveryBlocked()) &&
      !admissionStale() &&
      this.continuousCompactor.recover()
    );
  }

  async observeCompaction(...args: Parameters<ContinuousCompactor["observe"]>) {
    const admissionStale = this.host.captureCompactionAdmission("automatic");
    if ((await this.host.isCompactionRecoveryBlocked()) || admissionStale()) return "none" as const;
    return this.continuousCompactor.observe(...args);
  }
}
