import SwiftUI

/// New chat sheet (docs/03 §12, `NewA.dc.html`): project switcher, START FROM group, runtime and
/// trunk chips, and a small local composer (the chat composer lives in Chat/, another agent's area).
struct NewChatView: View {
    var projectPath: String?

    @Environment(AppModel.self) private var model
    @State private var selectedProject: Project?
    @State private var startFrom: StartFrom = .workspace
    @State private var runtime: RuntimeKind = .worktree
    @State private var trunk = "main"
    @State private var branches: [String] = ["main"]
    /// The project whose branch discovery finished (or failed): until it is the selected one, the
    /// trunk can still be the placeholder or the previous project's.
    @State private var branchesProject: String?
    @State private var message = ""
    @State private var agentId = "exec"
    /// The user's pick; until then the sheet follows the current server's default, which can
    /// change after the sheet opens (the server's catalog is still loading, or the server changed).
    @State private var pickedModel: String?
    @State private var thinking: ThinkingLevel = .medium
    @State private var sending = false
    @State private var error: String?

    enum StartFrom: Hashable { case workspace, scratch, fork }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        projectSwitcher
                        startFromGroup
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                }
                .scrollEdgeEffectStyle(.soft, for: .bottom)
                VStack(spacing: 8) {
                    if let error {
                        Text(error)
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.destructive)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                    }
                    setupChips
                    composer
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("New Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        model.sheet = nil
                    } label: {
                        Image(systemName: "xmark").foregroundStyle(XumColor.contentPrimary)
                    }
                    .accessibilityLabel("Close")
                }
            }
        }
        .presentationDetents([.large])
        .onAppear {
            if agentId.isEmpty { agentId = model.defaultAgent }
            thinking = model.defaultThinking
            if selectedProject == nil {
                let projects = model.list?.projects ?? []
                selectedProject = projects.first { $0.path == projectPath } ?? projects.first
            }
            if let p = selectedProject { Task { await loadBranches(p.path) } }
        }
    }

    // MARK: Project switcher

    private var projectSwitcher: some View {
        Menu {
            ForEach(model.list?.projects ?? []) { p in
                Button {
                    selectedProject = p
                    // Fork needs a source in the new project; fall back to a new workspace.
                    if startFrom == .fork, mostRecentWorkspace == nil { startFrom = .workspace }
                    Task { await loadBranches(p.path) }
                } label: {
                    if p.id == selectedProject?.id { Label(p.name, systemImage: "checkmark") } else { Text(p.name) }
                }
            }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(selectedProject?.name ?? "xum")
                        .textStyle(.title)
                        .foregroundStyle(XumColor.contentPrimary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                }
                Text(projectCaption)
                    .textStyle(.code)
                    .lineLimit(1).truncationMode(.middle)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 4)
            .padding(.top, 4)
            .contentShape(Rectangle())
        }
    }

    /// `~/src/xum · devbox`: home dir abbreviated, then the server name.
    private var projectCaption: String {
        let path = selectedProject?.path ?? ""
        // The path is on the server, so abbreviate its home directory, not the phone's.
        let short = path.replacingOccurrences(of: #"^/(Users|home)/[^/]+"#, with: "~", options: .regularExpression)
        var parts: [String] = []
        if !short.isEmpty { parts.append(short) }
        if let server = model.servers.current?.name, !server.isEmpty { parts.append(server) }
        return parts.joined(separator: " · ")
    }

    // MARK: Start from

    private var startFromGroup: some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel("Start from")
                .padding(.leading, 4)
                .padding(.top, 26)
                .padding(.bottom, 8)
            VStack(spacing: 0) {
                startRow(kind: .workspace, icon: "folder") {
                    HStack(spacing: 0) {
                        Text("New workspace").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    }
                } trailing: {
                    if startFrom == .workspace {
                        Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(XumColor.contentPrimary)
                    }
                }
                separator
                startRow(kind: .scratch, icon: "message") {
                    Text("Scratch chat, no checkout").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                } trailing: {
                    if startFrom == .scratch {
                        Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(XumColor.contentPrimary)
                    }
                }
                separator
                startRow(kind: mostRecentWorkspace == nil ? nil : .fork, icon: "arrow.triangle.branch") {
                    HStack(spacing: 5) {
                        Text("Fork").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                        if let name = mostRecentWorkspaceName {
                            Text(name).textStyle(.codeTitle, size: 14.5).foregroundStyle(XumColor.contentPrimary)
                                .lineLimit(1).truncationMode(.middle)
                        }
                    }
                } trailing: {
                    if startFrom == .fork {
                        Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(XumColor.contentPrimary)
                    }
                }
                separator
                startRow(kind: nil, icon: "cpu") {
                    HStack(spacing: 5) {
                        Text("/orchestrate").textStyle(.codeTitle, size: 14.5).foregroundStyle(XumColor.contentPrimary)
                        Text("across sub-agents").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    }
                } trailing: { EmptyView() }
                .disabled(true)
                .opacity(0.55)
            }
            .card()
        }
    }

    private var separator: some View {
        Rectangle().fill(XumColor.border).frame(height: 1).padding(.leading, 64)
    }

    private func startRow<Label: View, Trailing: View>(kind: StartFrom?, icon: String,
                                                       @ViewBuilder label: () -> Label,
                                                       @ViewBuilder trailing: () -> Trailing) -> some View {
        Button {
            if let kind { startFrom = kind }
        } label: {
            HStack(spacing: XumMetrics.space12) {
                IconTile(systemImage: icon)
                label()
                Spacer(minLength: 8)
                trailing()
            }
            .padding(.horizontal, 16)
            .frame(minHeight: XumMetrics.rowMinHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// Newest checkout of the selected project, for the (disabled) Fork row.
    private var mostRecentWorkspaceName: String? { mostRecentWorkspace?.displayName }

    private var mostRecentWorkspace: Workspace? {
        guard let list = model.list, let path = selectedProject?.path else { return nil }
        return list.workspaces
            .filter { $0.projectPath == path && !$0.isScratch && $0.parentWorkspaceId == nil }
            .max { (list.activity[$0.id]?.recency ?? $0.createdAt ?? .distantPast) < (list.activity[$1.id]?.recency ?? $1.createdAt ?? .distantPast) }
    }

    // MARK: Setup chips

    private var setupChips: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach([RuntimeKind.worktree, .local], id: \.self) { r in
                    Button {
                        runtime = r
                    } label: {
                        if r == runtime { Label(r.label, systemImage: "checkmark") } else { Text(r.label) }
                    }
                }
            } label: {
                Chip {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.branch").font(.system(size: 12)).foregroundStyle(XumColor.contentPrimary)
                        Text(runtime.label).fixedSize()
                        Image(systemName: "chevron.down").font(.system(size: 11)).foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
            Menu {
                ForEach(branches, id: \.self) { b in
                    Button {
                        trunk = b
                    } label: {
                        if b == trunk { Label(b, systemImage: "checkmark") } else { Text(b) }
                    }
                }
            } label: {
                Chip {
                    HStack(spacing: 6) {
                        Text("from").foregroundStyle(XumColor.contentSecondary)
                        Text(branches.contains(trunk) ? trunk : "default").font(.geistMono(14, weight: .medium))
                        Image(systemName: "chevron.down").font(.system(size: 11)).foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
            .disabled(branches.isEmpty)
            Chip {
                HStack(spacing: 6) {
                    Text("branch").foregroundStyle(XumColor.contentSecondary)
                    Text("auto")
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
    }

    // MARK: Composer

    private var composer: some View {
        VStack(spacing: 10) {
            TextField("Describe the task", text: $message, axis: .vertical)
                .textStyle(.body)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(2...6)
                .padding(.horizontal, 2)
            HStack(spacing: ComposerMetrics.spacing) {
                agentChip
                modelChip
                thinkingChip
                Spacer(minLength: 0)
                sendButton
            }
        }
        .padding(.init(top: 12, leading: 16, bottom: 8, trailing: 10))
        .glassRect(26)
    }

    private var agentChip: some View {
        Menu {
            ForEach(["exec", "plan"], id: \.self) { id in
                Button {
                    agentId = id
                } label: {
                    if id == agentId { Label(AgentOption.label(id), systemImage: "checkmark") } else { Text(AgentOption.label(id)) }
                }
            }
        } label: {
            Chip(selected: agentId != model.defaultAgent) {
                HStack(spacing: 6) {
                    StatusDot(color: AgentOption.color(agentId), size: 8)
                    Text(AgentOption.label(agentId))
                }
            }
        }
    }

    private var modelChip: some View {
        Menu {
            ForEach(model.modelChoices, id: \.self) { id in
                Button {
                    pickedModel = id
                } label: {
                    if id == modelId { Label(ModelName.display(id), systemImage: "checkmark") } else { Text(ModelName.display(id)) }
                }
            }
        } label: {
            Chip {
                HStack(spacing: 6) {
                    Text(ModelName.display(modelId))
                    Image(systemName: "chevron.down").font(.system(size: 11)).foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }


    private var thinkingChip: some View {
        Menu {
            ForEach(ThinkingLevel.allCases, id: \.self) { level in
                Button {
                    thinking = level
                } label: {
                    if level == thinking { Label(level.label, systemImage: "checkmark") } else { Text(level.label) }
                }
            }
        } label: {
            Chip {
                HStack(spacing: 6) {
                    EffortBars(fraction: EffortBars.fraction(of: thinking))
                    Text(thinking.chip)
                }
            }
        }
    }

    private var sendButton: some View {
        HStack(spacing: ComposerMetrics.spacing) {
            Image(systemName: "paperclip")
                .composerRoundButton()
                .opacity(0.5)
                .accessibilityLabel("Attach")
            Button {
                Task { await send() }
            } label: {
                Image(systemName: "arrow.up")
                    .composerRoundButton(prominent: true)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.32)
            .accessibilityLabel("Start")
        }
    }

    private var canSend: Bool {
        !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending && !busy
            // The previous server's default, or a built-in picked from the fallback list, may not
            // route here.
            && model.modelsLoaded
    }

    /// A workspace start needs a project; scratch chats always work.
    private var busy: Bool {
        (startFrom == .workspace && (selectedProject == nil || branchesProject != selectedProject?.path))
            || (startFrom == .fork && mostRecentWorkspace == nil)
    }

    private var modelId: String {
        pickedModel.flatMap { model.modelChoices.contains($0) ? $0 : nil } ?? model.defaultModel
    }

    // MARK: Actions

    private func loadBranches(_ path: String) async {
        guard let client = model.servers.currentClient else { return }
        do {
            let res = try await client.call("projects/listBranches", ["projectPath": .string(path)])
            let loaded = (res["branches"]?.array ?? []).compactMap { b in b.string ?? b["name"]?.string }
            // The user picked another project while this ran; its own load sets the branches.
            guard selectedProject?.path == path else { return }
            branchesProject = path
            // No branches known: let the server use the project's default trunk.
            guard !loaded.isEmpty else { branches = []; return }
            branches = loaded
            if let recommended = res["recommendedTrunk"]?.string, loaded.contains(recommended) {
                trunk = recommended
            } else if !loaded.contains(trunk) {
                trunk = loaded.first { $0 == "main" } ?? loaded[0]
            }
        } catch {
            // Unknown branches: send no trunk, so the server uses the project's default.
            guard selectedProject?.path == path else { return }
            branchesProject = path
            branches = []
        }
    }

    private func send() async {
        sending = true
        error = nil
        defer { sending = false }
        let serverID = model.servers.currentID
        do {
            let id: String
            if startFrom == .fork {
                guard let source = mostRecentWorkspace else { return }
                id = try await model.fork(source.id, message: message, model: modelId, agentId: agentId, thinking: thinking)
            } else if startFrom == .scratch {
                id = try await model.createScratch(projectPath: selectedProject?.path, message: message,
                                                   model: modelId, agentId: agentId, thinking: thinking)
            } else {
                guard let project = selectedProject else { return }
                id = try await model.createWorkspace(projectPath: project.path, runtime: runtime,
                                                     trunk: branches.contains(trunk) ? trunk : nil,
                                                     message: message, model: modelId, agentId: agentId, thinking: thinking)
            }
            message = ""
            model.sheet = nil
            // The workspace lives on the server it was made on: after a switch, opening its ID
            // would load whatever the current server has under it.
            guard model.servers.currentID == serverID else { return }
            model.open(id)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
