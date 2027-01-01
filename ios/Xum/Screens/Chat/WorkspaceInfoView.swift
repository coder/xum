import SwiftUI

/// Workspace info (docs/02 §10, H8): the desktop right sidebar on the phone. A full-height
/// sheet on compact width; the chat's side column on the Duo's inner display. The header stays put while the
/// tab's content scrolls under it.
struct WorkspaceInfoView: View {
    let store: WorkspaceInfoStore
    let chat: ChatStore?
    var onClose: () -> Void
    /// Runs `/compact` with the composer's send options; the Compact button hides without it.
    var onCompact: (() -> Void)?
    /// The composer's model, whose compaction threshold the Stats tab edits.
    var composerModel: String?

    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var tab: Tab = .stats
    /// Pages are pushed in this view rather than a NavigationStack: a nested stack in the Duo's
    /// detail column takes over (and hides) the chat's navigation bar.
    @State private var detail: Detail?
    /// Scrolls the chat transcript to an anchored message/tool when the user taps Reveal.
    var onRevealAnchor: ((TimelineAnchor) async -> TimelineRevealOutcome)?
    /// Opens a child workspace when the user taps Open child workspace on a sub-agent event.
    var onOpenChildWorkspace: ((String) -> Void)?
    /// Reopens one of this chat's side chats over it; the Side chats list hides without it.
    var onOpenSideChat: ((Workspace) -> Void)?
    /// A bare `/goal complete` opens the Goal tab's completion summary editor.
    @State private var goalCompleteRequested = false
    /// The artifact detail's full-screen cover (the ellipsis menu's Full Screen, the plan
    /// card's "Show the whole plan").
    @State private var artifactFullScreen = false

    enum Tab: String, CaseIterable {
        case stats = "Stats"
        case changes = "Changes"
        case artifacts = "Artifacts"
        case timeline = "Timeline"
        case workflows = "Workflows"
        case goal = "Goal"
        case memory = "Memory"

        /// SF Symbol counterparts of the web right sidebar's tab icons (`tabIcons.ts`).
        var icon: String {
            switch self {
            case .stats: "chart.bar"
            case .changes: "arrow.left.arrow.right"
            case .artifacts: "macwindow"
            case .timeline: "list.bullet.indent"
            case .workflows: "point.3.connected.trianglepath.dotted"
            case .goal: "target"
            case .memory: "brain"
            }
        }
    }

    /// The header's section menu, for UI tests.
    static let sectionPickerID = "info-section-picker"

    enum Detail: Hashable {
        case artifact(ArtifactEntry)
        case file(ChangedFile)
        case branches
        case memory(MemoryFile)

        var title: String {
            switch self {
            case .artifact(let e): e.filename
            case .file(let f): f.shownName
            case .branches: "Branch"
            case .memory(let f): f.name
            }
        }
    }

    private var workspace: Workspace? { model.list?.workspace(store.workspaceId) }

    /// The pushed memory file editor: saving reloads the tab's list, deleting closes the detail.
    private func memoryDetail(_ f: MemoryFile) -> some View {
        MemoryFileView(file: f, workspaceId: store.workspaceId,
                       changed: { await store.loadMemory() },
                       inNavigationStack: false,
                       onDeleted: closeDetail)
    }

    /// The Memory tab shows only while the memory experiment is on, as the web right sidebar does.
    private var tabs: [Tab] { Self.visibleTabs(memoryOn: model.serverConfig?["experiments"]?[Experiment.memory]?.bool == true) }

    static func visibleTabs(memoryOn: Bool) -> [Tab] {
        Tab.allCases.filter { $0 != .memory || memoryOn }
    }

