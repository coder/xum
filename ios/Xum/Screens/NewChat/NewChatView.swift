import SwiftUI

/// New chat sheet (W2): Start from, Project, Where it runs or the fork source, and the chat
/// composer at the foot. Requests follow the web creation flow (useCreationWorkspace.ts).
struct NewChatView: View {
    var projectPath: String?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var startFrom: StartFrom = .workspace
    @State private var selectedPath: String?
    @State private var choice: IsolationChoice = .default
    @State private var trunk: String?
    @State private var branches: Branches = .loading
    /// `projects.runtimeAvailability` of the selected project, nil until it answers.
    @State private var availability: JSONValue?
    @State private var availabilityFailed = false
    /// The picked runtime's options, seeded from the project's remembered ones.
    @State private var options = RuntimeOptions()
    @State private var coder = CoderLists()
    /// The server's `coder.getInfo`, nil until it answers.
    @State private var coderInfo: JSONValue?
    @State private var forkSourceId: String?
    @State private var message = ""
    @State private var composerSelection: TextSelection?
    @FocusState private var composerFocused: Bool
    @State private var fileCompletions = FileCompletionLoader()
    // Don't reopen the menu on the completed token until the next edit.
    @State private var pickedInline: String?
    @State private var skillList: (server: String, path: String, discovery: FirstSend.SkillDiscovery)?
    @State private var composerTop: CGFloat = 260
    private static let newChatSpace = "newChat"
    @State private var agentId = ""
    /// The user's picks; until then the sheet follows the Settings defaults of the agent and the
    /// selected project (or Scratch), then the current server's default model, which can change
    /// after the sheet opens (the server's catalog is still loading, or the server changed).
    @State private var pickedModel: String?
    @State private var pickedThinking: ThinkingLevel?
    /// The sheet's own speed pick; a creation scope has no active turn yet, and its first send
    /// carries the same choice.
    @State private var pickedServiceTier: String?
    /// The sheet's own Pro pick, folded into the selection the creation sends.
    @State private var pickedReasoningMode: String?
    /// The user picked Auto routing in the composer: the concrete pick stays the fallback.
    @State private var pickedAutoModel = false
    @State private var agents: [AgentDescriptor]?
    private var agentPath: String? { startFrom.agentPath(selectedPath) }
    @State private var sending = false
    @State private var error: String?
    @State private var trustPrompt: PendingTrust?
    @State private var gitInitTrust: PendingTrust?
    @State private var addingProject = false
    @State private var gitInit = GitInit.idle
    @State private var keyboardUp = false
    @State private var homeIndicatorInset: CGFloat = 0
    /// Files being read or staged for the draft: Send waits for them (Composer.canSend).
    @State private var processingAttachments = 0
    /// The draft's prefill ran once for this sheet open, whichever load answered first.
    @State private var prefillDone = false

    /// The current server's draft: the same record the desktop's new-workspace composer holds.
    /// The creation draft belongs to Start from Workspace only: a Scratch or Fork creation has
    /// no draft on the web either.
    private var draft: CreationDraftStore? { startFrom == .workspace ? model.creationDraftStore() : nil }

    /// The composer's text binding: a user edit (typing, the file menu) persists to the draft,
    /// while the sheet's own resets (a server switch, a finished send) set `message` directly and
    /// persist nothing. An observed change cannot tell these apart, and a programmatic reset
    /// would save an empty text over the server the sheet just switched to (the switch's own
    /// reset must not erase that server's draft).
    private var composerText: Binding<String> {
        Binding(get: { message }, set: {
            pickedInline = nil
            message = $0
            draft?.setText($0)
        })
    }

    enum StartFrom: String, CaseIterable, Hashable {
        case workspace, scratch, fork

        func agentPath(_ project: String?) -> String? {
            self == .scratch ? NotifyPreferences.scratchScope : project
        }

        var label: String {
            switch self {
            case .workspace: "Workspace"
            case .scratch: "Scratch"
            case .fork: "Fork"
            }
        }
    }

    enum GitInit: Equatable {
        case idle, running, done
        case failed(String)
    }

