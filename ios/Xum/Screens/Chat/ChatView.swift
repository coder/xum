import SwiftUI
import UIKit

extension View {
    /// The chat's bottom area shares the transcript's readable column (IPAD-07): capped at
    /// `XumMetrics.readableWidth` and centred on a wide pane, so the composer's outer edge meets
    /// the text edge; then the same 12 pt inset as today, which is all a narrow pane sees.
    func readableBottomColumn() -> some View {
        frame(maxWidth: XumMetrics.readableWidth)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, XumMetrics.space12)
    }
}

/// Chat for one workspace: message list, tool groups, plan and question cards, composer.
struct ChatView: View {
    let workspaceId: String

    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.topBarRoom) private var topBarRoom
    @State private var session: ChatViewModel?
    private var store: ChatStore? { session?.store }
    private var info: WorkspaceInfoStore? { session?.info }
    private var lineStore: ActivityLineStore? { session?.lineStore }
    private var prBadge: PRBadgeStore? { session?.prBadge }
    private var choices: ComposerChoiceMemory { session?.choices ?? model.composerChoices }
    @State private var terminal: WorkspaceTerminal.Target?
    @State private var agent = "exec"
    /// The user's pick or the agent's saved model. The composer follows the current server's
    /// default until there is one the server offers: its catalog can still be loading.
    @State private var pickedModel: String?
    @State private var selection = AgentDefaults.Selection()
    private var modelId: String {
        pickedModel.flatMap { model.offersModel($0) ? $0 : nil } ?? model.defaultModel
    }

    @State private var thinking: ThinkingLevel = .medium
    /// The user picked an agent, model or thinking level here: the workspace's saved settings
    /// no longer replace the composer's.
    @State private var settingsEdited = false
    /// The inspected call is looked up in the store on each render, so a call that is still
    /// running keeps its output and state current in the open sheet.
    @State private var selectedToolId: String?
    private var selectedTool: ToolCall? {
        guard let id = selectedToolId else { return nil }
        for m in store?.structuralMessages.reversed() ?? [] { if let t = m.tools.first(where: { $0.id == id }) { return t } }
        return nil
    }
    /// The sheet stays up while previous / next swap its step: an item binding would present
    /// every step as a new sheet (Mike).
    private var toolSheetShown: Binding<Bool> {
        Binding(get: { selectedTool != nil }, set: { if !$0 { selectedToolId = nil } })
    }
    @State private var transcript = TranscriptController()
    @State private var offersJumpToEnd = false
    @State private var topSafeArea: CGFloat = 0
    @State private var bottomSafeArea: CGFloat = 0
    @State private var showInfo = false
    /// The activity chip whose panel is open (one at a time).
    @State private var openActivity: ActivityChipKind?
    /// A response fork is in flight: a second tap would make a second workspace.
    @State private var forking = false
    /// The /side chat shown over this one; closing it discards it.
    @State private var sideChat: OpenSideChat?
    @State private var isShown = false
    @State private var sideChatOpening = false
    /// A side chat picked in the info sheet, shown once that sheet is gone (one sheet at a time).
    @State private var reopeningSideChat: Workspace?
    /// The typed /clear waiting for its confirmation.
    @State private var confirmingClear: String?
    @State private var confirmingBoundaryEdit = false
    /// The slash pick that set the composer text: its menu stays closed until the text changes.
    @State private var pickedSlash: String?
    /// The composer text right after an inline `$skill` pick: its menu stays closed until the text changes.
    @State private var pickedInline: String?
    /// `@file` completions for the active token in the composer.
    @State private var fileCompletions = FileCompletionLoader()
    @State private var composerSelection: TextSelection?
    @FocusState private var composerFocused: Bool
    /// The plan card's Revise: the composer asks for plan changes until the next send.
    @State private var revisingPlan = false
    @State private var composerFocus = ComposerFocusRequester()
    /// Replies shown as their markdown source (the footer's More menu).
    @State private var sourceShown: Set<String> = []
    @State private var activityExpansion = ActivityExpansion()
    /// The reader's own toggles of hyper density's work bundles, by message id.
    @State private var workBundleExpanded: [String: Bool] = [:]
    /// Tool call requested by Timeline Reveal (with a monotonic nonce so repeated reveals of the
    /// same tool re-expand a steps card the reader collapsed in between).
    @State private var revealedTool: ToolRevealRequest?
    @State private var revealNonce = 0
    /// Bumped whenever the reader drags the transcript or starts a new reveal so an in-flight
    /// `revealTimelineAnchor` history-loading loop stops instead of snapping back after the drag.
    @State private var revealGeneration = 0
    /// The reply whose Start Here waits for its confirmation.
    @State private var startHereTarget: ChatMessage?
    @State private var startingHere = false
    /// The transcript's visible height and whether the keyboard is up (the one-dock rule).
    @State private var transcriptHeight: CGFloat = 1000
    @State private var docksHeight: CGFloat = 0
    /// The docks' height the last time none was folded.
    @State private var expandedDocksHeight: CGFloat?
    @State private var keyboardUp = false
    /// The window's bottom inset without the keyboard: the home indicator's room.
    @State private var homeIndicatorInset: CGFloat = 0
    @State private var windowHeight: CGFloat = 1000
    /// The composer's top below the bars: the slash and skill menus' room.
    @State private var composerTop: CGFloat = 260
    /// The bottom stack's top and the docked question card's height, in the same space.
    @State private var bottomStackTop: CGFloat = 0
    @State private var questionCardHeight: CGFloat = 0
    private static let chatSpace = "chat"
    /// A send typed while the server is away: it goes once the chat is back.
    /// "X is not available on <server>. Using <default>." once per missing pick.
    @State private var modelNotice: String?
    @State private var noticedMissingModel: String?

    private var workspace: Workspace? { model.list?.workspace(workspaceId) }
    private var pendingQuestion: PendingQuestion? { store?.pendingQuestion }
    private var serverName: String { model.servers.current?.name ?? "" }

    var body: some View {
        HStack(spacing: 0) {
            Group {
                if let store {
                    chat(store)
                } else {
                    XumColor.surfacePrimary
                }
            }
            .background { XumColor.surfacePrimary.ignoresSafeArea() }
            .background {
                Color.clear
                    .ignoresSafeArea(.keyboard)
                    .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { homeIndicatorInset = $0 }
            }
            if sidePanelShown { sidePanel }
        }
        .modifier(PanelSidebar(isOpen: sidePanelShown))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbarContent }
        .toolbarRole(.editor)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            isShown = true
            if session == nil {
                session = ChatViewModel(workspaceId: workspaceId, model: model)
                takeUnsentFirstMessage()
                seedSettings()
            }
            store?.viewerAppeared()
            model.visibleChatId = workspaceId
            model.list?.markRead(workspaceId)
        }
        // useUnreadTracking: the visible chat is read again when the app regains focus.
        .onChange(of: scenePhase) { if scenePhase == .active { model.list?.markRead(workspaceId) } }
        // Reload on return to the app too: the plan file may have been edited elsewhere.
        .task(id: "\(store?.latestPlanToolId ?? "")|\(scenePhase == .active)") {
            if scenePhase == .active { await session?.loadPlanFile() }
        }
        // PR/stack probes run once per show and again when the app regains focus (the web's
        // window-focus subscription); the store's TTLs keep repeats cheap.
        .task(id: scenePhase == .active && prBadge != nil) {
            guard scenePhase == .active, let prBadge else { return }
            if let runtime = workspace?.runtime { prBadge.runtimeKind = runtime }
            if let workspace { prBadge.setLinked(workspace.pullRequestUrls) }
            await prBadge.refresh()
        }
        // A checkout-affecting workspace change (name, paths, runtime, lifecycle) refreshes the
        // badge immediately, bypassing the TTLs; unrelated metadata events probe nothing.
        .onChange(of: prStatusInputs) { _, inputs in
            guard let prBadge else { return }
            if let runtime = workspace?.runtime { prBadge.runtimeKind = runtime }
            guard let inputs else { return }
            if let workspace { prBadge.setLinked(workspace.pullRequestUrls) }
            Task { await prBadge.refreshIfNeeded(inputs: inputs) }
        }
        // A devcontainer's task state changed, which may have started its runtime (the web's
        // RuntimeStatusStore signal): a probe round the passive-runtime gate deferred runs now.
        .onChange(of: workspace?.raw["taskStatus"]?.string) {
            guard let prBadge else { return }
            Task { await prBadge.runtimeStatusMayHaveChanged() }
        }
        // The server hands back a queued message it did not run (Stop, a refused send): put it
        // back in the composer, then let the server drop its held copy.
        .onChange(of: store?.restoredInput?.seq) { takeRestoredInput() }
        .onChange(of: model.unsentFirstMessages[workspaceId] != nil) { takeUnsentFirstMessage() }
        // A chat opened right after create or fork gets its metadata later, and the first send
        // saves its agent and settings after that.
        .onChange(of: savedSettings) {
            // A sent pick the saved settings now show (or overtook) gives way to them.
            if retireSentPick() { settingsEdited = false }
            if !settingsEdited { seedSettings() }
        }
        .modifier(ChatObservers(view: self))
        // Review notes attach to the composer from the Changes tab, and the desktop's show here.
        .task(id: info == nil) { await info?.reviewState.follow() }
        // The project's review base needs its path, which late metadata brings too.
        .onChange(of: workspace?.projectPath) {
            info?.projectPath = workspace?.projectPath
            info?.taskTrunkBranch = workspace?.raw["taskTrunkBranch"]?.string
            if let info, info.changesLoaded { Task { await info.loadChanges() } }
        }
        // Opening a chat does not answer it: rescan so a question or plan stays in the Inbox.
        .onDisappear {
            // Only the shown chat keeps its onChat and drafts streams, as the web subscribes only
            // the active workspace (WorkspaceStore.ts onChatControllers); the transcript stays
            // on screen through the replay when it is opened again.
            isShown = false
            store?.viewerDisappeared()
            sideChatClosed()
            if (store?.viewers ?? 0) == 0, model.visibleChatId == workspaceId { model.visibleChatId = nil }
            if let list = model.list {
                list.markRead(workspaceId)
                Task { await list.scan(workspaceId) }
            }
        }
        .fullScreenCover(item: $terminal) { target in
            WorkspaceTerminal(target: target)
        }
        .onChange(of: model.servers.currentID) { terminal = nil }
        .sheet(isPresented: toolSheetShown) {
            if let tool = selectedTool {
                ToolDetailSheet(tool: tool, onAsk: askAbout, steps: steps(around: tool), onNavigate: inspectTool)
                    // The step in full: the transcript came without large payloads. Again when an
                    // open step's result arrives.
                    .task(id: tool.wholeKey) { await store?.loadWhole(tool) }
                    // Each step opens at its top with its own tab, as in a new sheet.
                    .id(tool.id)
            }
        }
        // Full height only: the medium detent left the info sections half the phone.
        .sheet(isPresented: sizeClass == .regular ? .constant(false) : $showInfo, onDismiss: presentReopenedSideChat) {
            if let info {
                WorkspaceInfoView(
                    store: info,
                    chat: store,
                    onClose: { showInfo = false },
                    onCompact: compactFromInfo,
                    composerModel: modelId,
                    onRevealAnchor: revealTimelineAnchor,
                    onOpenChildWorkspace: openChildFromInfo,
                    onOpenSideChat: sideChatOpener
                )
                    .presentationDetents([.large])
                    // A presentation does not inherit the root's opt-out: on the Duo's cover it kept the
                    // 84 pt status column, so the cards stopped short of the right edge.
                    .horizontalStatusBar()
                    .presentationBackground(XumColor.surfacePrimary)
            }
        }
        .sheet(isPresented: Binding(get: { sizeClass != .regular && openActivity != nil }, set: { if !$0 { openActivity = nil } })) {
            if let store, let lineStore {
                ObservationScope {
                    ActivityPanel(state: activityState(store), lineStore: lineStore, open: $openActivity, onOpenWorkspace: { model.open($0) })
                }
                .presentationDetents([.medium, .large])
                .presentationBackground(XumColor.surfacePrimary)
            }
        }
        .sheet(item: Binding(get: { sideChat }, set: { if $0 == nil { sideChatClosed() } })) { opened in
            SideChatSheet(workspace: opened.workspace, parentId: workspaceId, onClose: sideChatClosed, onGone: sideChatGone)
        }
        .task(id: lineStore == nil) { await lineStore?.loadInstructions() }
        .task(id: lineStore == nil) { await lineStore?.followBashes() }
        .task(id: lineStore == nil) { await lineStore?.followWatchers() }
    }

    private var sidePanelShown: Bool {
        sizeClass == .regular && (openActivity != nil || showInfo || pendingQuestion != nil)
    }

    /// A plain column rather than `.inspector`: an open inspector turns into a sheet when the
    /// Duo folds, and that sheet stayed on the outer display, empty, after the split view went away.
    @ViewBuilder private var sidePanel: some View {
        Group {
            if openActivity != nil, let store, let lineStore {
                ObservationScope {
                    ActivityPanel(state: activityState(store), lineStore: lineStore, open: $openActivity, onOpenWorkspace: { model.open($0) })
                }
            } else if showInfo, let info {
                WorkspaceInfoView(
                    store: info,
                    chat: store,
                    onClose: { withAnimation { showInfo = false } },
                    onCompact: compactFromInfo,
                    composerModel: modelId,
                    onRevealAnchor: revealTimelineAnchor,
                    onOpenChildWorkspace: openChildFromInfo,
                    onOpenSideChat: sideChatOpener
                )
            } else if let question = pendingQuestion, let store {
                QuestionCard(question: question, panel: true, form: formBinding(store, question.toolCallId),
                             busy: store.answersInFlight.contains(question.toolCallId),
                             expanded: store.questionExpanded,
                             onToggle: { store.toggleQuestionCollapse() }) { answers in
                    guard modelReady(store) else { return }
                    Task { try? await store.answer(question, answers: answers, options: sendOptions) }
                }
                .id(question.toolCallId)
                .padding(.top, 8)
            }
        }
        .frame(width: XumMetrics.sidePanelWidth)
        .frame(maxHeight: .infinity)
        .background { TapObserver { composerFocus.blur() } }
        .background { XumColor.surfacePrimary.ignoresSafeArea() }
        .overlay(alignment: .leading) { Rectangle().fill(XumColor.border).frame(width: 1).ignoresSafeArea() }
        .transition(.move(edge: .trailing))
    }

    /// Ask About This appends the quoted step to what is already typed.
    private func askAbout(_ reference: String) {
        guard let store else { return }
        store.draft.setText(StepText.appending(reference, to: store.draft.text))
        composerFocus.focus()
    }

    private func steps(around tool: ToolCall) -> [ToolCall] {
        ToolMeta.stepGroup(containing: tool.id, in: store?.structuralMessages ?? [])
    }

    private func formBinding(_ store: ChatStore, _ toolCallId: String) -> Binding<QuestionForm> {
        Binding(get: { store.questionForms[toolCallId] ?? QuestionForm() }, set: { store.questionForms[toolCallId] = $0 })
    }

    /// The info panel's Compact runs `/compact` as typed, without touching the draft.
    private func compactFromInfo() {
        guard let store, modelReady(store) else { return }
        showInfo = false
        let options = sendOptions
        Task {
            await store.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [],
                                options: options, fromComposer: false)
        }
    }

    private func openChildFromInfo(_ childWorkspaceId: String) {
        if sizeClass != .regular { showInfo = false }
        model.open(childWorkspaceId)
    }

    /// Loads up to 10 older history pages (matching `DEFAULT_MAX_REVEAL_HISTORY_PAGES`) until the
    /// anchored message/tool is loaded, stopping early if the reader drags the transcript or starts
    /// another reveal. Extracted so the pagination-and-cancel loop is directly unit-testable.
    static func loadAnchorMessage(
        _ anchor: TimelineAnchor,
        messages: () -> [ChatMessage],
        hasOlder: () -> Bool,
        loadOlder: () async -> Void,
        loadEarlier: (String) async -> Bool = { _ in false },
        isCancelled: () -> Bool,
        maxPages: Int = 10
    ) async -> TimelineAnchorLoadResult {
        func findMessage() -> ChatMessage? {
            let current = messages()
            let matched: ChatMessage?
            if let toolCallId = anchor.toolCallId {
                matched = current.first { $0.tools.contains { $0.id == toolCallId } }
            } else if let messageId = anchor.messageId, let m = current.first(where: { $0.id == messageId }) {
                matched = m
            } else if let seq = anchor.historySequence {
                matched = current.first { $0.historySequence == seq }
            } else {
                matched = nil
            }
            guard let matched else { return nil }
            // Peer-message trigger rows are folded into their payload card by `foldingPeerTriggers`,
            // so resolve them to the rendered payload row instead of queuing an unrenderable ID.
            let rendered = SpecialMessage.resolvedRenderedMessage(matched, in: current)
            guard Self.showsRow(rendered) else { return nil }
            return rendered
        }

        /// The message, also when the call is among the steps of a loaded turn that were left out;
        /// nil when it is not loaded.
        func find() async -> TimelineAnchorLoadResult? {
            while true {
                if isCancelled() { return .cancelled }
                if let message = findMessage() { return .found(message) }
                guard anchor.toolCallId != nil, let turn = messages().first(where: { $0.id == anchor.messageId }), turn.earlier != nil else { return nil }
                guard await loadEarlier(turn.id) else { return isCancelled() ? .cancelled : .error }
            }
        }

        if let result = await find() { return result }

        for _ in 0..<maxPages {
            if isCancelled() { return .cancelled }
            guard hasOlder() else { return .notFound }
            let previousFirst = messages().first?.id
            await loadOlder()
            if let result = await find() { return result }
            if messages().first?.id == previousFirst {
                return hasOlder() ? .error : .notFound
            }
        }

        return hasOlder() ? .notLoaded : .notFound
    }

    enum TimelineAnchorLoadResult {
        case found(ChatMessage)
        case cancelled
        case notLoaded
        case notFound
        case error
    }

    /// Loads up to 10 older history pages (matching `DEFAULT_MAX_REVEAL_HISTORY_PAGES`) until the
    /// anchored message/tool is loaded, expands any collapsed Hyper work bundle containing the
    /// target tool, and schedules the collection view reveal (applied immediately if already in the
    /// snapshot, or as soon as `apply(_:)` lands the newly loaded row).
    private func revealTimelineAnchor(_ anchor: TimelineAnchor) async -> TimelineRevealOutcome {
        guard let store else { return .error }
        revealGeneration += 1
        let generation = revealGeneration

        let result = await Self.loadAnchorMessage(
            anchor,
            messages: { store.messages },
            hasOlder: { store.hasOlder },
            loadOlder: { await store.loadOlder() },
            loadEarlier: { await store.loadEarlier($0) },
            isCancelled: { Task.isCancelled || revealGeneration != generation }
        )

        switch result {
        case .found(let message):
            if let toolCallId = anchor.toolCallId {
                workBundleExpanded[message.id] = true
                revealNonce += 1
                revealedTool = ToolRevealRequest(toolId: toolCallId, nonce: revealNonce)
            } else {
                revealedTool = nil
            }
            if sizeClass != .regular { showInfo = false }
            let items = TranscriptItem.build(SpecialMessage.foldingPeerTriggers(store.messages))
            let target = activityExpansion.reveal(messageId: message.id, in: items)
            transcript.revealRow(target?.row ?? message.id, toolCallId: anchor.toolCallId ?? target.map { "event." + $0.event })
            return .revealed
        case .cancelled:
            return .cancelled
        case .notLoaded:
            return .notLoaded
        case .notFound:
            return .notFound
        case .error:
            return .error
        }
    }

    /// The composer's choices follow the server (agents, effective thinking, missing models), and
    /// the window's shape feeds the one-dock rule.
    fileprivate func observing(_ content: some View) -> some View {
        content
            // The saved agent may be a custom one, which is selectable only once the list is in.
            .onChange(of: store?.agents) { if !settingsEdited { seedSettings() } }
            .task(id: workspace?.projectPath) { await store?.loadAgents(projectPath: workspace?.projectPath) }
            // A stream-start's thinking level is not written back to the chip, as on the web (its
            // currentThinkingLevel only describes the stream): a queued message's stream would put back
            // its older level over a newer pick. The chip shows the clamp itself (effectiveThinking).
            .onChange(of: model.modelsLoaded, initial: true) { noteMissingModel() }
            .onChange(of: pickedModel) { noteMissingModel() }
            .onChange(of: deferredSendKey) { sendDeferred() }
            // A turn can open a PR without changing the checkout or leaving the chat.
            .onChange(of: store?.isStreaming) { wasStreaming, streaming in
                guard wasStreaming == true, streaming == false, scenePhase == .active, let prBadge else { return }
                Task { await prBadge.refresh() }
            }
            // The info panel takes the request once it shows.
            .onChange(of: store?.goalTabRequest?.id) { if store?.goalTabRequest != nil { openInfo() } }
            .onChange(of: ChatPanelContent(toolId: selectedToolId, activity: openActivity, info: showInfo, sheet: sizeClass != .regular)) { old, new in
                if new.takesFocus(from: old) { composerFocus.blur() }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
            // The window's height without the keyboard: the field is shorter on a short window (D1).
            .background {
                Color.clear.ignoresSafeArea()
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { windowHeight = $0 }
            }
            .alert("Start Here", isPresented: Binding(get: { startHereTarget != nil }, set: { if !$0 { startHereTarget = nil } }), presenting: startHereTarget) { m in
                Button("Cancel", role: .cancel) { startHereTarget = nil }
                Button("OK") { startHere(from: m) }
            } message: { _ in
                Text("This will start a new context from this message and preserve earlier chat history.")
            }
    }

    // MARK: - Setup

    private func takeRestoredInput() {
        guard let store, let r = store.takeRestoredInput(), !r.text.isEmpty || !r.fileParts.isEmpty else { return }
        store.draft.restore(r.text, fileParts: r.fileParts)
        if r.textOnly { store.acceptRestored(r.heldInputIds) }
    }

    /// The first send runs after the chat opens, so its failure can arrive while it is shown. Its
    /// text comes back here (AppModel.startFirstSend) and goes in front of the draft, its
    /// attachments with it, and what the workspace's draft already holds is not duplicated.
    private func takeUnsentFirstMessage() {
        guard let store, let unsent = model.takeUnsentFirstMessage(workspaceId) else { return }
        store.draft.restoreUnsentFirst(unsent.text, attachments: unsent.attachments)
        store.report("The first message did not send: \(unsent.reason)")
    }

    private var savedSettings: [JSONValue?] { [workspace?.raw["agentId"], workspace?.raw["aiSettingsByAgent"]] }

    /// Agent/model/thinking start from the workspace's last selected agent (metadata `agentId`)
    /// and its saved per-agent settings, then app defaults.
    private func seedSettings() {
        // A pick made here earlier (this view can be rebuilt) wins over the saved settings until
        // a send with it is saved.
        retireSentPick()
        if let pick = choices.picks[workspaceId] {
            settingsEdited = true
            agent = pick.agent
            pickedModel = pick.model
            thinking = pick.thinking
            selection = pick.selection
            return
        }
        let sections = AgentDescriptor.menuSections(store?.agents)
        let selectable = Set((sections.builtIn + sections.custom).map(\.id))
        let saved = workspace?.raw["agentId"]?.string.flatMap { selectable.contains($0) ? $0 : nil }
        applySettings(for: saved ?? (selectable.contains(model.defaultAgent) ? model.defaultAgent : "exec"))
    }

    @discardableResult
    private func retireSentPick() -> Bool {
        choices.retireIfSaved(workspaceId, agentId: workspace?.raw["agentId"]?.string,
                                           aiSettingsByAgent: workspace?.raw["aiSettingsByAgent"])
    }

    /// A send that saves the composer's settings (not a one-shot or command) marks its pick sent.
    private func markPickSent() {
        choices.markSent(workspaceId, pick: choices.picks[workspaceId], model: modelId,
                                      thinking: effectiveThinking, agentId: workspace?.raw["agentId"]?.string,
                                      aiSettingsByAgent: workspace?.raw["aiSettingsByAgent"])
    }

    private func rememberPick() {
        settingsEdited = true
        var pick = ComposerChoiceMemory.Choice(agent: agent, model: pickedModel, thinking: thinking, selection: selection)
        // Deliberate picks stay the pending intent for the same agent; an agent switch re-resolves
        // the selection from the saved bucket and starts without them.
        if let old = choices.picks[workspaceId], old.agent == agent {
            pick.tierPicked = old.tierPicked
            pick.modelPicked = old.modelPicked
            pick.thinkingPicked = old.thinkingPicked
            pick.reasoningPicked = old.reasoningPicked
        }
        choices.picks[workspaceId] = pick
    }

    /// The thinking level the server accepts for this model (ThinkingPolicy).
    private var effectiveThinking: ThinkingLevel { ThinkingPolicy.clamp(thinking, for: modelId) }

    private func applySettings(for agentId: String) {
        // The saved bucket, then the Settings defaults of the agent, the project and the server.
        // A workspace from before per-agent settings keeps its one legacy bucket (getSavedAiSettings).
        let bases = AgentDescriptor.bases(store?.agents)
        let byAgent = workspace?.raw["aiSettingsByAgent"]
        let saved = byAgent == nil || byAgent == .null ? workspace?.raw["aiSettings"] : byAgent?[agentId]
        selection = AgentDefaults.selection(model.serverConfig, agentId: agentId, projectPath: workspace?.raw["projectPath"]?.string,
                                            bases: bases, saved: saved)
        agent = agentId
        pickedModel = selection.model
        thinking = selection.thinking ?? model.defaultThinking
    }

    /// The reasoning, speed and Auto send options under the composer's picks.
    private var selectionOptions: [String: JSONValue] {
        selection.sendOptions(autoRouting: autoRoutingOn)
    }

    /// The auto model routing experiment gates the picker's Auto row and the send's Auto flags.
    private var autoRoutingOn: Bool {
        model.serverConfig?["experiments"]?[Experiment.autoModelRouting]?.bool == true
    }

    /// The composer's speed wiring (FastMode.SpeedRows): which speed rows the popover shows and
    /// the tier it marks, from the chat's own pick with the provider's preference filled in.
    private var speedRows: FastMode.SpeedRows {
        FastMode.SpeedRows(providers: model.providersConfig, serverConfig: model.serverConfig,
                           modelId: modelId, chatTier: selection.serviceTier)
    }

    /// The composer's Pro row wiring (ReasoningModes.ProRows): the route decides whether the row
    /// shows and the chat's own reasoning mode is what it marks.
    private var proRows: ReasoningModes.ProRows {
        ReasoningModes.ProRows(providers: model.providersConfig, serverConfig: model.serverConfig,
                               modelId: modelId, chatMode: selection.reasoningMode)
    }

    /// A Pro row tap: tapping the shown mode again saves standard, and a running turn reads the
    /// next send's reasoning mode from the selection like the tier does.
    private func pickPro() {
        selection.reasoningMode = ReasoningModes.toggledMode(from: proRows.shownMode, target: "pro")
        rememberPick()
        choices.picks[workspaceId]?.reasoningPicked = true
    }

    /// The deliberate picks' intent for the next send (getAiSelectionIntentForSendOptions); nil
    /// once the pick retired (the send's values are saved, or the saved settings changed after it).
    private var aiSelectionIntent: JSONValue? {
        ComposerChoiceMemory.aiSelectionIntent(pick: choices.picks[workspaceId], sentModel: modelId,
                                               sentThinking: effectiveThinking,
                                               sentReasoning: selectionOptions["reasoningMode"]?.string,
                                               sentTier: selectionOptions["serviceTier"]?.string,
                                               autoModelRouting: selectionOptions["autoModelRouting"]?.bool == true,
                                               autoThinkingLevel: selectionOptions["autoThinkingLevel"]?.bool == true)
    }

    /// A speed row tap: toggling the shown tier off saves "default", so an inherited premium
    /// provider default does not come back, and a running turn gets the new tier right away.
    private func pickSpeed(_ tier: String) {
        setSpeed(FastMode.toggledTier(from: speedRows.shownTier, target: tier))
    }

    private func setSpeed(_ next: String) {
        selection.serviceTier = next
        rememberPick()
        choices.picks[workspaceId]?.tierPicked = true
        if let store, store.isStreaming { store.setActiveTurnServiceTier(next) }
    }

    // MARK: - Layout

    private func chat(_ store: ChatStore) -> some View {
        VStack(spacing: 0) {
            if let error = store.lastError {
                errorBanner(error)
                    .onTapGesture { store.dismissError() }
                    .accessibilityHint("Dismisses the error")
            }
            if let failure = model.serverSettings.chatSaveFailure(in: workspaceId) {
                errorBanner(failure.text)
                    .onTapGesture { model.serverSettings.dismissChatSaveFailure(failure.id) }
                    .accessibilityHint("Dismisses the error")
                    .task(id: failure.id) {
                        try? await Task.sleep(for: .seconds(max(0, failure.expiresAt.timeIntervalSinceNow)))
                        model.serverSettings.dismissChatSaveFailure(failure.id)
                    }
            }
            if let notice = modelNotice {
                banner(notice, style: .info, icon: "info.circle")
                    .onTapGesture { modelNotice = nil }
                    .accessibilityHint("Dismisses the notice")
            }
            if let notice = store.commandNotice {
                banner(notice.text, style: notice.kind == .success ? .success : .info,
                       icon: notice.kind == .success ? "checkmark.circle" : "info.circle")
                    .onTapGesture { store.dismissNotice(notice.id) }
                    .task(id: notice.id) {
                        try? await Task.sleep(for: .seconds(4))
                        store.dismissNotice(notice.id)
                    }
            }
            // The transcript and the composer track the streamed text and the draft in their own
            // scopes, so a delta or a keystroke does not re-render the whole chat.
            ObservationScope { messages(store) }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { ObservationScope { bottomArea(store) } }
        // All questions answered: the collapse resets, so a later question starts expanded.
        .onChange(of: store.openQuestionIds) { old, ids in
            store.questionCollapsedOver = QuestionCardExpansion.pruned(collapsedOver: store.questionCollapsedOver, openRowIds: ids)
            guard composerFocused, sizeClass != .regular, !ids.isSubset(of: old) else { return }
            // A question that arrives mid-prompt waits as a bar; over an empty field it opens.
            if store.draft.text.isEmpty { composerFocused = false } else { store.collapseQuestion() }
        }
        // On regular width the card has its own column.
        .onChange(of: composerFocused) { _, focused in
            if focused, sizeClass != .regular { store.collapseQuestion() }
        }
        // Its top is the bars' bottom edge, the ceiling for the slash and skill menus.
        .coordinateSpace(.named(Self.chatSpace))
        .task { await store.loadSlashSources() }
        .sheet(item: Binding(get: { store.commandSheet }, set: { store.commandSheet = $0 })) { sheet in
            switch sheet {
            case .plan(let title, let content): PlanReader(title: title, markdown: content)
            case .llmRequest(let snapshot): LlmRequestSheet(snapshot: snapshot)
            }
        }
        .alert("Clear Chat History?", isPresented: Binding(get: { confirmingClear != nil }, set: { if !$0 { confirmingClear = nil } })) {
            Button("Clear", role: .destructive) {
                let typed = confirmingClear ?? ""
                confirmingClear = nil
                Task { await store.clear(soft: false, typed: typed) }
            }
            Button("Cancel", role: .cancel) { confirmingClear = nil }
        } message: {
            Text("This will remove all messages from the conversation. This action cannot be undone.")
        }
        .alert("Edit Message Before Context Boundary?", isPresented: $confirmingBoundaryEdit) {
            Button("Edit and Send", role: .destructive) { send(store, boundaryConfirmed: true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Sending this edit will discard the latest compaction or reset summary and every message after the edited one, then continue from the rewritten history.")
        }
    }

    /// What a message row shows besides its message: a change reconfigures its cell.
    private struct RowValue: Hashable {
        var message: ChatMessage
        var footer: Bool
        var context: RowContext
        var showSource = false
        var startHereDisabled = false
        var workBundleExpanded: Bool?
        var unconfirmed = false
    }

    /// Above a long turn whose first steps are not loaded.
    private struct EarlierRow: Hashable {
        var messageId: String
        var steps: Int
        var loading: Bool
    }

    /// The rows that are not messages: error cards, the Interrupted line, the status line.
    private enum ExtraRow: Hashable {
        case error(StreamFailure, retry: AutoRetryStatus?, actionable: Bool, busy: Bool, retryError: String?)
        case interrupted(canContinue: Bool, busy: Bool, error: String?)
        case status(phrase: String, startedAt: Date?, model: String?)
        case replayFailed
    }

    private struct RowContext: Hashable {
        var latestPlanToolId: String?
        var planFileToolId: String?
        var planFileContent: String?
        var implementing: Bool
        /// The newest user row: steps cards of older turns start collapsed.
        var latestUserId: String?
        var turnActive: Bool
        var bashSummaryMode: BashSummaryMode
        var density: TranscriptDensity
        /// The transcript's last tool call when it is a plan: its work bundle opens by default.
        var tailPlanToolId: String?
        /// Tool call being revealed from the Timeline tab, so its steps card expands and reports its frame.
        var revealedTool: ToolRevealRequest?
    }

    struct LatestUserRow: Equatable {
        let id: String
        let sending: Bool
        let isReaderMessage: Bool
        init(_ m: ChatMessage) {
            id = m.id
            sending = m.sendingId != nil
            isReaderMessage = m.isReaderMessage
        }
    }

    /// The server's row taking a sending row's place is the same message: a reader who scrolled
    /// up while it was confirmed stays where they are.
    static func followsNewUserRow(from old: LatestUserRow?, to new: LatestUserRow?) -> Bool {
        guard let new, new.isReaderMessage, new != old else { return false }
        return !(old?.sending == true && !new.sending)
    }

    /// A reply's row waits for its first content: the empty row the server sends as the reply
    /// starts took the list's row spacing and moved the user's message up (#8337).
    static func showsRow(_ m: ChatMessage) -> Bool {
        m.role != .assistant || !m.parts.isEmpty || m.compaction != nil || m.special != nil
    }

    /// The transcript follows the end while the reader is there (a streamed reply stays in
    /// view); a drag up stops following, and reaching the end again or sending resumes it.
    private func messages(_ store: ChatStore) -> some View {
        let messages = SpecialMessage.foldingPeerTriggers(store.messages) + store.sendingMessages
        let latestUser = messages.last(where: { $0.role == .user })
        let context = RowContext(
            latestPlanToolId: store.latestPlanToolId,
            planFileToolId: session?.planFile?.toolId,
            planFileContent: session?.planFile?.content,
            implementing: store.latestPlanToolId.map(store.implementingPlanIds.contains) ?? false,
            latestUserId: latestUser?.id,
            turnActive: store.isStreaming || !store.caughtUp,
            bashSummaryMode: model.bashSummaryMode,
            density: model.transcriptDensity,
            tailPlanToolId: messages.last(where: { !$0.tools.isEmpty })?.tools.last.flatMap { $0.name == "propose_plan" ? $0.id : nil },
            revealedTool: revealedTool
        )
        var rows: [TranscriptRow] = []
        if store.hasOlder { rows.append(TranscriptRow(id: TranscriptRow.olderID, value: store.loadingOlder)) }
        func add(_ id: String, _ row: ExtraRow) {
            rows.append(TranscriptRow(id: id, value: row))
        }
        let tailId = messages.last?.id
        // Only the newest card acts, and only once the turn is over (RetryBarrier, InterruptedBarrier).
        let turnOver = !store.isStreaming && store.caughtUp && store.reconnectAttempt == 0
        let items = TranscriptItem.build(messages)
        let status = activity(store)
        let tailGroup = items.last?.activity
        for item in items {
            let i: Int
            switch item {
            case .group(let group):
                let value = ActivityGroupRow(group: group, expanded: activityExpansion.isExpanded(group),
                                             openEvents: activityExpansion.events.intersection(group.events.map(\.id)),
                                             lifecyclePhrase: group.id == tailGroup?.id ? status.lifecyclePhrase : nil,
                                             revealedTool: revealedTool,
                                             bashSummaryMode: context.bashSummaryMode)
                rows.append(TranscriptRow(id: group.id, value: value, isLive: group.isLive))
                continue
            case .message(let index): i = index
            }
            let m = messages[i]
            if Self.showsRow(m) {
                if let earlier = m.earlier {
                    rows.append(TranscriptRow(id: TranscriptRow.earlierID(m.id),
                                              value: EarlierRow(messageId: m.id, steps: earlier.steps, loading: store.loadingEarlier.contains(m.id))))
                }
                let value = RowValue(message: m, footer: Self.showFooter(at: i, in: messages), context: context,
                                     showSource: sourceShown.contains(m.id), startHereDisabled: !store.caughtUp || store.isStreaming || startingHere,
                                     workBundleExpanded: workBundleExpanded[m.id],
                                     unconfirmed: m.sendingId.map(store.draft.isUnconfirmed) ?? false)
                rows.append(TranscriptRow(id: m.id, value: value, isLive: m.isStreaming, startsAfter: m.earlier?.through))
            }
            let tail = m.id == tailId
            if let failure = m.failure {
                add("error." + m.id, .error(failure, retry: tail ? store.autoRetry : nil, actionable: tail && turnOver,
                                            busy: store.retrying, retryError: tail ? store.retryError : nil))
            } else if m.isPartial, !m.isStreaming {
                add("interrupted." + m.id, .interrupted(canContinue: tail && turnOver, busy: store.retrying, error: tail ? store.retryError : nil))
            }
        }
        // Stopped before the first token: the tail is the user's message.
        if let last = messages.last, last.role == .user, !store.isStreaming, store.lifecyclePhase == "interrupted" {
            add("interrupted.tail", .interrupted(canContinue: turnOver, busy: store.retrying, error: store.retryError))
        }
        if tailGroup?.isLive != true, let phrase = status.phrase {
            add("status", .status(phrase: phrase, startedAt: store.turnStartedAt, model: store.streamThinking?.model ?? modelId))
        }
        if store.replayFailed { add("replayFailed", .replayFailed) }
        return ZStack {
            TranscriptCollection(
                rows: rows,
                controller: transcript,
                topSafeArea: topSafeArea,
                bottomSafeArea: bottomSafeArea,
                onTap: { composerFocus.blur() },
                onJumpToEndChange: { offersJumpToEnd = $0 },
                onUserDrag: { revealGeneration += 1 },
                onReachLoader: { id in
                    if id == TranscriptRow.olderID {
                        loadOlder(store)
                    } else if let row = rows.first(where: { $0.id == id })?.value.base as? EarlierRow {
                        loadEarlier(row.messageId, store)
                    }
                }
            ) { row in
                if row.id == TranscriptRow.olderID {
                    LoadOlderButton(loading: store.loadingOlder) { loadOlder(store) }
                } else if let earlier = row.value.base as? EarlierRow {
                    earlierButton(earlier, store)
                } else if let value = row.value.base as? RowValue {
                    messageRow(value, store: store)
                        .environment(\.trimmedToolStore, store)
                } else if let group = row.activity {
                    activityRow(group, store: store)
                        .environment(\.trimmedToolStore, store)
                } else if let extra = row.value.base as? ExtraRow {
                    extraRow(extra, store: store)
                }
            }
            // Keyboard avoidance would shrink the frame while the bottom inset also grows by
            // the keyboard; the collection view insets its content by the whole safe area.
            .ignoresSafeArea(edges: .vertical)
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { bottomSafeArea = $0 }
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { topSafeArea = $0 }
            .chatTopFade()
            .onChange(of: latestUser.map(LatestUserRow.init)) { old, new in
                // The user's own new message always brings the stream back into view.
                if Self.followsNewUserRow(from: old, to: new) { transcript.scrollToEnd(animated: old != nil) }
            }
            // Replaying a long transcript lays out in several passes; showing it only once the
            // server has caught up avoids watching the list jump to the bottom.
            // A reconnect keeps the last transcript on screen until the new replay swaps in.
            .opacity(store.hasLoaded || store.replayFailed ? 1 : 0)
            // The stack already sits inside the safe area: its proxy still reports the insets.
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { transcriptHeight = $0 }
            if !store.hasLoaded, !store.replayFailed {
                ProgressView().controlSize(.regular)
            }
            if offersJumpToEnd, store.hasLoaded {
                JumpToEndButton { transcript.scrollToEnd(animated: true) }
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, 8)
            }
        }
    }

    @ViewBuilder private func extraRow(_ row: ExtraRow, store: ChatStore) -> some View {
        switch row {
        case .error(let failure, let retry, let actionable, let busy, let retryError):
            StreamErrorCard(failure: failure, retry: retry, actionable: actionable, busy: busy, retryError: retryError,
                            onRetry: { Task { await store.retry(options: sendOptions) } },
                            onStopRetrying: { Task { await store.stopRetrying() } },
                            onCompact: { Task { await store.compactAndRetry(options: sendOptions) } })
        case .interrupted(let canContinue, let busy, let error):
            InterruptedMarker(canContinue: canContinue, busy: busy, error: error) { continueTurn(store) }
        case .status(let phrase, let startedAt, let model):
            StatusLineView(phrase: phrase, startedAt: startedAt, model: model)
                .accessibilityAddTraits(.updatesFrequently)
        case .replayFailed:
            ReplayFailedCard {
                store.stop()
                store.start()
            }
        }
    }

    /// InterruptedBarrier's Continue: a system abort retries as RetryBarrier does, a user stop
    /// resumes (useResumeStream).
    private func continueTurn(_ store: ChatStore) {
        Task {
            if store.lastAbortReason == "system" {
                await store.retry(options: sendOptions)
            } else {
                await store.resume(options: sendOptions)
            }
        }
    }

    /// What the status line says now (docs/02 §4.1).
    private func activity(_ store: ChatStore) -> ChatActivity {
        let streaming = store.messages.last(where: \.isStreaming)
        let runningTool = streaming?.tools.last(where: { $0.state == .running })
        var a = ChatActivity()
        a.turnActive = store.isStreaming || store.autoCompacting
        a.catchingUp = store.isCatchingUp && store.hasLoaded
        a.reconnecting = store.reconnectAttempt > 0
        a.interrupting = store.interrupting
        a.compacting = store.autoCompacting || streaming?.compaction != nil
        a.runtimeDetail = store.runtimeDetail
        a.runningToolName = runningTool.map { $0.name }
        // The row's own state: reading `activity` re-rendered the transcript on every workspace's activity event.
        a.workspaceStatusMessage = model.list?.rowState(workspaceId).activity?.statusLine?.message
        if let last = streaming?.parts.last {
            switch last {
            case .reasoning: a.isReasoning = true
            case .text: a.isStreamingText = true
            case .tool: break
            }
        }
        a.waitingForAnswer = store.pendingQuestion != nil && agent == "exec"
        a.hasOutput = !(streaming?.parts.isEmpty ?? true)
        return a
    }

    private func earlierButton(_ row: EarlierRow, _ store: ChatStore) -> some View {
        LoadOlderButton(title: row.steps == 1 ? "1 earlier step" : "\(row.steps) earlier steps", loading: row.loading) {
            loadEarlier(row.messageId, store)
        }
    }

    private func loadEarlier(_ messageId: String, _ store: ChatStore) {
        guard !store.loadingEarlier.contains(messageId) else { return }
        transcript.holdPlace()
        Task { await store.loadEarlier(messageId) }
    }

    private func copyReply(_ m: ChatMessage, _ store: ChatStore) {
        guard m.earlier != nil else { return UIPasteboard.general.string = m.text }
        Task {
            guard let whole = await store.whole(m) else { return store.report("The reply's earlier steps could not be loaded. Try again.") }
            UIPasteboard.general.string = whole.text
        }
    }

    private func loadOlder(_ store: ChatStore) {
        guard !store.loadingOlder else { return }
        // The rows being read stay put while the older page lands above them.
        transcript.holdPlace()
        Task { await store.loadOlder() }
    }

    private func inspectTool(_ tool: ToolCall) {
        selectedToolId = tool.id
    }

    private func activityRow(_ row: ActivityGroupRow, store: ChatStore) -> some View {
        ActivityGroupView(row: row, toggleGroup: {
            activityExpansion.groups[row.group.id] = !row.expanded
        }, toggleEvent: { id in
            activityExpansion.events.formSymmetricDifference([id])
        }, inspect: inspectTool) { event, compact in
            ActivityDetails(event: event) {
                ForEach(event.work) { message in
                    if let earlier = message.earlier {
                        earlierButton(EarlierRow(messageId: message.id, steps: earlier.steps, loading: store.loadingEarlier.contains(message.id)), store)
                    }
                    ForEach(bodyElements(message)) { element in
                        switch element.kind {
                        case .reasoning(let text, let live):
                            ThinkingBlock(text: text, startedAt: message.reasoningStartedAt, endedAt: message.reasoningEndedAt,
                                          isStreaming: live, replayVersion: store.replayVersion, inActivity: true)
                        case .tools(let tools):
                            ToolGroupCard(tools: tools, revealedTool: row.revealedTool,
                                          activityCompact: compact, bashSummaryMode: row.bashSummaryMode, onTap: inspectTool)
                        case .text, .plan, .answered: EmptyView()
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func messageRow(_ value: RowValue, store: ChatStore) -> some View {
        let m = value.message
        if case .request(let command, _)? = m.compaction {
            CompactionRequestMarker(command: command)
        } else if case .summary(let source)? = m.compaction {
            CompactionCard(message: m, source: source, replayVersion: store.replayVersion)
        } else if let special = m.special {
            SpecialMessageView(special: special, message: m)
        } else if m.role == .user {
            let shown = StagedAttachmentNotice.parse(ReviewNote.typedText(m.text, reviews: m.reviews))
            let images = m.files.filter(\.isImage).compactMap(\.filePart)
            let onEdit: (() -> Void)? = m.editText == nil || m.sendingId != nil ? nil : {
                Task {
                    await store.openEdit(m)
                    if store.editing?.messageId == m.id { composerFocus.focus() }
                }
            }
            let editDisabled = !store.caughtUp || !store.draft.hydrated || store.editSending || store.isCompacting
            VStack(spacing: 6) {
                ForEach(Array(m.reviews.enumerated()), id: \.offset) { _, r in
                    ReviewNoteChip(data: r, maxWidth: 300).frame(maxWidth: .infinity, alignment: .trailing)
                }
                if !shown.text.isEmpty {
                    UserBubble(text: shown.text, sending: m.sendingId != nil, unconfirmed: value.unconfirmed,
                               onEdit: onEdit, editDisabled: editDisabled)
                }
                VStack(spacing: 6) {
                    ForEach(m.files.filter(\.isTrimmedImage), id: \.trimmedIndex) { file in
                        TrimmedPartLoader(size: 96) { await store.loadWhole([file], of: m.id) }
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    if !images.isEmpty {
                        ImageThumbnailRow(parts: images)
                            .frame(maxWidth: 300, alignment: .trailing)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    ForEach(Array(m.files.filter { !$0.isImage && !$0.isTrimmedImage }.enumerated()), id: \.offset) { _, f in AttachmentChip(file: f) }
                    ForEach(shown.attachments) { a in AttachmentChip(file: AttachedFile(name: a.filename ?? "File", mediaType: a.mediaType)) }
                }
                // A message of files only has no bubble: its files carry the Edit action instead.
                .contextMenu {
                    if shown.text.isEmpty, let onEdit {
                        Button(action: onEdit) { Label("Edit", systemImage: "pencil") }
                            .disabled(editDisabled)
                    }
                }
                if value.unconfirmed { UnconfirmedSendFooter { store.draft.triggerResolution(afterStop: true) } }
            }
        } else {
            let elements = bodyElements(m)
            let work = elements.map(\.workElement)
            let bundle = value.context.density == .hyper ? WorkBundle.of(work, message: m) : nil
            let expanded = bundle.map { value.workBundleExpanded ?? $0.defaultExpanded(work, tailPlanToolId: value.context.tailPlanToolId) } ?? true
            VStack(alignment: .leading, spacing: 10) {
                if let bundle {
                    WorkBundleHeader(bundle: bundle, expanded: expanded) { workBundleExpanded[m.id] = !expanded }
                }
                ForEach(elements[bundle?.shown(elements.count, expanded: expanded) ?? 0..<elements.count]) { element in
                    elementView(element, message: m, showSource: value.showSource, bashSummaryMode: value.context.bashSummaryMode,
                                revealedTool: value.context.revealedTool, store: store)
                }
                if value.footer {
                    MessageFooter(message: m, onCopy: { copyReply(m, store) }, onFork: workspace?.isScratch == true ? nil : { fork(from: m) },
                                  forkDisabled: !store.caughtUp || forking,
                                  onStartHere: { startHereTarget = m }, startHereDisabled: value.startHereDisabled,
                                  showSource: Binding(get: { sourceShown.contains(m.id) }, set: { on in
                                      if on { sourceShown.insert(m.id) } else { sourceShown.remove(m.id) }
                                  }))
                }
            }
        }
    }

    private struct BodyElement: Identifiable {
        enum Kind {
            case text(String)
            case reasoning(String, live: Bool)
            case tools([ToolCall])
            case plan(ToolCall)
            case answered(AnsweredQuestions, toolCallId: String)
        }
        let id: String
        let kind: Kind

        var workElement: WorkBundle.Element {
            if case .text = kind { return .init(id: id, isText: true) }
            return .init(id: id, isText: false)
        }
    }

    /// Message parts with consecutive tool calls collapsed into group / plan elements.
    private func bodyElements(_ m: ChatMessage) -> [BodyElement] {
        var out: [BodyElement] = []
        var run: [ToolCall] = []
        var thinkingIndex: Int?
        func flush() {
            var group: [ToolCall] = []
            func pushGroup() {
                if let first = group.first {
                    // Named by its first call only: a new call must not make it a new card,
                    // which dropped the reader's toggle and restarted every spinner in it.
                    out.append(BodyElement(id: "grp-" + first.id, kind: .tools(group)))
                    group = []
                }
            }
            for tool in run {
                if tool.name == "propose_plan" {
                    pushGroup()
                    out.append(BodyElement(id: tool.id, kind: .plan(tool)))
                } else if let answered = AnsweredQuestions(tool: tool) {
                    pushGroup()
                    out.append(BodyElement(id: "ans-" + tool.id, kind: .answered(answered, toolCallId: tool.id)))
                } else if !ToolMeta.hidden.contains(tool.name) {
                    group.append(tool)
                }
            }
            pushGroup()
            run = []
        }
        for part in m.parts {
            switch part {
            case .text(_, let t):
                // Whitespace-only text between reasoning and a tool call is hidden, as on the web.
                guard !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                if !run.isEmpty { flush() }
                out.append(BodyElement(id: part.id, kind: .text(t)))
            case .reasoning(_, let raw):
                // All of a turn's reasoning shows as one Thinking block where it first began, so
                // tool calls separated only by more thinking stay in one group (as designed).
                let t = ThinkingBlock.tidy(raw)
                guard !t.isEmpty else { continue }
                if let i = thinkingIndex, case .reasoning(let prev, _) = out[i].kind {
                    out[i] = BodyElement(id: out[i].id, kind: .reasoning(prev + "\n\n" + t, live: false))
                } else {
                    if !run.isEmpty { flush() }
                    thinkingIndex = out.count
                    out.append(BodyElement(id: part.id, kind: .reasoning(t, live: false)))
                }
            case .tool(let t):
                run.append(t)
            }
        }
        if !run.isEmpty { flush() }
        if let i = thinkingIndex, m.isStreaming, case .reasoning? = m.parts.last, case .reasoning(let t, _) = out[i].kind {
            out[i] = BodyElement(id: out[i].id, kind: .reasoning(t, live: true))
        }
        return out
    }

    @ViewBuilder private func elementView(_ el: BodyElement, message m: ChatMessage, showSource: Bool, bashSummaryMode: BashSummaryMode,
                                         revealedTool: ToolRevealRequest?, store: ChatStore) -> some View {
        switch el.kind {
        case .text(let text):
            if showSource {
                MarkdownSourceView(text: text)
            } else {
                let live = m.isStreaming && el.id == m.parts.last?.id
                StreamingText(text: text, liveReplayVersion: live ? store.replayVersion : nil) {
                    AssistantTextView(text: $0)
                }
            }
        case .reasoning(let text, let live):
            ThinkingBlock(text: text, startedAt: m.reasoningStartedAt, endedAt: m.reasoningEndedAt,
                          isStreaming: live, replayVersion: store.replayVersion)
        case .tools(let tools):
            ToolGroupCard(tools: tools, revealedTool: revealedTool,
                          isLatestTurn: isLatestTurn(m, in: store.messages), bashSummaryMode: bashSummaryMode, onTap: inspectTool)
        case .answered(let answered, let toolCallId):
            AnsweredQuestionsLine(answered: answered)
                .modifier(TranscriptToolFrameModifier(toolCallId: toolCallId))
        case .plan(let tool):
            PlanCard(
                tool: tool,
                modelName: m.model,
                timestamp: m.timestamp,
                canImplement: store.latestPlanToolId == tool.id && !store.implementingPlanIds.contains(tool.id),
                fileContent: session?.planFile?.toolId == tool.id ? session?.planFile?.content : nil,
                onImplement: {
                    guard modelReady(store) else { return }
                    // The composer moves to Exec with it, so the next message does not go back to Plan.
                    applySettings(for: "exec")
                    rememberPick()
                    let file = session?.planFile?.toolId == tool.id ? session?.planFile?.content : nil
                    Task {
                        try? await store.implement(plan: tool, planFile: file, options: sendOptions)
                    }
                },
                onRevise: {
                    revisingPlan = true
                    composerFocus.focus()
                },
                onStartHere: {
                    try await store.startHere(plan: tool, planFile: session?.planFile?.toolId == tool.id ? session?.planFile?.content : nil)
                },
                startHereDisabled: store.isStreaming || !store.caughtUp
            )
            .modifier(TranscriptToolFrameModifier(toolCallId: tool.id))
        }
    }

    private func isLatestTurn(_ m: ChatMessage, in messages: [ChatMessage]) -> Bool {
        guard let lastUser = messages.lastIndex(where: { $0.role == .user }) else { return true }
        guard let i = messages.firstIndex(where: { $0.id == m.id }) else { return true }
        return i > lastUser
    }

    /// Footer only under the last assistant message of a turn, once it has finished streaming.
    static func showFooter(at i: Int, in messages: [ChatMessage]) -> Bool {
        let m = messages[i]
        guard m.role == .assistant, m.special == nil, !m.isStreaming, m.hasVisibleText else { return false }
        return i == messages.count - 1 || messages[i + 1].role == .user
    }

    /// The docks present now, in display order (docs/02 §4.2).
    private func presentDocks(_ store: ChatStore) -> Set<ChatDock> {
        var docks: Set<ChatDock> = []
        if store.reconnectAttempt > 0 { docks.insert(.connection) }
        if store.queued != nil { docks.insert(.queued) }
        if store.notSent != nil || !store.visibleHeldInputs.isEmpty { docks.insert(.notSent) }
        return docks
    }

    @ViewBuilder private func bottomArea(_ store: ChatStore) -> some View {
        let short = keyboardUp || ChatDock.isShort(transcript: transcriptHeight, docks: docksHeight, expandedDocks: expandedDocksHeight)
        let docks = ChatDock.visible(presentDocks(store), short: short)
        VStack(spacing: ComposerBottomPadding.gap) {
            // Shown with the transcript, not before: chips mounting after it would move it.
            if store.hasLoaded {
                ObservationScope {
                    ActivityLine(state: activityState(store), open: activityBinding, prs: workspacePRs)
                }
            }
            if !docks.shown.isEmpty {
                VStack(spacing: 10) {
                    ForEach(docks.shown, id: \.self) { dock in
                        dockView(dock, store: store, hidden: dock == docks.shown.last ? docks.hidden : 0)
                            .transition(.opacity)
                    }
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    docksHeight = height
                    if docks.hidden == 0 { expandedDocksHeight = height }
                }
            }
            if let approval = store.openApproval {
                SandboxApprovalCard(approval: approval, busy: store.answersInFlight.contains(approval.toolCallId)) { approved in
                    try await store.answerSandbox(approval, approved: approved)
                }
                .id(approval.toolCallId)
                .strayTapEdge()
            } else {
                let question = sizeClass == .regular ? nil : store.pendingQuestion
                if let question {
                    // The stack's top stays below the bars: with the keyboard up, 55% of the window
                    // put the card's header under them.
                    QuestionCard(question: question, form: formBinding(store, question.toolCallId),
                                 busy: store.answersInFlight.contains(question.toolCallId),
                                 maxHeight: questionCardHeight > 0 ? questionCardHeight + bottomStackTop - 8 : nil,
                                 expanded: store.questionExpanded,
                                 onToggle: {
                                     composerFocused = false
                                     store.toggleQuestionCollapse()
                                 }) { answers in
                        guard modelReady(store) else { return }
                        Task { try? await store.answer(question, answers: answers, options: sendOptions) }
                    }
                    // A new call gets fresh state: the old page index could be out of its range.
                    .id(question.toolCallId)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { questionCardHeight = $0 }
                }
                let text = store.draft.text
                let caret = cursorOffset(in: text)
                let fileScope = FileCompletions.Scope.workspace(workspaceId)
                let fileToken = caret.flatMap { FileCompletions.token(in: text, cursor: $0) }
                let fileRows = fileCompletions.suggestions(for: fileScope, token: fileToken, server: model.servers.currentID)
                let inlineToken = fileToken == nil && pickedInline != text ? caret.flatMap { InlineSkills.token(in: text, cursor: $0) } : nil
                let inlineRows = inlineToken.map { InlineSkills.suggestions($0.partial, skills: store.skills) } ?? []
                // The Clear alert is modal: while it is up the field is not interactive, and the web's
                // confirm modal covers its list in the same window, so the suggestions wait.
                let slash = fileToken == nil && inlineToken == nil && pickedSlash != text && confirmingClear == nil
                    ? SlashCommands.suggestions(text, skills: store.skills, plugins: store.pluginCommands, experiments: experiments) : []
                Composer(
                    text: Binding(get: { store.draft.text }, set: { store.draft.setText($0) }),
                    focused: $composerFocused, selection: $composerSelection,
                    // Each agent has its own saved model and thinking, as Implement applies them.
                    agent: Binding(get: { agent }, set: { if $0 != agent { applySettings(for: $0); rememberPick() } }),
                    // A concrete pick ends Auto for its dimension, as the web composer's pick does.
                    modelId: Binding(get: { modelId }, set: { pickedModel = $0; selection.autoModel = false; rememberPick(); choices.picks[workspaceId]?.modelPicked = true }),
                    thinking: Binding(get: { effectiveThinking }, set: { thinking = $0; selection.autoThinking = false; rememberPick() }),
                    agents: store.agents,
                    // The Auto row turns Auto back on and keeps the current model as the fallback.
                    autoRouting: autoRoutingOn,
                    autoActive: autoRoutingOn && selection.autoModel,
                    onPickAuto: { selection.autoModel = true; rememberPick() },
                    placeholder: placeholder(store, question: question != nil),
                    isStreaming: store.isStreaming,
                    sending: sideChatOpening,
                    contextFraction: store.contextTokens.map { min(1, Double($0) / Double(ModelName.contextWindow(store.contextModel(selected: modelId)))) },
                    ready: canDispatch(store) || canDefer(store),
                    attachments: store.draft.visibleAttachments,
                    processingAttachments: store.processingAttachments,
                    minimized: question != nil && store.questionExpanded && !composerFocused,
                    maxLines: windowHeight < XumMetrics.shortWindow ? 3 : 6,
                    onPick: { count, load in store.attachFiles(count: count, loading: load) },
                    onRemoveAttachment: { store.draft.removeAttachment($0) },
                    reviews: session?.composerReviews ?? [],
                    onDetachReview: { session?.removeReview($0, delete: false) },
                    onDeleteReview: { session?.removeReview($0, delete: true) },
                    onSend: { send(store) },
                    onSendAfterTurn: { send(store, dispatch: .turnEnd) },
                    onStop: { Task { try? await store.interrupt() } },
                    onCancelEdit: store.editing == nil ? nil : { store.cancelEdit() },
                    focusRequester: composerFocus,
                    onContext: { openInfo() },
                    onPickSpeed: speedRows.provider == nil ? nil : { pickSpeed($0) },
                    ultrafast: speedRows.ultrafast,
                    shownTier: speedRows.shownTier,
                    onPickPro: proRows.available ? { pickPro() } : nil,
                    // The web chip's proModeActive also requires the route's availability, so a
                    // retained pro preference on a route that cannot send it shows no badge.
                    proActive: proRows.available && proRows.shownMode == "pro",
                    // A deliberate thinking tap marks the pick even when the level stays; the clamp
                    // a model row applies is not a pick (web setThinkingLevel, ThinkingContext.tsx:90,
                    // vs setWorkspaceModelWithOrigin, modelChange.ts:96, which marks only model).
                    onPickThinking: { level in
                        rememberPick()
                        choices.picks[workspaceId]?.thinkingPicked = true
                        // Mid-turn nudge with the picked level (not the stale binding value): the
                        // new level also applies to the running turn's next step (web
                        // requestActiveTurnThinkingLevel, best effort, silent on errors).
                        store.requestActiveTurnThinkingLevel(level)
                    }
                )
                .task(id: FileCompletionTaskKey(server: model.servers.currentID, scope: fileScope, token: fileToken)) {
                    fileCompletions.setClient(model.servers.currentClient)
                    await fileCompletions.fetch(scope: fileScope, token: fileToken, server: model.servers.currentID)
                }
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.chatSpace)).minY } action: { composerTop = $0 }
                .strayTapEdge()
                // The menu covers the docks and scrolls in the room left above the composer: a
                // menu in the stack pushed the composer behind the keyboard on the open Duo.
                .menuAbove(focused: composerFocused, text: text) {
                    let room = max(composerTop - ComposerBottomPadding.gap - 8, 56)
                    if let fileToken, !fileRows.isEmpty {
                        SlashMenu(suggestions: fileRows, maxHeight: room) { s in
                            fileCompletions.clear()
                            setComposer(store, FileCompletions.apply(s, token: fileToken, to: text))
                        }
                    } else if let inlineToken, !inlineRows.isEmpty {
                        SlashMenu(suggestions: inlineRows, maxHeight: room) { s in
                            let picked = InlineSkills.apply(s, token: inlineToken, to: text)
                            pickedInline = picked.text
                            setComposer(store, picked)
                        }
                    } else if !slash.isEmpty {
                        SlashMenu(suggestions: slash, maxHeight: room) { s in
                            pickedSlash = s.replacement
                            setComposer(store, SlashCommands.apply(s))
                        }
                    }
                }
            }
        }
        .animation(.easeInOut(duration: 0.2), value: docks.shown)
        // A measurement of other docks says nothing about these: decide on the current height
        // until they show unfolded once.
        .onChange(of: presentDocks(store)) { expandedDocksHeight = nil }
        .readableBottomColumn()
        .padding(.top, 4)
        .padding(.bottom, composerBottomPadding)
        .strayTapShield(bottomInset: homeIndicatorInset)
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.chatSpace)).minY } action: { bottomStackTop = $0 }
        .animation(.easeOut(duration: 0.25), value: keyboardUp)
    }

    private func activityState(_ store: ChatStore) -> ActivityLineState {
        ActivityLineState(todos: store.lineTodos,
                          tray: SubAgentTray(workspaces: model.list?.workspaces ?? [], parentId: workspaceId, activity: model.list?.activity ?? [:]),
                          bashes: lineStore?.visibleProcesses ?? [],
                          watchers: lineStore?.watchers ?? [],
                          instructions: lineStore?.instructions)
    }

    /// On regular width the panel takes the side column, in place of the info panel.
    private var activityBinding: Binding<ActivityChipKind?> {
        Binding(get: { openActivity }, set: { kind in
            if kind != nil, sizeClass == .regular {
                showInfo = false
            }
            withAnimation { openActivity = kind }
        })
    }

    private var composerBottomPadding: CGFloat {
        ComposerBottomPadding.value(keyboardUp: keyboardUp, homeIndicatorInset: homeIndicatorInset)
    }

    @ViewBuilder private func dockView(_ dock: ChatDock, store: ChatStore, hidden: Int) -> some View {
        switch dock {
        case .connection:
            ConnectionDock(serverName: serverName, attempt: store.reconnectAttempt, nextAttemptAt: store.nextAttemptAt, hidden: hidden) {
                store.retryConnectionNow()
            }
        case .queued:
            if let q = store.queued {
                QueuedDock(queued: q, error: store.queuedActionError.flatMap { $0.queuedId == q.id ? $0.message : nil },
                           sendingNow: store.sendingQueuedNowId == q.id, canSendNow: store.isStreaming, hidden: hidden,
                           onSendNow: { Task { await store.sendQueuedNow() } },
                           onRemove: { Task { await store.removeQueued() } },
                           onEdit: { Task { await store.editQueued() } },
                           editDisabled: store.editing != nil || store.editSending,
                           onMode: { mode in Task { await store.setQueueDispatchMode(mode) } })
            }
        case .notSent:
            if let held = store.visibleHeldInputs.first {
                NotSentDock(reason: store.notSent?.reason, text: held.text, hidden: hidden,
                            onSendAgain: { Task { await store.sendHeld(held.id) } },
                            onDiscard: { Task { await store.discardHeld([held.id]) } })
            } else if let notSent = store.notSent {
                NotSentDock(reason: notSent.reason, hidden: hidden, onDiscard: { store.dismissNotSent() }, discardLabel: "Dismiss")
            }
        }
    }

    /// The field's placeholder by state (docs/02 §5).
    private func placeholder(_ store: ChatStore, question: Bool) -> String {
        if store.reconnectAttempt > 0, store.hasLoaded { return "Message, sent when \(serverName) is back" }
        if !canDispatch(store) { return "Loading…" }
        if question { return "Message" }
        if store.isStreaming { return "Queue a follow-up" }
        if revisingPlan || (store.latestPlanToolId != nil && agent == "plan") { return "Ask for changes to the plan" }
        return "Message"
    }

    private func openInfo() {
        withAnimation {
            openActivity = nil
            showInfo = true
        }
    }

    private func errorBanner(_ text: String) -> some View {
        ErrorAlertBox(message: text)
            .lineLimit(8)
            .accessibilityElement(children: .combine)
            .contentShape(Rectangle())
            .padding(.horizontal, 16)
            .padding(.top, 8)
    }

    private func banner(_ text: String, style: ToastView.Style, icon: String) -> some View {
        ToastView(style: style, text: text, systemImage: icon)
            .padding(.horizontal, 16)
            .padding(.top, 8)
    }

    // MARK: - Actions

    /// The composer's send options (the web's getSendOptionsFromStorage).
    private var sendOptions: [String: JSONValue] {
        selectionOptions.merging(["model": .string(modelId), "agentId": .string(agent), "thinkingLevel": .string(effectiveThinking.rawValue)]) { _, new in new }
    }

    /// A send needs the whole transcript (the desktop's transcript barrier: a send on partial
    /// history acts on what the user cannot see), the stored draft (a send writes the composer
    /// text over it) and this server's models (until they load, the default and the built-in
    /// fallback list can name models it does not route).
    private func canDispatch(_ store: ChatStore) -> Bool { store.caughtUp && store.draft.loaded && model.modelsLoaded }

    private func modelReady(_ store: ChatStore) -> Bool {
        if canDispatch(store) { return true }
        store.report(store.caughtUp && store.draft.loaded ? "This server's models are still loading. Try again in a moment."
                                                          : "The chat is still loading. Try again in a moment.")
        return false
    }

    /// The server is away but the transcript is on screen: a send waits for it (docs/02 §5).
    private func canDefer(_ store: ChatStore) -> Bool { store.reconnectAttempt > 0 && store.hasLoaded && store.draft.loaded && model.modelsLoaded }

    /// What can let a deferred Send go: a replay catching up, files finishing, the chat getting ready.
    private var deferredSendKey: [Int] {
        guard let store else { return [] }
        return [store.catchUps, store.processingAttachments, canDispatch(store) ? 1 : 0]
    }

    private func sendDeferred() {
        guard let store, canDispatch(store), let dispatch = store.deferredSendToMake() else { return }
        send(store, dispatch: dispatch)
    }

    /// A picked model the server no longer offers falls back to its default, said once.
    private func noteMissingModel() {
        guard model.modelsLoaded, let picked = pickedModel, !model.offersModel(picked), noticedMissingModel != picked else { return }
        noticedMissingModel = picked
        modelNotice = "\(ModelName.display(picked)) is not available on \(serverName). Using \(ModelName.display(model.defaultModel))."
    }

    /// StartHereModal's OK (useStartHere.ts).
    private func startHere(from m: ChatMessage) {
        guard let store, !startingHere else { return }
        startHereTarget = nil
        startingHere = true
        Task {
            defer { startingHere = false }
            do {
                try await store.startHere(from: m)
            } catch {
                store.report("Failed to start here: \(error.localizedDescription)")
            }
        }
    }

    /// AssistantMessage's "Fork": a new workspace from this response, then switch to it.
    private func fork(from m: ChatMessage) {
        guard !forking, store?.caughtUp == true else { return }
        forking = true
        Task {
            defer { forking = false }
            do {
                try await model.forkAndOpen(workspaceId, sourceMessageId: m.id)
            } catch {
                store?.report("Failed to fork chat: \(error.localizedDescription)")
            }
        }
    }

    /// Where the caret sits in `text`, in Characters: the end before the field reports one, nil
    /// while a range is selected.
    /// A menu pick's text, with the caret where the pick puts it: a text change alone leaves
    /// the caret where it was, so typing went into the middle of the picked word (#8422).
    private func setComposer(_ store: ChatStore, _ picked: (text: String, cursor: Int)) {
        store.draft.setText(picked.text)
        composerSelection = TextSelection(insertionPoint: picked.text.index(picked.text.startIndex, offsetBy: picked.cursor))
    }

    /// The experiments the server has on, for the slash menu's gated commands.
    private var experiments: Set<String> {
        Set((model.serverConfig?["experiments"]?.object ?? [:]).filter { $0.value.bool == true }.keys)
    }

    private func cursorOffset(in text: String) -> Int? {
        guard let indices = composerSelection?.indices else { return text.count }
        guard case .selection(let range) = indices, range.isEmpty else { return nil }
        let caret = min(range.lowerBound, text.endIndex)
        return text.distance(from: text.startIndex, to: caret)
    }

    /// The web composer's handleSend: a typed command runs as the web runs it, anything else is
    /// a message (the draft takes it out of the composer and puts it back if it was not sent).
    /// The draft takes the text as typed and trims what it sends, as the web composer does: a
    /// trimmed take would not match the composer text the backend removes it from.
    private func send(_ store: ChatStore, dispatch: QueuedMessage.DispatchMode = .toolEnd, boundaryConfirmed: Bool = false) {
        let typed = store.draft.text
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = store.draft.visibleAttachments
        guard let session, !text.isEmpty || !attachments.isEmpty || !session.composerReviews.isEmpty,
              store.processingAttachments == 0, session.preparingSend == nil else { return }
        if canDefer(store) {
            store.deferredSend = dispatch
            return
        }
        guard modelReady(store) else { return }
        if store.editing?.crossesBoundary == true, !boundaryConfirmed {
            confirmingBoundaryEdit = true
            return
        }
        store.deferredSend = nil
        revisingPlan = false
        let options = sendOptions
        // Read from the text as typed, so `/skill … $other` names both and the slash ref wins.
        let inline = InlineSkills.refs(in: text, skills: store.skills)
        let inlineMetadata = InlineSkills.metadata(nil, adding: inline)
        if workspace?.isSideChat == true, SlashCommands.refusedInSideChat(text) {
            store.report(SlashCommands.sideChatRefusal)
            return
        }
        var command = SlashCommands.parse(text, skills: store.skills)
        // With attachments, /goal <objective> is sent as a message, which keeps the files.
        if case .goal(.set)? = command, !attachments.isEmpty { command = nil }
        switch command {
        case nil:
            // Captured before markPickSent: a re-pick equal to the saved settings retires the
            // pick at once, and its deliberate intent must still ride the send (the web
            // captures the intent before it consumes the pick).
            let intent = aiSelectionIntent
            markPickSent()
            session.sendMessage(typed: typed, metadata: inlineMetadata, attachments: attachments, options: options, dispatch: dispatch, aiSelectionIntent: intent)
        case .clear? where store.editing != nil, .compact? where store.editing != nil:
            store.report("Cancel editing to run this command.")
        case .clear(let soft)?:
            if attachments.contains(where: { if case .staged = $0.kind { true } else { false } }) {
                store.report("This command cannot include staged files. Remove them or send a normal message.")
            } else if soft {
                Task { await store.clear(soft: true, typed: typed) }
            } else {
                confirmingClear = typed
            }
        case .compact(let maxTokens, let model, let continueMessage)?:
            Task {
                await store.compact(maxOutputTokens: maxTokens, model: model, continueMessage: continueMessage, typed: typed,
                                    attachments: attachments, options: options, dispatch: dispatch, skillRefs: inline)
            }
        case .skill(let skill, let message, let arguments)?:
            let metadata = InlineSkills.metadata(SlashCommands.skillMetadata(skill, rawCommand: StagedAttachmentNotice.append(text, attachments), arguments: arguments),
                                                 adding: inline)
            // Same as a plain message: a slash-skill send consumes the pick, so its deliberate
            // intent must ride it too or a later reawakening can overwrite the user's choice.
            let intent = aiSelectionIntent
            markPickSent()
            session.sendMessage(typed: typed, message: message, metadata: metadata, attachments: attachments, options: options, dispatch: dispatch, aiSelectionIntent: intent)
        case .modelOneShot(let oneShot)?:
            // A send modifier, not a command: the store swaps in the one-shot model and level for
            // this message and leaves the composer's choices as they are.
            session.sendMessage(typed: typed, metadata: inlineMetadata, attachments: attachments, options: options, dispatch: dispatch, oneShot: oneShot)
        case .modelSet(let newModel)?:
            Task { await setModel(newModel, store: store, typed: typed) }
        case .planShow?:
            Task { await store.showPlan(typed: typed) }
        case .fork(let message)?:
            Task { await forkOrCreate(store, typed: typed, message: message, fork: true) }
        case .new(let message)?:
            Task { await forkOrCreate(store, typed: typed, message: message, fork: false) }
        case .side?:
            Task { await openSideChat(store, typed: typed) }
        case .speedToggle(let ultrafast)?:
            switch speedRows.slashToggle(ultrafast: ultrafast, model: modelId) {
            case .refuse(let reason):
                store.report(reason)
            case .apply(let tier, let notice):
                store.draft.setText("")
                setSpeed(tier)
                store.notice(notice)
            }
        case .idle(let hours)?:
            if let projectPath = workspace?.projectPath {
                Task { await store.setIdle(hours: hours, projectPath: projectPath, typed: typed) }
            } else {
                store.report("No project selected")
            }
        case .idleCleanup(let hours)?:
            if let workspace, !workspace.isScratch, !workspace.projectPath.isEmpty {
                Task { await store.setIdleCleanup(hours: hours, projectPath: workspace.projectPath, typed: typed) }
            } else {
                store.report("No project selected")
            }
        case .heartbeat(let minutes)?:
            Task { await store.setHeartbeat(minutes: minutes, typed: typed) }
        case .workflow(let scriptPath, let args)?:
            Task { await store.startWorkflow(scriptPath: scriptPath, args: args, options: options, typed: typed) }
        case .debugLlmRequest?:
            Task { await store.showLastLlmRequest() }
        case .dream?:
            Task { await store.dream() }
        case .goal(.set)? where !inline.isEmpty:
            // #4126: the objective reaches the model as quoted text, so a skill it names never loads.
            let name = inline[0].skillName
            store.report("/goal sends $\(name) to the model as plain text, so the skill does not run. Set the goal without it, then send /\(name) (or a message with $\(name)). To keep the text as written, wrap it in backticks.")
        case .goal(let goal)?:
            Task { await store.goal(goal, typed: typed) }
        case .unavailable(let reason)?, .invalid(let reason)?:
            store.report(reason)
        }
    }

    /// /model: the composer's model from now on (the web's model-set), with a custom model
    /// added to its provider's list so the pickers offer it.
    private func setModel(_ newModel: String, store: ChatStore, typed: String) async {
        guard await session?.prepareModelSelection(newModel, typed: typed, model: model) == true else { return }
        pickedModel = newModel
        selection.autoModel = false
        rememberPick()
        choices.picks[workspaceId]?.modelPicked = true
        store.notice("Model changed to \(newModel)")
    }

    /// /fork and /new: the new workspace opens, with the start message sent there. The draft is
    /// saved first because a fork copies it.
    private func forkOrCreate(_ store: ChatStore, typed: String, message: String?, fork: Bool) async {
        store.draft.setText("")
        let serverID = model.servers.currentID
        let send = message.map { FirstSend.Request(message: $0, model: modelId, agentId: agent, thinking: effectiveThinking, selection: selectionOptions) }
        do {
            if fork, send == nil {
                try await model.forkAndOpen(workspaceId)
            } else if fork, let send {
                await store.draft.flush()
                let id = try await model.fork(workspaceId, send: send)
                if model.servers.currentID == serverID { model.open(id) }
            } else {
                guard let projectPath = workspace?.projectPath else { throw APIError.rejected("Failed to get workspace info") }
                try await model.createFromTrunk(projectPath: projectPath, send: send)
            }
        } catch {
            store.draft.restore(typed)
            store.report("\(fork ? "Fork Failed" : "Create Failed"): \(error.localizedDescription)")
        }
    }

    /// /side and /btw (chatCommands.handleSideCommand): the side chat opens over this chat and
    /// the typed command comes back if it cannot.
    private func openSideChat(_ store: ChatStore, typed: String) async {
        // One side chat at a time (the web's sending state): a second would take the only slot
        // and leave the first with no sheet to close it.
        guard !sideChatOpening, sideChat == nil else {
            store.report("A side chat is already open.")
            return
        }
        sideChatOpening = true
        defer { sideChatOpening = false }
        store.draft.setText("")
        do {
            let w = try await model.openSideChat(from: workspaceId)
            // Left before the side chat existed: no sheet could ever close it.
            guard isShown else {
                await model.discardSideChat(w, on: model.list)
                return
            }
            sideChat = OpenSideChat(workspace: w, list: model.list)
        } catch {
            store.draft.restore(typed)
            store.report("Side Chat Failed: \(error.localizedDescription)")
        }
    }

    /// A side chat has no side chats of its own to list.
    private var sideChatOpener: ((Workspace) -> Void)? {
        if workspace?.isSideChat == true { return nil }
        return { reopenSideChat($0) }
    }

    /// The info's Side chats list: reopens a side chat whose sheet is gone (the app died with it
    /// open) so it can be read or closed.
    private func reopenSideChat(_ w: Workspace) {
        guard !sideChatOpening, sideChat == nil else { return }
        if sizeClass == .regular {
            sideChat = OpenSideChat(workspace: w, list: model.list)
        } else {
            reopeningSideChat = w
            showInfo = false
        }
    }

    private func presentReopenedSideChat() {
        guard let w = reopeningSideChat else { return }
        reopeningSideChat = nil
        guard isShown, sideChat == nil, model.list?.workspace(w.id) != nil else { return }
        sideChat = OpenSideChat(workspace: w, list: model.list)
    }

    private func sideChatClosed() {
        guard let opened = sideChat else { return }
        closeSideChatSheet(opened)
        Task { await model.discardSideChat(opened.workspace, on: opened.list) }
    }

    /// The sheet goes away and the chat comes back.
    private func closeSideChatSheet(_ opened: OpenSideChat) {
        sideChat = nil
        if model.visibleChatId == opened.workspace.id || model.visibleChatId == nil { model.visibleChatId = workspaceId }
    }

    /// Closed elsewhere (the web closed its tab, or the main chat was archived): say so, as the
    /// sheet would otherwise vanish under the user. A server switch only takes it along.
    private func sideChatGone() {
        guard let opened = sideChat else { return }
        let closedElsewhere = model.list === opened.list
        closeSideChatSheet(opened)
        if closedElsewhere {
            // The server already dropped it: close the local traces and say so, but send no
            // second forced remove for a side chat that is no longer there.
            model.sideChatDropped(opened.workspace, on: opened.list)
            store?.notice("The side chat was closed elsewhere.", kind: .info)
        } else {
            // A server switch took the sheet along: the side chat still lives on its own server.
            Task { await model.discardSideChat(opened.workspace, on: opened.list) }
        }
    }

    // MARK: - Toolbar

    @ToolbarContentBuilder private var toolbarContent: some ToolbarContent {
        if fold.showsTitle {
            ToolbarItem(placement: .principal) {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(workspace?.displayName ?? workspaceId)
                            .textStyle(.rowTitle, size: 15)
                            .fontWeight(.semibold)
                            .foregroundStyle(XumColor.contentPrimary)
                            .lineLimit(1)
                        if model.inDemo { DemoChip() }
                    }
                    subtitle
                }
                // A bar that has folded its items keeps them folded when the room grows back;
                // only a new item makes it measure again (ServerMenu, #8265).
                .id(foldRoom)
            }
        }
        if showsTrailing {
            ToolbarItem(placement: .topBarTrailing) {
                HStack(spacing: barMetrics.spacing) {
                    if fold.showsStackBadge, let stack = prBadge?.stack {
                        PRStackBadgeView(stack: stack)
                    }
                    if let workspace, !workspace.isSideChat, fold.showsBell {
                        WorkspaceNotifyMenu(workspace: workspace, controlSize: barMetrics.control)
                    }
                    if fold.showsInfo {
                        infoButton
                    }
                    // The web's side chat pane has no menu: its settings and lifecycle are the main chat's.
                    if workspace?.isSideChat != true { moreMenu }
                }
                .id(foldRoom)
            }
        }
    }

    /// Short of room the bell and the info button collapse into the ⋯ menu (#8568); a side chat's
    /// bar can end up with the menu alone. `XUM_DEBUG_TOP_BAR_ROOM` pins the room for simulator
    /// shots of the fold's narrow cases (a second Live Activity cannot run on one sim).
    private var foldRoom: CGFloat? {
        #if DEBUG
        if let s = ProcessInfo.processInfo.environment["XUM_DEBUG_TOP_BAR_ROOM"], let v = Double(s) { return v }
        #endif
        return topBarRoom
    }

    private var prStatusInputs: [JSONValue?]? { workspace?.statusRefreshInputs }

    private var workspacePRs: [PRBadgeEntry] {
        workspace?.isSideChat == true ? [] : prBadge?.all ?? []
    }

    private var barMetrics: ChatTopBarFolding.Metrics {
        guard sizeClass == .regular, windowHeight >= XumMetrics.shortWindow,
              (topBarRoom ?? .infinity) >= XumMetrics.shortWindow else { return .compact }
        return .regular
    }

    private var fold: ChatTopBarFold {
        let mainChat = workspace?.isSideChat != true
        return ChatTopBarFolding.fold(forRoom: foldRoom,
                                      hasStackBadge: mainChat && prBadge?.stack != nil,
                                      stackBranchDigits: prBadge?.stack.map { String($0.branches.count).count } ?? 1,
                                      hasMenu: mainChat,
                                      hasBell: workspace?.isSideChat != true, metrics: barMetrics)
    }

    private var showsTrailing: Bool {
        fold.showsInfo || workspace?.isSideChat != true
    }

    private var infoButton: some View {
        Button {
            if showInfo { withAnimation { showInfo = false } } else { openInfo() }
        } label: {
            Image(systemName: "sidebar.right")
                .font(.system(size: 14))
                .frame(width: barMetrics.control, height: barMetrics.control)
                .contentShape(Rectangle())
        }
        .frame(minHeight: barMetrics.control)
        .contentShape(Rectangle())
        .foregroundStyle(XumColor.contentPrimary)
        .background(showInfo ? XumColor.surfaceTertiary : .clear, in: Circle())
        .hoverEffect(.highlight)
        .accessibilityLabel("Workspace info")
    }

    private var moreMenu: some View {
        Menu {
            if let workspace, !workspace.isArchived, model.servers.current?.isDemo == false {
                Button("Terminal", systemImage: "terminal") {
                    if let client = model.servers.currentClient {
                        terminal = WorkspaceTerminal.Target(workspace: workspace, client: client)
                    }
                }
                .keyboardShortcut("`", modifiers: .control)
            }
            if workspacePRs.count > 1 {
                Section("Pull requests") { PRListMenuRows(entries: workspacePRs) }
            } else if let entry = workspacePRs.first, let url = URL(string: entry.url) {
                Link(destination: url) {
                    Label(String("PR #\(entry.number)"), systemImage: "arrow.up.right")
                }
            }
            if workspace?.isSideChat != true, !fold.showsStackBadge, let stack = prBadge?.stack {
                Section("Pull request stack") { PRStackMenuRows(stack: stack) }
            }
            if let workspace {
                WorkspaceActionItems(workspace: workspace, surface: .chat, runtimeStatus: model.list?.runtimeStatuses[workspace.id])
                Divider()
            }
            if !fold.showsBell, let workspace, !workspace.isSideChat {
                Section("Notifications") {
                    NotifyMenuItems(workspace: workspace)
                }
            }
            if !fold.showsInfo {
                Button { openInfo() } label: { Label("Workspace info", systemImage: "sidebar.right") }
            }
            Button("Chat Instructions") { activityBinding.wrappedValue = .instructions }
            Button("Refresh") {
                Task { await prBadge?.refresh() }
                store?.stop()
                store?.start()
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 14, weight: .semibold))
                .frame(width: barMetrics.control, height: barMetrics.control)
                .contentShape(Rectangle())
        }
        .foregroundStyle(XumColor.contentPrimary)
        .frame(minHeight: barMetrics.control)
        .contentShape(Rectangle())
        .hoverEffect(.highlight)
        .accessibilityLabel("More")
    }

    /// What the workspace waits on the user for, in the subtitle (H5, H6).
    private var waitingOn: String? {
        guard let store else { return nil }
        if store.openApproval != nil { return "APPROVAL" }
        if store.pendingQuestion != nil { return "QUESTION" }
        if store.latestPlanToolId != nil, !store.isStreaming { return "PLAN READY" }
        return nil
    }

    @ViewBuilder private var subtitle: some View {
        if let waitingOn {
            Text("WAITING ON YOU · \(waitingOn)")
                .textStyle(.code, size: 11)
                .foregroundStyle(XumColor.warning)
                .lineLimit(1)
        } else if let workspace, let context = workspace.chatSubtitle(branch: info?.branch) {
            Text(context)
                .textStyle(.code, size: 11)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
        }
    }
}

/// A /side chat over its main chat and the server it lives on, where closing it discards it.
private struct OpenSideChat: Identifiable {
    let workspace: Workspace
    let list: WorkspaceListStore?
    var id: String { workspace.id }
}

/// Runs `content` in its own body, so the observable reads in it re-render only this view.
private struct ObservationScope<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View { content() }
}