    /// A tab that left the menu (its experiment turned off while selected) falls back to Stats
    /// instead of leaving the sheet with no tab selected and no body.
    static func effectiveTab(_ tab: Tab, visible: [Tab]) -> Tab {
        visible.contains(tab) ? tab : .stats
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let detail {
                Group {
                    switch detail {
                    case .artifact(let e): ArtifactPreview(store: store.artifacts, entry: e, fullScreen: $artifactFullScreen)
                    case .file(let f): FileDiffView(store: store, file: f)
                    case .branches: BranchPickerView(store: store, workspaceName: workspace?.displayName ?? "Workspace",
                                                     onDone: closeDetail)
                    case .memory(let f): memoryDetail(f)
                    }
                }
                .id(detail)
                .transition(.move(edge: .trailing))
            } else {
                let effective = Self.effectiveTab(tab, visible: tabs)
                if effective == .timeline {
                    TimelineTab(
                        store: store,
                        onRevealAnchor: onRevealAnchor,
                        onOpenChildWorkspace: onOpenChildWorkspace
                    )
                } else {
                    ScrollView {
                        Group {
                            switch effective {
                            case .stats: StatsTab(store: store, chat: chat, workspace: workspace, onCompact: onCompact,
                                                  composerModel: composerModel, onOpenSideChat: onOpenSideChat) { open(.branches) }
                            case .artifacts: ArtifactsTab(store: store.artifacts) { open(.artifact($0)) }
                            case .changes: ChangesTab(store: store) { open(.file($0)) }
                            case .timeline: EmptyView()
                            case .workflows: WorkflowsTab(store: store.workflows)
                            case .goal: GoalTab(store: store.goals, goal: model.list?.activity[store.workspaceId]?.goal,
                                                isChild: workspace?.raw["parentWorkspaceId"]?.string != nil,
                                                completeRequested: $goalCompleteRequested)
                            case .memory: MemoryTab(store: store) { open(.memory($0)) }
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 24)
                    }
                    .refreshable { await refresh() }
                    .task(id: effective) { await refresh() }
                }
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(XumColor.surfacePrimary)
        .presentationDragIndicator(.visible)
        .task(id: chat?.goalTabRequest?.id) {
            guard let request = chat?.takeGoalTabRequest() else { return }
            detail = nil
            tab = .goal
            goalCompleteRequested = request.completeInput
        }
    }

    private func open(_ d: Detail) { withAnimation(.easeOut(duration: 0.2)) { detail = d } }

    private func closeDetail() { withAnimation(.easeOut(duration: 0.2)) { detail = nil } }

    private var header: some View {
        HStack(spacing: 8) {
            if detail != nil {
                roundButton("chevron.left", label: "Back", action: closeDetail)
            } else {
                roundButton("xmark", label: "Close", action: onClose)
            }
            Spacer(minLength: 8)
            if let detail {
                Text(detail.title)
                    .textStyle(.rowTitle, size: 17)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityAddTraits(.isHeader)
            } else {
                sectionPicker
            }
            Spacer(minLength: 8)
            if case .artifact(let entry)? = detail {
                ArtifactMenu(store: store.artifacts, entry: entry, fullScreen: $artifactFullScreen, onUnpinned: closeDetail)
            } else if detail == nil {
                if let workspace, !WorkspaceAction.groups(workspace, surface: .info).isEmpty {
                    Menu { WorkspaceActionItems(workspace: workspace, surface: .info) } label: { InfoHeaderIcon(icon: "ellipsis") }
                        .accessibilityLabel("More: copy workspace name, fork, archive")
                }
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, sizeClass == .compact ? Self.sheetHeaderTop : 12)
        .padding(.bottom, 4)
    }

    /// On compact width the view is a sheet whose grabber takes taps down to about 30 pt below the
    /// sheet's top edge (measured on the iPhone 17, iOS 27.2), across the middle where the section
    /// menu sits. With only the large detent such a tap dismisses the sheet, so the header starts
    /// below that band.
    static let sheetHeaderTop: CGFloat = 32

    /// The section on screen, with the workspace's name under it. A menu rather than a tab strip:
    /// seven tabs overflow a phone's width and cost a row of the sheet.
    private var sectionPicker: some View {
        let current = Self.effectiveTab(tab, visible: tabs)
        return Menu {
            Picker("Section", selection: Binding(get: { current }, set: { tab = $0 })) {
                ForEach(tabs, id: \.self) { t in
                    Label(t.rawValue, systemImage: t.icon).tag(t)
                }
            }
        } label: {
            VStack(spacing: 1) {
                HStack(spacing: 4) {
                    Text(current.rawValue)
                        .textStyle(.rowTitle, size: 17)
                        .foregroundStyle(XumColor.contentPrimary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                }
                Text(workspace?.displayName ?? "Workspace")
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityIdentifier(Self.sectionPickerID)
        .accessibilityLabel("Section")
        .accessibilityValue(current.rawValue)
    }

    private func roundButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { InfoHeaderIcon(icon: icon) }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(label)
    }

    private func refresh() async {
        await Self.refresh(tab, visible: tabs, store: store,
                           consolidationOn: model.serverConfig?["experiments"]?[Experiment.memoryConsolidation]?.bool == true)
    }

    /// Reloads the tab on screen: a selection that left the menu refreshes the Stats fallback it shows.
    static func refresh(_ tab: Tab, visible: [Tab], store: WorkspaceInfoStore, consolidationOn: Bool) async {
        switch effectiveTab(tab, visible: visible) {
        case .stats: await store.loadStats()
        case .artifacts: await store.artifacts.load()
        case .changes: await store.loadChanges()
        case .timeline, .workflows: break // These tabs follow their own streams.
        // The goal comes from the activity stream; the board reloads with it.
        case .goal: await store.goals.loadBoard()
        case .memory:
            await store.loadMemory()
            if consolidationOn { await store.loadConsolidation() }
        }
    }
}

// MARK: - Shared pieces

extension View {
    /// Shows `message` under `title` while there is one; OK clears it.
    func errorAlert(_ title: String, _ message: Binding<String?>) -> some View {
        alert(title, isPresented: Binding(get: { message.wrappedValue != nil }, set: { if !$0 { message.wrappedValue = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(message.wrappedValue ?? "")
        }
    }
}

struct InfoSection<Content: View>: View {
    let title: String
    var trailing: String?
    var trailingColor = XumColor.contentSecondary
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                SectionLabel(title)
                Spacer()
                if let trailing { Text(trailing).textStyle(.meta).monospacedDigit().foregroundStyle(trailingColor) }
            }
            .padding(.horizontal, 4)
            VStack(alignment: .leading, spacing: 0) { content }
                .padding(.vertical, 2)
                .card(radius: 24)
        }
        .padding(.top, 14)
    }
}

struct EmptyNote: View {
    let icon: String
    let text: String
    /// The side padding; the Goal, Memory and Workflows tabs use none.
    var inset: CGFloat = 20

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 26)).foregroundStyle(XumColor.contentSecondary)
            Text(text).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .padding(.horizontal, inset)
    }
}

struct InfoHeaderIcon: View {
    let icon: String

    var body: some View {
        Image(systemName: icon)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(XumColor.contentPrimary)
            .frame(width: 44, height: 44)
            .contentShape(Circle())
            .glassCircle()
    }
}
