import SwiftUI
import UIKit

/// Chat for one workspace: message list, tool groups, plan and question cards, composer.
struct ChatView: View {
    let workspaceId: String

    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @State private var store: ChatStore?
    @State private var agent = "exec"
    /// The user's pick or the agent's saved model. The composer follows the current server's
    /// default until there is one the server offers: its catalog can still be loading.
    @State private var pickedModel: String?
    private var modelId: String {
        pickedModel.flatMap { model.modelChoices.contains($0) ? $0 : nil } ?? model.defaultModel
    }
    @State private var thinking: ThinkingLevel = .medium
    /// The user picked an agent, model or thinking level here: the workspace's saved settings
    /// no longer replace the composer's.
    @State private var settingsEdited = false
    /// The inspected call is looked up in the store on each render, so a call that is still
    /// running keeps its output and state current in the open inspector.
    @State private var selectedToolId: String?
    private var selectedTool: ToolCall? {
        guard let id = selectedToolId else { return nil }
        for m in store?.messages.reversed() ?? [] { if let t = m.tools.first(where: { $0.id == id }) { return t } }
        return nil
    }
    private var selectedToolBinding: Binding<ToolCall?> {
        Binding(get: { selectedTool }, set: { selectedToolId = $0?.id })
    }
    @State private var seeded = false
    @State private var transcript = TranscriptController()
    @State private var transcriptScrolled = false
    @State private var topSafeArea: CGFloat = 0
    @State private var bottomSafeArea: CGFloat = 0
    @State private var showInfo = false
    @State private var info: WorkspaceInfoStore?
    /// The plan file's text for the latest plan (keyed by its tool call ID).
    @State private var planFile: (toolId: String, content: String)?
    /// Implement was tapped and its send is not yet accepted: a second tap would queue it twice.
    @State private var implementing = false
    /// A response fork is in flight: a second tap would make a second workspace.
    @State private var forking = false
    /// The typed /clear waiting for its confirmation.
    @State private var confirmingClear: String?
    /// The slash pick that set the composer text: its menu stays closed until the text changes.
    @State private var pickedSlash: String?
    /// The plan card's Revise: the composer asks for plan changes until the next send.
    @State private var revisingPlan = false
    @State private var composerFocus = 0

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
            if sizeClass == .regular, showInfo || selectedTool != nil || pendingQuestion != nil { sidePanel }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbarContent }
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            attach()
            model.visibleChatId = workspaceId
            model.list?.markRead(workspaceId)
        }
        // useUnreadTracking: the visible chat is read again when the app regains focus.
        .onChange(of: scenePhase) { if scenePhase == .active { model.list?.markRead(workspaceId) } }
        // Reload on return to the app too: the plan file may have been edited elsewhere.
        .task(id: "\(store?.latestPlanToolId ?? "")|\(scenePhase == .active)") { await loadPlanFile() }
        // The server hands back a queued message it did not run (Stop, a refused send): put it
        // back in the composer, then let the server drop its held copy.
        .onChange(of: store?.restoredInput?.seq) { takeRestoredInput() }
        .onChange(of: model.unsentFirstMessages[workspaceId] != nil) { takeUnsentFirstMessage() }
        // A chat opened right after create or fork gets its metadata later, and the first send
        // saves its agent and settings after that.
        .onChange(of: savedSettings) { if !settingsEdited { seedSettings() } }
        // The project's review base needs its path, which late metadata brings too.
        .onChange(of: workspace?.projectPath) {
            info?.projectPath = workspace?.projectPath
            if let info, info.changesLoaded { Task { await info.loadChanges() } }
        }
        // Opening a chat does not answer it: rescan so a question or plan stays in the Inbox.
        .onDisappear {
            if model.visibleChatId == workspaceId { model.visibleChatId = nil }
            if let list = model.list {
                list.markRead(workspaceId)
                Task { await list.scan(workspaceId) }
            }
        }
        // Regular width (iPhone Duo inner display): the tool detail is a persistent side panel
        // beside the chat instead of a modal sheet; tapping another row swaps its content.
        .sheet(item: sizeClass == .regular ? .constant(nil) : selectedToolBinding) { tool in
            ToolDetailSheet(tool: tool, onAsk: askAbout, steps: steps(around: tool), onNavigate: { selectedToolId = $0.id })
        }
        .sheet(isPresented: sizeClass == .regular ? .constant(false) : $showInfo) {
            if let info {
                WorkspaceInfoView(store: info, chat: store, onClose: { showInfo = false }, onCompact: compactFromInfo)
                    .presentationDetents([.medium, .large])
                    .presentationBackground(XumColor.surfacePrimary)
            }
        }
        .task(id: pendingQuestion?.toolCallId) {
            if sizeClass == .regular, pendingQuestion != nil { withAnimation { model.splitColumns = .detailOnly } }
        }
    }

    /// A plain column rather than `.inspector`: an open inspector turns into a sheet when the
    /// Duo folds, and that sheet stayed on the outer display, empty, after the split view went away.
    @ViewBuilder private var sidePanel: some View {
        Group {
            // A pending question takes the panel (read the plan while answering); a tapped tool
            // row replaces it until the panel is closed.
            if showInfo, let info {
                WorkspaceInfoView(store: info, chat: store, onClose: { withAnimation { showInfo = false } }, onCompact: compactFromInfo)
            } else if let tool = selectedTool {
                ToolDetailSheet(tool: tool, onAsk: askAbout, onClose: { selectedToolId = nil }, steps: steps(around: tool),
                                onNavigate: { selectedToolId = $0.id })
                    .id(tool.id)
            } else if let question = pendingQuestion, let store {
                QuestionCard(question: question, panel: true) { answers in
                    guard modelReady(store) else { return }
                    Task { try? await store.answer(question, answers: answers, options: sendOptions) }
                }
                .id(question.toolCallId)
                .padding(.top, 8)
            }
        }
        .frame(width: 360)
        .frame(maxHeight: .infinity)
        .background { XumColor.surfacePrimary.ignoresSafeArea() }
        .overlay(alignment: .leading) { Rectangle().fill(XumColor.border).frame(width: 1).ignoresSafeArea() }
        .transition(.move(edge: .trailing))
    }

    /// Ask About This appends the quoted step to what is already typed.
    private func askAbout(_ reference: String) {
        guard let store else { return }
        store.draft.setText(StepText.appending(reference, to: store.draft.text))
        composerFocus += 1
    }

    private func steps(around tool: ToolCall) -> [ToolCall] {
        ToolMeta.stepGroup(containing: tool.id, in: store?.messages ?? [])
    }

    /// The info panel's Compact runs `/compact` as typed, without touching the draft.
    private func compactFromInfo() {
        guard let store, modelReady(store) else { return }
        showInfo = false
        let options = sendOptions
        Task {
            await store.compact(maxOutputTokens: nil, model: nil, continueMessage: nil, typed: "/compact", attachments: [],
                                options: options, keepDraft: true)
        }
    }

    // MARK: - Setup

    private func takeRestoredInput() {
        guard let store, let r = store.takeRestoredInput(), !r.text.isEmpty || !r.fileParts.isEmpty else { return }
        store.draft.restore(r.text, fileParts: r.fileParts)
        if r.textOnly { Task { await store.discardHeld(r.heldInputIds) } }
    }

    /// The first send runs after the chat opens, so its failure can arrive while it is shown. Its
    /// text is back in this workspace's draft, or, when that write was not confirmed, comes back
    /// here (AppModel.startFirstSend).
    private func takeUnsentFirstMessage() {
        guard let store, let unsent = model.takeUnsentFirstMessage(workspaceId) else { return }
        // Skip only a draft that holds it as a whole block (a write whose reply was lost), never
        // a follow-up that merely contains the same words.
        if let text = unsent.text, !store.draft.text.components(separatedBy: "\n\n").contains(text) { store.draft.restore(text) }
        store.report("The first message did not send: \(unsent.reason)")
    }

    private func attach() {
        guard !seeded else { return }
        seeded = true
        store = model.chatStore(workspaceId)
        takeUnsentFirstMessage()
        info = model.servers.currentClient.map { WorkspaceInfoStore(workspaceId: workspaceId, client: $0) }
        info?.projectPath = workspace?.projectPath
        seedSettings()
    }

    /// Retried with backoff while the task runs: a plan whose text is only in its file has no
    /// Implement until this read succeeds.
    private func loadPlanFile() async {
        guard scenePhase == .active, let toolId = store?.latestPlanToolId, let c = model.servers.currentClient else { return }
        var delay: UInt64 = 1
        while !Task.isCancelled {
            if let r = try? await c.call("workspace/getPlanContent", ["workspaceId": .string(workspaceId)]) {
                if let content = r["data"]?["content"]?.string, store?.latestPlanToolId == toolId { planFile = (toolId, content) }
                return
            }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 30)
        }
    }

    private var savedSettings: [JSONValue?] { [workspace?.raw["agentId"], workspace?.raw["aiSettingsByAgent"]] }

    /// Agent/model/thinking start from the workspace's last selected agent (metadata `agentId`)
    /// and its saved per-agent settings, then app defaults.
    private func seedSettings() {
        let saved = workspace?.raw["agentId"]?.string.flatMap { AgentOption.selectable.contains($0) ? $0 : nil }
        applySettings(for: saved ?? model.defaultAgent)
    }

    private func applySettings(for agentId: String) {
        func setting(_ key: String) -> String? {
            workspace?.raw["aiSettingsByAgent"]?[agentId]?[key]?.string
        }
        agent = agentId
        pickedModel = setting("model")
        if let s = setting("thinkingLevel"), let level = ThinkingLevel(rawValue: s) {
            thinking = level
        } else {
            thinking = model.defaultThinking
        }
    }

    // MARK: - Layout

    private func chat(_ store: ChatStore) -> some View {
        VStack(spacing: 0) {
            if let error = store.lastError {
                banner(error, style: .error, icon: "exclamationmark.triangle")
                    .onTapGesture { store.dismissError() }
                    .accessibilityHint("Dismisses the error")
            }
            if store.autoCompacting {
                banner("Compacting the conversation to free up context", style: .info, icon: "arrow.down.right.and.arrow.up.left")
            }
            if let connection = store.connectionError {
                banner(connection, style: .warning, icon: "wifi.exclamationmark")
            }
            if let notice = store.commandNotice {
                banner(notice.text, style: .success, icon: "checkmark.circle")
                    .onTapGesture { store.dismissNotice(notice.id) }
                    .task(id: notice.id) {
                        try? await Task.sleep(for: .seconds(4))
                        store.dismissNotice(notice.id)
                    }
            }
            messages(store)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { bottomArea(store) }
        .task { await store.loadSlashSources() }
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
    }

    /// What a message row shows besides its message: a change reconfigures its cell.
    private struct RowValue: Hashable {
        var message: ChatMessage
        var footer: Bool
        var context: RowContext
    }

    /// The chat state that rows read (plan cards, the inspected tool row).
    private struct RowContext: Hashable {
        var inspectedId: String?
        var latestPlanToolId: String?
        var planFileToolId: String?
        var planFileContent: String?
        var implementing: Bool
        /// The newest user row: steps cards of older turns start collapsed.
        var latestUserId: String?
        var turnActive: Bool
    }

    /// The transcript follows the end while the reader is there (a streamed reply stays in
    /// view); a drag up stops following, and reaching the end again or sending resumes it.
    private func messages(_ store: ChatStore) -> some View {
        let messages = store.messages
        let context = RowContext(
            inspectedId: sizeClass == .regular ? selectedTool?.id : nil,
            latestPlanToolId: store.latestPlanToolId,
            planFileToolId: planFile?.toolId,
            planFileContent: planFile?.content,
            implementing: implementing,
            latestUserId: messages.last(where: { $0.role == .user })?.id,
            turnActive: store.isStreaming || !store.caughtUp
        )
        var rows: [TranscriptRow] = []
        if store.hasOlder { rows.append(TranscriptRow(id: TranscriptCollection.olderID, value: store.loadingOlder)) }
        var shown: [String: RowValue] = [:]
        for (i, m) in messages.enumerated() {
            let value = RowValue(message: m, footer: showFooter(at: i, in: messages), context: context)
            rows.append(TranscriptRow(id: m.id, value: value, isLive: m.isStreaming))
            if shown[m.id] == nil { shown[m.id] = value }
        }
        return ZStack {
            TranscriptCollection(
                rows: rows,
                controller: transcript,
                topSafeArea: topSafeArea,
                bottomSafeArea: bottomSafeArea,
                onScrolledChange: { transcriptScrolled = $0 }
            ) { id in
                if id == TranscriptCollection.olderID {
                    AnyView(LoadOlderButton(loading: store.loadingOlder) { loadOlder(store) })
                } else if let value = shown[id] {
                    AnyView(messageRow(value.message, footer: value.footer, store: store))
                } else {
                    AnyView(EmptyView())
                }
            }
            // Keyboard avoidance would shrink the frame while the bottom inset also grows by
            // the keyboard; the collection view insets its content by the whole safe area.
            .ignoresSafeArea(edges: .vertical)
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { bottomSafeArea = $0 }
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { topSafeArea = $0 }
            .scrollTopFade(isScrolled: transcriptScrolled)
            .onChange(of: messages.last(where: { $0.role == .user })?.id) { old, new in
                // The user's own new message always brings the stream back into view.
                if new != nil { transcript.scrollToEnd(animated: old != nil) }
            }
            // Replaying a long transcript lays out in several passes; showing it only once the
            // server has caught up avoids watching the list jump to the bottom.
            .opacity(store.caughtUp ? 1 : 0)
            if !store.caughtUp {
                ProgressView().controlSize(.regular)
            }
        }
    }

    private func loadOlder(_ store: ChatStore) {
        // The rows being read stay put while the older page lands above them.
        transcript.holdPlace()
        Task { await store.loadOlder() }
    }

    @ViewBuilder private func messageRow(_ m: ChatMessage, footer: Bool, store: ChatStore) -> some View {
        if case .request(let command)? = m.compaction {
            CompactionRequestMarker(command: command)
        } else if case .summary(let source)? = m.compaction {
            CompactionCard(message: m, source: source)
        } else if m.role == .user {
            let shown = StagedAttachmentNotice.parse(m.text)
            let images = m.files.filter(\.isImage).compactMap(\.filePart)
            VStack(spacing: 6) {
                if !shown.text.isEmpty { UserBubble(text: shown.text) }
                if !images.isEmpty {
                    ImageThumbnailRow(parts: images)
                        .frame(maxWidth: 300, alignment: .trailing)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                ForEach(Array(m.files.filter { !$0.isImage }.enumerated()), id: \.offset) { _, f in AttachmentChip(file: f) }
                ForEach(shown.attachments) { a in AttachmentChip(file: AttachedFile(name: a.filename ?? "File", mediaType: a.mediaType)) }
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(bodyElements(m)) { element in
                    elementView(element, message: m, store: store)
                }
                if footer {
                    MessageFooter(message: m, onFork: workspace?.isScratch == true ? nil : { fork(from: m) },
                                  forkDisabled: !store.caughtUp || forking)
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
            case answered(AnsweredQuestions)
        }
        let id: String
        let kind: Kind
    }

    /// Message parts with consecutive tool calls collapsed into group / plan elements.
    private func bodyElements(_ m: ChatMessage) -> [BodyElement] {
        var out: [BodyElement] = []
        var run: [ToolCall] = []
        var thinkingIndex: Int?
        func flush() {
            var group: [ToolCall] = []
            func pushGroup() {
                if !group.isEmpty {
                    out.append(BodyElement(id: "grp-" + group.map(\.id).joined(separator: "-"), kind: .tools(group)))
                    group = []
                }
            }
            for tool in run {
                if tool.name == "propose_plan" {
                    pushGroup()
                    out.append(BodyElement(id: tool.id, kind: .plan(tool)))
                } else if let answered = AnsweredQuestions(tool: tool) {
                    pushGroup()
                    out.append(BodyElement(id: "ans-" + tool.id, kind: .answered(answered)))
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
                if !run.isEmpty { flush() }
                if !t.isEmpty { out.append(BodyElement(id: part.id, kind: .text(t))) }
            case .reasoning(_, let t):
                // All of a turn's reasoning shows as one Thinking block where it first began, so
                // tool calls separated only by more thinking stay in one group (as designed).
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

    @ViewBuilder private func elementView(_ el: BodyElement, message m: ChatMessage, store: ChatStore) -> some View {
        switch el.kind {
        case .text(let text):
            AssistantTextView(text: text)
        case .reasoning(let text, let live):
            ThinkingBlock(text: text, startedAt: m.reasoningStartedAt, endedAt: m.reasoningEndedAt, isStreaming: live)
        case .tools(let tools):
            ToolGroupCard(tools: tools, inspectedId: sizeClass == .regular ? selectedTool?.id : nil,
                          isLatestTurn: isLatestTurn(m, in: store.messages)) { tool in
                if sizeClass == .regular { withAnimation { model.splitColumns = .detailOnly } }
                showInfo = false
                selectedToolId = tool.id
            }
        case .answered(let answered):
            AnsweredQuestionsLine(answered: answered)
        case .plan(let tool):
            PlanCard(
                tool: tool,
                modelName: m.model,
                timestamp: m.timestamp,
                canImplement: store.latestPlanToolId == tool.id && !implementing,
                fileContent: planFile?.toolId == tool.id ? planFile?.content : nil,
                onImplement: {
                    guard modelReady(store) else { return }
                    // The composer moves to Exec with it, so the next message does not go back to Plan.
                    settingsEdited = true
                    applySettings(for: "exec")
                    implementing = true
                    let file = planFile?.toolId == tool.id ? planFile?.content : nil
                    Task {
                        defer { implementing = false }
                        try? await store.implement(plan: tool, planFile: file, options: sendOptions)
                    }
                },
                onRevise: {
                    revisingPlan = true
                    composerFocus += 1
                },
                onStartHere: {
                    try await store.startHere(plan: tool, planFile: planFile?.toolId == tool.id ? planFile?.content : nil)
                },
                startHereDisabled: store.isStreaming || !store.caughtUp
            )
        }
    }

    private func isLatestTurn(_ m: ChatMessage, in messages: [ChatMessage]) -> Bool {
        guard let lastUser = messages.lastIndex(where: { $0.role == .user }) else { return true }
        guard let i = messages.firstIndex(where: { $0.id == m.id }) else { return true }
        return i > lastUser
    }

    /// Footer only under the last assistant message of a turn, once it has finished streaming.
    private func showFooter(at i: Int, in messages: [ChatMessage]) -> Bool {
        let m = messages[i]
        guard m.role == .assistant, !m.isStreaming, !m.parts.isEmpty else { return false }
        return i == messages.count - 1 || messages[i + 1].role == .user
    }

    @ViewBuilder private func bottomArea(_ store: ChatStore) -> some View {
        VStack(spacing: 10) {
            if store.todos.contains(where: { $0.status != "completed" }) {
                TodoPill(todos: store.todos, isStreaming: store.isStreaming)
                    .padding(.horizontal, 12)
            }
            ForEach(store.heldInputs, id: \.id) { held in
                HeldInputRow(held: held) {
                    Task { await store.sendHeld(held.id) }
                } onDiscard: {
                    Task { await store.discardHeld([held.id]) }
                }
            }
            if let approval = store.openApproval {
                SandboxApprovalCard(approval: approval) { approved in
                    try await store.answerSandbox(approval, approved: approved)
                }
                .id(approval.toolCallId)
            } else if let question = store.pendingQuestion, sizeClass != .regular {
                QuestionCard(question: question) { answers in
                    guard modelReady(store) else { return }
                    Task { try? await store.answer(question, answers: answers, options: sendOptions) }
                }
                // A new call gets fresh state: the old page index could be out of its range.
                .id(question.toolCallId)
            } else {
                if let q = store.queued {
                    QueuedMessageCard(queued: q, error: store.queuedActionError.flatMap { $0.queuedId == q.id ? $0.message : nil },
                                      sendingNow: store.sendingQueuedNowId == q.id, canSendNow: store.isStreaming,
                                      onEdit: { Task { await store.editQueued() } },
                                      onMode: { mode in Task { await store.setQueueDispatchMode(mode) } },
                                      onSendNow: { Task { await store.sendQueuedNow() } })
                }
                let slash = pickedSlash == store.draft.text ? [] : SlashCommands.suggestions(store.draft.text, skills: store.skills, plugins: store.pluginCommands)
                if !slash.isEmpty {
                    SlashMenu(suggestions: slash) { s in
                        pickedSlash = s.replacement
                        store.draft.setText(s.replacement)
                    }
                }
                Composer(
                    text: Binding(get: { store.draft.text }, set: { store.draft.setText($0) }),
                    // Each agent has its own saved model and thinking, as Implement applies them.
                    agent: Binding(get: { agent }, set: { if $0 != agent { settingsEdited = true; applySettings(for: $0) } }),
                    modelId: Binding(get: { modelId }, set: { settingsEdited = true; pickedModel = $0 }),
                    thinking: Binding(get: { thinking }, set: { settingsEdited = true; thinking = $0 }),
                    placeholder: store.isStreaming ? "Queue a follow-up"
                        : revisingPlan && agent == "plan" ? "Ask for changes to the plan" : "Message \(workspace?.displayName ?? "agent")",
                    isStreaming: store.isStreaming,
                    contextFraction: store.contextTokens.map { min(1, Double($0) / Double(ModelName.contextWindow(store.lastModel ?? modelId))) },
                    ready: canDispatch(store),
                    attachments: store.draft.visibleAttachments,
                    processingAttachments: store.processingAttachments,
                    onPick: { files in Task { await store.attachFiles(files) } },
                    onRemoveAttachment: { store.draft.removeAttachment($0) },
                    onSend: { send(store) },
                    onSendAfterTurn: { send(store, dispatch: .turnEnd) },
                    onStop: { Task { try? await store.interrupt() } },
                    focusRequest: composerFocus,
                    covered: sizeClass != .regular && (showInfo || selectedTool != nil)
                )
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private func banner(_ text: String, style: ToastView.Style, icon: String) -> some View {
        ToastView(style: style, text: text, systemImage: icon)
            .padding(.horizontal, 16)
            .padding(.top, 8)
    }

    // MARK: - Actions

    /// The composer's send options (the web's getSendOptionsFromStorage), for sends that are not
    /// typed: question answers, Implement, resumes.
    private var sendOptions: [String: JSONValue] {
        ["model": .string(modelId), "agentId": .string(agent), "thinkingLevel": .string(thinking.rawValue)]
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

    /// The web composer's handleSend: a typed command runs as the web runs it, anything else is
    /// a message (the draft takes it out of the composer and puts it back if it was not sent).
    /// The draft takes the text as typed and trims what it sends, as the web composer does: a
    /// trimmed take would not match the composer text the backend removes it from.
    private func send(_ store: ChatStore, dispatch: QueuedMessage.DispatchMode = .toolEnd) {
        let typed = store.draft.text
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = store.draft.visibleAttachments
        guard !text.isEmpty || !attachments.isEmpty, store.processingAttachments == 0, modelReady(store) else { return }
        revisingPlan = false
        let options = sendOptions
        switch SlashCommands.parse(text, skills: store.skills) {
        case nil:
            Task { try? await store.send(typed, attachments: attachments, model: modelId, agentId: agent, thinking: thinking, dispatch: dispatch) }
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
                                    attachments: attachments, options: options, dispatch: dispatch)
            }
        case .skill(let skill, let message, let arguments)?:
            let metadata = SlashCommands.skillMetadata(skill, rawCommand: StagedAttachmentNotice.append(text, attachments), arguments: arguments)
            Task {
                try? await store.send(typed, message: message, metadata: metadata, attachments: attachments, model: modelId, agentId: agent,
                                      thinking: thinking, dispatch: dispatch)
            }
        case .unavailable(let reason)?, .invalid(let reason)?:
            store.report(reason)
        }
    }

    // MARK: - Toolbar

    @ToolbarContentBuilder private var toolbarContent: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            VStack(spacing: 1) {
                Text(workspace?.displayName ?? workspaceId)
                    .textStyle(.codeTitle, size: 15)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                subtitle
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            HStack(spacing: 2) {
                Button {
                    withAnimation {
                        if sizeClass == .regular, !showInfo { model.splitColumns = .detailOnly }
                        showInfo.toggle()
                    }
                } label: {
                    Image(systemName: "sidebar.right")
                        .font(.system(size: 14))
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .foregroundStyle(XumColor.contentPrimary)
                .background(showInfo ? XumColor.surfaceTertiary : .clear, in: Circle())
                .accessibilityLabel("Workspace info")
                Menu {
                    if let workspace {
                        WorkspaceActionItems(workspace: workspace, groups: WorkspaceAction.topBarGroups(workspace))
                        Divider()
                    }
                    Button("Copy workspace name") {
                        UIPasteboard.general.string = workspace?.displayName ?? workspaceId
                    }
                    Button("Refresh") {
                        store?.stop()
                        store?.start()
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .foregroundStyle(XumColor.contentPrimary)
                .accessibilityLabel("More")
            }

        }
    }

    /// `projectName · runtime · serverName`, with the `ssh` runtime word in `content-link`.
    private var subtitle: some View {
        let ws = workspace
        let runtime = ws?.runtime ?? .local
        let base = XumColor.contentSecondary
        return HStack(spacing: 0) {
            Text("\(ws?.projectName ?? "") · ").foregroundStyle(base)
            Text(runtime.label.lowercased()).foregroundStyle(runtime == .ssh ? XumColor.contentLink : base)
            Text(" · \(serverName)").foregroundStyle(base)
        }
        .textStyle(.meta)
        .lineLimit(1)
    }
}