/// The web workspace menu bar's bell (WorkspaceMenuBar.tsx): the two toggles of its popover as a
/// toolbar menu. The label shows the workspace's own state: watched (bell) or muted (bell.slash).
private struct WorkspaceNotifyMenu: View {
    @Environment(AppModel.self) private var model
    let workspace: Workspace
    let controlSize: CGFloat

    var body: some View {
        let on = model.notifyOnResponse(workspace.id)
        Menu {
            NotifyMenuItems(workspace: workspace)
        } label: {
            Image(systemName: on ? "bell.fill" : "bell.slash")
                .font(.system(size: 14, weight: .semibold))
                .frame(width: controlSize, height: controlSize)
                .contentShape(Rectangle())
        }
        .foregroundStyle(on ? XumColor.contentPrimary : XumColor.contentSecondary)
        .frame(minHeight: controlSize)
        .contentShape(Rectangle())
        .hoverEffect(.highlight)
        .accessibilityLabel("Notifications")
        .accessibilityValue(on ? "Notify on all responses: on" : "Notify on all responses: off")
    }
}

/// The bell menu's toggles, shared with the ⋯ menu when the bar collapses the bell (#8568).
private struct NotifyMenuItems: View {
    @Environment(AppModel.self) private var model
    let workspace: Workspace