    enum Branches: Equatable {
        case loading
        /// `path` is the project the list belongs to.
        case loaded(path: String, names: [String])
        case failed(path: String)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    startFromPicker
                } footer: {
                    Text("A workspace gets its own branch and checkout. Scratch has no project. Fork copies a chat onto a new branch.")
                }
                if startFrom != .scratch { projectSection }
                if startFrom == .workspace { whereSection }
                if let error {
                    Section {
                        Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                    }
                }
            }
            .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
            .listSectionSpacing(16)
            .contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
            // safeAreaInset (not safeAreaBar) keeps the `.menuAbove` overlay inside the hit-tested
            // subtree, matching ChatView.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                composerBar
                    // A submit in flight owns the draft, so nothing in the composer edits it
                    // (issue #8656): after menuAbove so the menu itself stays outside the lock.
                    .disabled(sending)
            }
            .coordinateSpace(.named(Self.newChatSpace))
            // Measured outside the bar: inside it, the List's bottom inset also holds the bar's height.
            .background {
                Color.clear
                    .ignoresSafeArea(.keyboard)
                    .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { homeIndicatorInset = $0 }
            }
            .navigationTitle("New Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { model.sheet = nil } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("Cancel")
                }
            }
            .confirmationDialog(trustPrompt.map { "Trust \($0.project.name) on this server?" } ?? "", isPresented: trustBinding,
                                titleVisibility: .visible, presenting: trustPrompt) { pending in
                Button("Trust and Create") { Task { await trustAndCreate(pending) } }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("Creating a workspace will execute repository scripts. Only trust projects from sources you trust.")
            }
            .confirmationDialog(gitInitTrust.map { "Trust \($0.project.name) on this server?" } ?? "",
                                isPresented: Binding(get: { gitInitTrust != nil }, set: { if !$0 { gitInitTrust = nil } }),
                                titleVisibility: .visible, presenting: gitInitTrust) { pending in
                Button("Trust and Run git init") { Task { await runGitInit(confirmed: pending) } }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("git init commits in this folder, which runs its repository hooks. Only trust projects from sources you trust.")
            }
        }
        .presentationDetents([.large])
        .horizontalStatusBar()
        .sheet(isPresented: $addingProject) {
            AddProjectView { path in select(path) }
                .xumPresentationTheme()
        }
        .onAppear {
            if agentId.isEmpty { agentId = model.defaultAgent }
            if selectedPath == nil {
                let projects = self.projects
                select(projects.first { $0.path == projectPath }?.path ?? projects.first?.path)
            }
        }
        .task(id: model.servers.currentID) { await loadCoderInfo() }
        .task(id: [model.servers.currentID, agentPath]) { await loadAgents() }
        // Load the creation draft (and prefill from it once) with the coder info; a server
        // switch returns to this task and re-reads the new server's record into its own store.
        .task(id: startFrom == .workspace ? model.servers.currentID : nil) {
            guard startFrom == .workspace, let draft, let serverID = model.servers.currentID else { return }
            await draft.load()
            guard model.servers.currentID == serverID else { return }
            // The stored record's project wins while the sheet holds it; a draft without one
            // (nothing saved yet, or the desktop cleared it) takes the sheet's current pick,
            // since a create needs a projectPath and this is the one the send will use.
            if (draft.projectPath ?? "").isEmpty {
                if let p = selectedPath { draft.setProjectPath(p) }
            } else if let p = draft.projectPath, projects.contains(where: { $0.path == p }) {
                select(p)
            }
            // The sheet's prefill runs once per open, from the record that first answered; a
            // switch that landed mid-load starts the new server's load instead.
            guard !prefillDone else { return }
            prefillDone = true
            if !draft.text.isEmpty, message.isEmpty { message = draft.text }
        }
        // As the web composer's agent switch: the agent's own defaults replace the picks they set.
        .onChange(of: agentId) {
            let c = AgentDefaults.configured(model.serverConfig, agentId: agentId, bases: AgentDescriptor.bases(agents))
            if c.model != nil || c.autoModel { pickedModel = nil }
            if c.thinking != nil || c.autoThinking { pickedThinking = nil }
            if c.serviceTier != nil { pickedServiceTier = nil }
            pickedAutoModel = false
        }
        // Branches and availability belong to the server they came from.
        .onChange(of: model.servers.currentID) {
            branches = .loading
            // A trust the user was asked for belongs to the server that asked.
            trustPrompt = nil
            gitInitTrust = nil
            // What the composer shows belongs to the server it was typed on: its draft keeps
            // it, and this sheet starts clean so the new server's prefill runs (and no text
            // leaks from one server's composer into the next one's).
            message = ""
            composerSelection = nil
            prefillDone = false
            select(selectedPath)
        }
        // The draft mirrors the composer's user edits through composerText (its setter); the
        // programmatic resets below deliberately do not persist. The stored record is the
        // authority for the project until its load answered: the sheet's auto-selection is not
        // the user's pick and must not overwrite it.
        .onChange(of: selectedPath) { if draft?.loaded == true { draft?.setProjectPath(selectedPath) } }
    }

    private var projects: [Project] { model.list?.creatableProjects ?? [] }

    // MARK: Project and fork source

    private var composerBar: some View {
        let fileScope = fileCompletionScope
        let caret = cursorOffset(in: message)
        let fileToken = caret.flatMap { FileCompletions.token(in: message, cursor: $0) }
        let inlineToken = fileToken == nil && pickedInline != message ? caret.flatMap { InlineSkills.token(in: message, cursor: $0) } : nil
        let inlineRows = inlineToken.map { InlineSkills.suggestions($0.partial, skills: discovery.skills) } ?? []
        let fileRows = fileCompletions.suggestions(for: fileScope, token: fileToken, server: model.servers.currentID)
        return Composer(
            text: composerText, focused: $composerFocused, selection: $composerSelection, agent: $agentId, modelId: modelBinding,
            thinking: Binding(get: { thinking }, set: { pickedThinking = $0 }),
            agents: agents, autoRouting: autoRoutingOn,
            autoActive: autoRoutingOn && selection.autoModel,
            onPickAuto: { pickedAutoModel = true },
            placeholder: "Describe the task", isStreaming: false,
            // The submit's spinner (issue #8656). New Chat only: ChatView's composer keeps its
            // own focus and editing behavior while sending.
            sending: sending,
            contextFraction: nil,
            ready: ready,
            attachments: draft?.attachments ?? [],
            processingAttachments: processingAttachments,
            onPick: draft != nil ? { count, load in attachCreationFiles(count: count, load: load) } : nil,
            onRemoveAttachment: { draft?.removeAttachment($0) },
            onSend: { Task { await send() } }, onStop: {},
            onPickSpeed: speedRows.provider == nil ? nil : { pickedServiceTier = FastMode.toggledTier(from: speedRows.shownTier, target: $0) },
            ultrafast: speedRows.ultrafast,
            shownTier: speedRows.shownTier,
            onPickPro: proRows.available ? { pickedReasoningMode = ReasoningModes.toggledMode(from: proRows.shownMode, target: "pro") } : nil,
            // The web chip's proModeActive also requires the route's availability, so a
            // retained pro preference on a route that cannot send it shows no badge.
            proActive: proRows.available && proRows.shownMode == "pro"
        )
        .task(id: [model.servers.currentID, agentPath, inlineToken == nil ? nil : "$"]) {
            if case .loaded = discovery { return }
            await loadSkills()
        }
        .task(id: FileCompletionTaskKey(server: model.servers.currentID, scope: fileScope, token: fileToken)) {
            fileCompletions.setClient(model.servers.currentClient)
            await fileCompletions.fetch(scope: fileScope, token: fileToken, server: model.servers.currentID)
        }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.newChatSpace)).minY } action: { composerTop = $0 }
        .menuAbove(focused: composerFocused, text: message) {
            let room = max(composerTop - ComposerBottomPadding.gap - 8, 56)
            if let fileToken, !fileRows.isEmpty {
                SlashMenu(suggestions: fileRows, maxHeight: room) { s in
                    fileCompletions.clear()
                    applySuggestion(FileCompletions.apply(s, token: fileToken, to: message))
                }
            } else if let inlineToken, !inlineRows.isEmpty {
                SlashMenu(suggestions: inlineRows, maxHeight: room) { s in
                    let picked = InlineSkills.apply(s, token: inlineToken, to: message)
                    applySuggestion(picked)
                    pickedInline = picked.text
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, ComposerBottomPadding.value(keyboardUp: keyboardUp, homeIndicatorInset: homeIndicatorInset))
        .animation(.easeOut(duration: 0.25), value: keyboardUp)
    }

    /// The mode picker: a submit in flight owns this draft (the web's creationProjectLocked),
    /// so switching mode would point the in-flight create at another composer.
    private var startFromPicker: some View {
        Picker("Start from", selection: $startFrom) {
            ForEach(StartFrom.allCases, id: \.self) { Text($0.label).tag($0) }
        }
        .pickerStyle(.segmented)
        .disabled(sending)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets())
    }

    private var selectedProject: Project? { projects.first { $0.path == selectedPath } }

    private var fileCompletionScope: FileCompletions.Scope? {
        switch startFrom {
        case .scratch: nil
        case .workspace: selectedPath.map(FileCompletions.Scope.project)
        case .fork: forkSource.map { .workspace($0.id) } ?? selectedPath.map(FileCompletions.Scope.project)
        }
    }

    private func applySuggestion(_ picked: (text: String, cursor: Int)) {
        composerText.wrappedValue = picked.text
        composerSelection = TextSelection(insertionPoint: picked.text.index(picked.text.startIndex, offsetBy: picked.cursor))
    }

    private func cursorOffset(in text: String) -> Int? {
        guard let indices = composerSelection?.indices else { return text.count }
        guard case .selection(let range) = indices, range.isEmpty else { return nil }
        let caret = min(range.lowerBound, text.endIndex)
        return text.distance(from: text.startIndex, to: caret)
    }

    private var projectSection: some View {
        Section {
            Picker(selection: Binding(get: { selectedPath ?? "" }, set: { select($0) })) {
                ForEach(projects) { Text($0.name).tag($0.path) }
            } label: {
                Label("Project", systemImage: "folder")
            }
            .pickerStyle(.menu)
            .surfaceListRow()
            Button { addingProject = true } label: { Label("Add Project…", systemImage: "plus") }
                .disabled(sending)
                .surfaceListRow()
            if startFrom == .workspace, notGitRepository { gitInitRow }
            if startFrom == .fork {
                if forkSources.isEmpty {
                    LabeledContent("Fork from", value: "No workspaces to fork").surfaceListRow()
                } else {
                    Picker(selection: Binding(get: { forkSource?.id ?? "" }, set: { forkSourceId = $0 })) {
                        ForEach(forkSources) { Text($0.displayName).tag($0.id) }
                    } label: {
                        Label("Fork from", systemImage: "arrow.triangle.branch")
                    }
                    .pickerStyle(.menu)
                    .surfaceListRow()
                }
            }
        }
    }

    /// GitInitBanner's condition: the branches loaded and there are none (a failed load shows no banner).
    private var notGitRepository: Bool {
        if case .loaded(let path, let names) = branches, path == selectedPath, names.isEmpty { return true }
        return gitInit == .done
    }

    @ViewBuilder private var gitInitRow: some View {
        HStack(alignment: .center, spacing: XumMetrics.space12) {
            Image(systemName: gitInit == .done ? "checkmark.circle" : "arrow.triangle.branch")
                .foregroundStyle(gitInit == .done ? XumColor.success : XumColor.contentSecondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(gitInit == .done ? "Git repository initialized" : "This directory is not a git repository")
                    .foregroundStyle(gitInit == .done ? XumColor.success : XumColor.contentPrimary)
                Text(gitInit == .done ? "You can now use Worktree and Remote runtimes for isolated workspaces" : "Run git init to enable Worktree and Remote runtimes")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                if case .failed(let message) = gitInit {
                    Text(message).textStyle(.caption).foregroundStyle(XumColor.destructive)
                }
            }
            Spacer(minLength: 8)
            if gitInit != .done {
                Button { Task { await runGitInit() } } label: {
                    if gitInit == .running { ProgressView().controlSize(.small) } else { Text("Run git init") }
                }
                .buttonStyle(.borderless)
                .disabled(gitInit == .running)
            }
        }
        .surfaceListRow()
    }

    /// `confirmed` is the trust the user granted, valid only for the server and project it named.
    private func runGitInit(confirmed: PendingTrust? = nil) async {
        guard let list = model.list, let path = selectedPath, gitInit != .running else { return }
        if let confirmed, confirmed.list !== list || confirmed.project.path != path { return }
        gitInit = .running
        do {
            let ran = try await list.gitInit(path, trusting: confirmed != nil)
            guard selectedPath == path, list === model.list else { return }
            guard ran else {
                gitInit = .idle
                gitInitTrust = selectedProject.map { PendingTrust(project: $0, list: list) }
                return
            }
            gitInit = .done
            await loadBranches(path)
            await loadAvailability(path)
        } catch {
            guard selectedPath == path else { return }
            gitInit = .failed(error.localizedDescription)
        }
    }

    /// The project's checkouts, newest first (scratch chats cannot be forked).
    private var forkSources: [Workspace] {
        guard let list = model.list, let path = selectedPath else { return [] }
        let ws = list.visibleWorkspaces.filter { $0.projectPath == path && !$0.isScratch }
        return WorkspaceListStore.sortByRecency(ws, list.activity)
    }

    private var forkSource: Workspace? { forkSources.first { $0.id == forkSourceId } ?? forkSources.first }

    private func select(_ path: String?) {
        guard let path, !path.isEmpty else { return }
        selectedPath = path
        forkSourceId = nil
        gitInit = .idle
        availability = nil
        availabilityFailed = false
        coder = CoderLists()
        options = RuntimeOptions(remembered: model.serverConfig?["userPreferences"].flatMap { RuntimeSettings.lastRuntimeConfig($0, path) })
        choice = IsolationChoice.projectDefault(model.list?.projectConfigs[path], global: model.serverConfig)
        Task { await loadBranches(path) }
        Task { await loadAvailability(path) }
    }

    private var discovery: FirstSend.SkillDiscovery {
        guard let skillList, skillList.server == model.servers.currentID, skillList.path == agentPath else { return .loading }
        return skillList.discovery
    }

    private func loadSkills() async {
        skillList = nil
        pickedInline = nil
        guard let server = model.servers.currentID, let path = agentPath, let client = model.servers.currentClient else { return }
        let result = try? await client.call("agentSkills/list", ["projectPath": .string(path)])
        guard !Task.isCancelled, server == model.servers.currentID, path == agentPath else { return }
        skillList = (server, path, result.map { .loaded(InvocableSkill.list($0)) } ?? .failed)
    }

    private func loadAgents() async {
        let server = model.servers.currentID
        agents = nil
        guard let path = agentPath, let client = model.servers.currentClient else { return }
        let list = await AgentChoices.load(client, discovery: ["projectPath": .string(path)])
        guard !Task.isCancelled, path == agentPath, model.servers.currentID == server else { return }
        agents = list
        agentId = AgentDescriptor.selection(agentId, preferred: model.defaultAgent, afterDiscovery: list)
    }

    // MARK: Where it runs

    private var whereSection: some View {
        Section {
            optionMenu(title: "Run on", subtitle: choice.runOn.subtitle, value: choice.runOn.label) {
                ForEach(RunOn.allCases, id: \.self) { r in
                    let c = IsolationChoice(runOn: r, isolation: r == .coder ? .worktree : choice.isolation)
                    let reason = disabledReason(c)
                    optionButton(r.label, subtitle: reason ?? r.subtitle, checked: r == choice.runOn, disabled: reason != nil) { choice = c }
                }
            }
            optionMenu(title: "Isolation", subtitle: choice.isolation.subtitle, value: choice.isolation.label) {
                ForEach(Isolation.allCases, id: \.self) { i in
                    let c = IsolationChoice(runOn: choice.runOn, isolation: i)
                    let reason = disabledReason(c)
                    optionButton(i.label, subtitle: reason ?? i.subtitle, checked: i == choice.isolation, disabled: reason != nil) { choice = c }
                }
            }
            // A project switch reloads the Coder lists, which select() clears.
            NewChatRuntimeFields(choice: choice, options: $options, coder: $coder, devcontainer: devcontainer)
                .id(selectedPath)
            if choice.needsTrunk { branchRow }
        } header: {
            SectionLabel("Where it runs")
        } footer: {
            Text(missingOption ?? "Same choices as Xum on desktop. Pairs a project does not support stay visible and say why. The new branch is named for you.")
        }
    }

    private func disabledReason(_ c: IsolationChoice) -> String? {
        c.disabledReason(availability: availability, coderUnavailable: RuntimeSettings.coderUnavailableReason(coderInfo))
    }

    private var devcontainer: DevcontainerPick {
        DevcontainerPick.resolve(selected: options.devcontainerConfigPath, availability: availability, failed: availabilityFailed)
    }

    private var missingOption: String? {
        choice.missingOption(options, devcontainer: devcontainer, coderPresetCount: coder.presets?.count)
    }

    private func optionMenu<Items: View>(title: String, subtitle: String, value: String, @ViewBuilder items: () -> Items) -> some View {
        Menu {
            items()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(XumColor.contentPrimary)
                    Text(subtitle).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                Spacer(minLength: 8)
                Text(value).foregroundStyle(XumColor.contentSecondary)
                Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel("\(title): \(value)")
        .surfaceListRow()
    }

    private func optionButton(_ title: String, subtitle: String, checked: Bool, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if checked { Label(title, systemImage: "checkmark") } else { Text(title) }
            Text(subtitle)
        }
        .disabled(disabled)
    }

    @ViewBuilder private var branchRow: some View {
        if let names = branchNames, !names.isEmpty {
            Picker("Branch from", selection: Binding(get: { trunk ?? names[0] }, set: { trunk = $0 })) {
                ForEach(names, id: \.self) { Text($0).tag($0) }
            }
            .pickerStyle(.menu)
            .surfaceListRow()
        } else if branchNames != nil {
            HStack {
                Text("Branch from")
                Spacer(minLength: 8)
                Text("No branches found").foregroundStyle(XumColor.warning)
                Button("Retry") { if let p = selectedPath { Task { await loadBranches(p) } } }
                    .buttonStyle(.borderless)
            }
            .surfaceListRow()
        } else {
            LabeledContent("Branch from") { ProgressView().controlSize(.small) }.surfaceListRow()
        }
    }

    // MARK: Send

    private var modelBinding: Binding<String> {
        // A concrete pick ends Auto, as the web composer's pick does.
        Binding(get: { modelId }, set: { pickedModel = $0; pickedAutoModel = false })
    }

    private var modelId: String {
        (pickedModel ?? selection.model).flatMap { model.modelChoices.contains($0) ? $0 : nil } ?? model.defaultModel
    }

    /// The scoped creation defaults (no saved bucket yet), resolved again for each agent, project
    /// and Scratch scope; a pick ends Auto for its dimension, picking Auto re-enables it.
    private var selection: AgentDefaults.Selection {
        var s = AgentDefaults.selection(model.serverConfig, agentId: agentId, projectPath: startFrom == .scratch ? nil : selectedPath,
                                        bases: AgentDescriptor.bases(agents), saved: nil)
        if pickedModel != nil { s.autoModel = false }
        if pickedThinking != nil { s.autoThinking = false }
        if let pickedServiceTier { s.serviceTier = pickedServiceTier }
        if let pickedReasoningMode { s.reasoningMode = pickedReasoningMode }
        if pickedAutoModel { s.autoModel = true }
        return s
    }

    private var thinking: ThinkingLevel { pickedThinking ?? selection.thinking ?? model.defaultThinking }

    /// The composer's speed wiring (FastMode.SpeedRows): which speed rows the popover shows and
    /// the tier it marks, from the creation pick (else the agent's chat speed) with the
    /// provider's preference filled in.
    private var speedRows: FastMode.SpeedRows {
        FastMode.SpeedRows(providers: model.providersConfig, serverConfig: model.serverConfig,
                           modelId: modelId, chatTier: selection.serviceTier)
    }

    /// The composer's Pro row wiring (ReasoningModes.ProRows): the route decides whether the row
    /// shows and the sheet's own reasoning mode is what it marks.
    private var proRows: ReasoningModes.ProRows {
        ReasoningModes.ProRows(providers: model.providersConfig, serverConfig: model.serverConfig,
                               modelId: modelId, chatMode: selection.reasoningMode)
    }

    /// The auto model routing experiment gates the picker's Auto row and the send's Auto flags.
    private var autoRoutingOn: Bool {
        model.serverConfig?["experiments"]?[Experiment.autoModelRouting]?.bool == true
    }

    private var firstSendOptions: [String: JSONValue] {
        FirstSend.options(selection.sendOptions(autoRouting: autoRoutingOn), message: message, skills: discovery.skills)
    }

    private var branchNames: [String]? {
        if case .loaded(let path, let names) = branches, path == selectedPath { return names }
        if case .failed(let path) = branches, path == selectedPath { return [] }
        return nil
    }

    /// Everything but the text: the composer adds that (and waits out attachments being read).
    private var ready: Bool {
        guard !sending, model.modelsLoaded, processingAttachments == 0 else { return false }
        guard discovery.action(for: message) != .wait else { return false }
        switch startFrom {
        case .scratch: return true
        case .fork: return forkSource != nil
        case .workspace:
            guard selectedProject != nil, let names = branchNames else { return false }
            return disabledReason(choice) == nil && missingOption == nil && (!choice.needsTrunk || !names.isEmpty)
        }
    }

    private func loadBranches(_ path: String) async {
        guard let client = model.servers.currentClient else { return }
        let server = model.servers.currentID
        if case .loaded(let p, _) = branches, p != path { branches = .loading }
        do {
            let res = try await client.call("projects/listBranches", ["projectPath": .string(path)])
            guard selectedPath == path, model.servers.currentID == server else { return }
            let names = Self.orderedBranches(res)
            branches = .loaded(path: path, names: names)
            if trunk == nil || !names.contains(trunk!) { trunk = names.first }
        } catch {
            guard selectedPath == path, model.servers.currentID == server else { return }
            branches = .failed(path: path)
        }
    }

    /// `recommendedTrunk` first, then the rest in the server's order.
    static func orderedBranches(_ res: JSONValue) -> [String] {
        let names = (res["branches"]?.array ?? []).compactMap { $0.string ?? $0["name"]?.string }
        guard let r = res["recommendedTrunk"]?.string, names.contains(r) else { return names }
        return [r] + names.filter { $0 != r }
    }

    private func loadAvailability(_ path: String) async {
        let server = model.servers.currentID
        guard let client = model.servers.currentClient else { return }
        let res = try? await client.call("projects/runtimeAvailability", ["projectPath": .string(path)])
        guard selectedPath == path, model.servers.currentID == server else { return }
        guard let res else {
            availabilityFailed = true
            return
        }
        availability = res
        // An unavailable default falls back to a pair the server can run.
        if choice.disabledReason(availability: res) != nil {
            choice = IsolationChoice.projectDefault(model.list?.projectConfigs[path], global: model.serverConfig, availability: res)
        }
    }

    private func loadCoderInfo() async {
        coderInfo = nil
        let server = model.servers.currentID
        guard let client = model.servers.currentClient else { return }
        let info = try? await client.call(RuntimeCalls.coderInfo.procedure, RuntimeCalls.coderInfo.body)
        guard model.servers.currentID == server else { return }
        coderInfo = info ?? ["state": "unavailable", "reason": ["kind": "error", "message": "Could not check the Coder CLI"]]
    }

    /// Send waits out the pick's reads: what the load never returned, and the oversized files it
    /// did (they are never read further), come off when the load answers; each file it returned
    /// comes off as its read or staging ends.
    static func processingAfterLoad(_ current: Int, picked count: Int, returned files: Int, oversized: Int) -> Int {
        max(0, current - ((count - files) + oversized))
    }

    /// The pick's files join the creation draft as they are read: images and PDFs ride the send
    /// inline, anything else stays a pending-file attachment until the send stages it into the
    /// new workspace (FirstSend). A failure does not hide the pick: it is reported here, and the
    /// file that was read but failed is not added.
    private func attachCreationFiles(count: Int, load: @escaping @MainActor () async -> [PickedFile]) {
        guard let draft else { return }
        processingAttachments += count
        Task {
            let files = await load()
            let added = files.filter { $0.data.count <= AttachmentRules.maxStagedBytes }
            var error: String?
            if added.count != files.count {
                error = AttachmentRules.Failure.tooLargeToStage.localizedDescription
            }
            processingAttachments = Self.processingAfterLoad(processingAttachments, picked: count,
                                                             returned: files.count, oversized: files.count - added.count)
            let tasks = added.map { f in
                Task { () -> Result<DraftAttachment, Error> in
                    defer { processingAttachments = max(0, processingAttachments - 1) }
                    do {
                        if let type = AttachmentRules.providerMediaType(mediaType: f.mediaType, filename: f.filename) {
                            return .success(try await Task.detached { try AttachmentRules.providerAttachment(data: f.data, mediaType: type, filename: f.filename) }.value)
                        }
                        return .success(DraftAttachment(kind: .pendingFile(dataBase64: f.data.base64EncodedString(), sizeBytes: f.data.count),
                                                        mediaType: f.mediaType ?? "application/octet-stream", filename: f.filename))
                    } catch {
                        return .failure(error)
                    }
                }
            }
            var outcomes: [Result<DraftAttachment, Error>] = []
            for t in tasks { outcomes.append(await t.value) }
            draft.addAttachments(outcomes.compactMap { try? $0.get() })
            let failures = outcomes.compactMap { o -> String? in if case .failure(let e) = o { e.localizedDescription } else { nil } }
            if let f = failures.first ?? error { self.error = f }
        }
    }

    private var trustBinding: Binding<Bool> {
        Binding(get: { trustPrompt != nil }, set: { if !$0 { trustPrompt = nil } })
    }

    private func trustAndCreate(_ pending: PendingTrust) async {
        // Send stays disabled while the trust runs: a tap meanwhile would create a second workspace.
        guard !sending, pending.list === model.list, pending.project.path == selectedPath else { return }
        sending = true
        let serverID = model.servers.currentID
        do {
            try await pending.list.trust(pending.project.path)
        } catch {
            sending = false
            self.error = "Failed to trust project. Please try again."
            return
        }
        sending = false
        // The project was trusted on that server; the create must not go to another one.
        guard model.servers.currentID == serverID else { return }
        await send()
    }

    /// The options this workspace was made with become the project's remembered ones
    /// (useDraftWorkspaceSettings writes them as they change; the phone writes what it created).
    /// They belong to the server the workspace was made on: after a switch they are dropped.
    private func remember(_ options: RuntimeOptions, _ choice: IsolationChoice, _ path: String, devcontainerPath: String?, serverID: String?) {
        guard model.servers.currentID == serverID else { return }
        let s = model.serverSettings
        guard let patch = options.rememberPatch(model.serverConfig?["userPreferences"], projectPath: path, choice: choice,
                                                devcontainerPath: devcontainerPath) else { return }
        Task {
            guard model.servers.currentID == serverID else { return }
            await s.send(SettingsCalls.preferences(patch)) { c in c = c.mergePatched(with: ["userPreferences": patch]) }
        }
    }

    private func send() async {
        guard !sending else { return }
        error = nil
        // useCreationWorkspace: an untrusted project is confirmed before the create request.
        if startFrom == .workspace, let p = selectedProject, let list = model.list, list.isTrusted(p.path) == false {
            trustPrompt = PendingTrust(project: p, list: list)
            return
        }
        sending = true
        defer { sending = false }
        let serverID = model.servers.currentID
        let path = agentPath
        if discovery.action(for: message) == .retry {
            await loadSkills()
            guard model.servers.currentID == serverID, agentPath == path else { return }
            guard discovery.action(for: message) == .send else {
                error = "Could not load skills. Try sending again."
                return
            }
        }
        // The draft this submit owns, captured before any await: after the flush (or the
        // create) the sheet may sit on another server, whose store is a different record.
        let submittedDraft = startFrom == .workspace ? draft : nil
        do {
            // useCreationWorkspace: a first send goes only from the draft the backend holds; a
            // save that was refused (or whose record is gone) keeps the draft and stops here.
            if let submittedDraft {
                do {
                    try await submittedDraft.flush()
                } catch {
                    self.error = "The draft is not saved: \(error.localizedDescription)"
                    return
                }
            }
            // The flush awaited server calls: the create must not go to another server than
            // the one the draft (and the trust check) belong to.
            guard model.servers.currentID == serverID, agentPath == path, discovery.action(for: message) == .send else { return }
            let id: String
            switch startFrom {
            case .fork:
                guard let source = forkSource else { return }
                id = try await model.fork(source.id, message: message, model: modelId, agentId: agentId, thinking: thinking, selection: firstSendOptions)
            case .scratch:
                id = try await model.createScratch(projectPath: nil, message: message, model: modelId, agentId: agentId, thinking: thinking, selection: firstSendOptions)
            case .workspace:
                guard let project = selectedProject else { return }
                // The form stays editable while this runs: remember what was submitted.
                let (submitted, submittedChoice, devcontainerPath) = (options, choice, devcontainer.path)
                // The delete after the success removes exactly what this submit wrote; captured
                // now, an edit a reopened sheet makes while the create runs survives as the
                // fresh draft.
                let submission = submittedDraft?.submissionSnapshot()
                id = try await model.createWorkspace(projectPath: project.path, runtimeConfig: submittedChoice.runtimeConfig(submitted, devcontainerPath: devcontainerPath),
                                                     trunk: trunk.flatMap { branchNames?.contains($0) == true ? $0 : nil },
                                                     message: message, model: modelId, agentId: agentId, thinking: thinking, selection: firstSendOptions,
                                                     attachments: submittedDraft?.attachments ?? [])
                remember(submitted, submittedChoice, project.path, devcontainerPath: devcontainerPath, serverID: serverID)
                // The workspace exists: the submitted draft's job is done (the send keeps
                // running in it); a failed create leaves it for the user's retry. Deleting the
                // captured store only: a server switch made the sheet hold another one.
                if let submittedDraft { Task { await submittedDraft.delete(submission: submission) } }
            }
            message = ""
            // Only this sheet: by now the user may have opened another one.
            dismiss()
            // The workspace lives on the server it was made on: after a switch, opening its ID
            // would load whatever the current server has under it.
            guard model.servers.currentID == serverID else { return }
            model.open(id)
        } catch {
            if startFrom == .workspace, let p = selectedProject, let list = model.list, model.servers.currentID == serverID,
               error.localizedDescription.contains("must be trusted") {
                trustPrompt = PendingTrust(project: p, list: list)
            } else {
                self.error = error.localizedDescription
            }
        }
    }
}

/// A trust confirmation and the server store it was asked on: accepting it after a server
/// switch must not trust a same-path project on the new server.
private struct PendingTrust {
    let project: Project
    let list: WorkspaceListStore
}