    private var notify: Binding<Bool> {
        Binding(get: { model.notifyOnResponse(workspace.id) },
                set: { on in Task { await model.setNotifyOnResponse(workspace.id, on) } })
    }
    private var autoEnable: Binding<Bool> {
        Binding(get: { model.notifyAutoEnable(NotifyPreferences.autoEnableScope(workspace)) },
                set: { on in Task { await model.setNotifyAutoEnable(NotifyPreferences.autoEnableScope(workspace), on, from: workspace.id) } })
    }

    var body: some View {
        Toggle("Notify on all responses", isOn: notify)
        Toggle("Auto-enable for new workspaces in this project", isOn: autoEnable)
    }
}

private struct ChatObservers: ViewModifier {
    let view: ChatView

    func body(content: Content) -> some View { view.observing(content) }
}

private struct PanelSidebar: ViewModifier {
    let isOpen: Bool
    @Environment(AppModel.self) private var model
    @State private var detailWidth: CGFloat = 0
    @State private var yielded = false
    @State private var manual = false

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { detailWidth = $0 }
            .onChange(of: isOpen, initial: true) {
                manual = false
                if isOpen { yieldIfNeeded() } else { restore() }
            }
            .onChange(of: detailWidth) { yieldIfNeeded() }
            .onChange(of: model.splitColumns) { old, new in
                // A user reopening the sidebar takes precedence for the rest of this panel session.
                if isOpen, old == .detailOnly, new != .detailOnly {
                    yielded = false
                    manual = true
                }
            }
            .onDisappear { restore() }
    }

    private func yieldIfNeeded() {
        guard isOpen, !manual, model.splitColumns != .detailOnly,
              XumMetrics.shouldYieldSidebar(detailWidth: detailWidth) else { return }
        yielded = true
        withAnimation { model.splitColumns = .detailOnly }
    }

    private func restore() {
        guard yielded else { return }
        yielded = false
        withAnimation { model.splitColumns = .all }
    }
}
