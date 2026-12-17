import PDFKit
import SwiftUI
import UIKit
import WebKit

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
    @State private var shelfError: String?
    /// A bare `/goal complete` opens the Goal tab's completion summary editor.
    @State private var goalCompleteRequested = false
    /// The artifact file the Share row presents.
    @State private var shareItem: ShareItem?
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
            case .artifact(let e): (e.path as NSString).lastPathComponent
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
                       onDeleted: { withAnimation(.easeOut(duration: 0.2)) { detail = nil } })
    }

    /// The Memory tab shows only while the memory experiment is on, as the web right sidebar does.
    private var tabs: [Tab] { Self.visibleTabs(memoryOn: memoryOn) }

    private var memoryOn: Bool { model.serverConfig?["experiments"]?[Experiment.memory]?.bool == true }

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
                    case .artifact(let e): ArtifactPreview(store: store, entry: e, fullScreen: $artifactFullScreen)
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
                            case .stats: StatsTab(store: store, chat: chat, workspace: workspace,
                                                  serverName: model.servers.current?.name, onCompact: onCompact,
                                                  composerModel: composerModel, onOpenSideChat: onOpenSideChat) { open(.branches) }
                            case .artifacts: ArtifactsTab(store: store) { open(.artifact($0)) }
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
                roundButton("chevron.left", label: "Back") { withAnimation(.easeOut(duration: 0.2)) { detail = nil } }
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
                artifactMenu(entry)
            } else if detail == nil {
                if let workspace, !WorkspaceAction.groups(workspace, surface: .info).isEmpty { moreMenu }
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

    /// Share, and the web toolbar's shelf actions: pin a workspace artifact, unpin a shelf copy.
    /// Share cannot be a ShareLink here: a ShareLink inside a Menu presents nothing (iOS 27.2,
    /// #8555), so the row builds the artifact's file and the sheet below presents it.
    private func artifactMenu(_ entry: ArtifactEntry) -> some View {
        Menu {
            Button { artifactFullScreen = true } label: { Label("Full Screen", systemImage: "arrow.up.left.and.arrow.down.right") }
            if store.lastReadText != nil {
                Button { presentShare(entry) } label: { Label("Share", systemImage: "square.and.arrow.up") }
            }
            switch entry.source {
            case .workspace:
                if store.projectShelfAvailable {
                    Button { shelfAction { try await store.pinToShelf(entry.path, scope: "project") } } label: { Label("Pin to project shelf", systemImage: "pin") }
                }
                Button { shelfAction { try await store.pinToShelf(entry.path, scope: "global") } } label: { Label("Pin to global shelf", systemImage: "pin") }
            case .shelf:
                Button(role: .destructive) {
                    shelfAction {
                        try await store.unpinShelf(entry)
                        withAnimation(.easeOut(duration: 0.2)) { detail = nil }
                    }
                } label: { Label("Unpin from shelf", systemImage: "pin.slash") }
            case .pinned:
                EmptyView()
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 44, height: 44)
                .contentShape(Circle())
                .glassCircle()
        }
        .accessibilityLabel("Artifact actions")
        .sheet(item: $shareItem) { item in ShareSheet(url: item.url) }
        .alert("Could not update the shelf", isPresented: Binding(get: { shelfError != nil }, set: { if !$0 { shelfError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(shelfError ?? "")
        }
    }

    private func presentShare(_ entry: ArtifactEntry) {
        guard let url = store.shareFile(for: entry) else { return }
        shareItem = ShareItem(url: url)
    }

    private func shelfAction(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { shelfError = error.localizedDescription }
        }
    }

    /// The artifact file a Share tap presents.
    struct ShareItem: Identifiable {
        let url: URL
        var id: String { url.absoluteString }
    }

    /// The list's own rows (WorkspaceActionItems), so names, icons and confirmations match.
    private var moreMenu: some View {
        Menu {
            if let workspace {
                WorkspaceActionItems(workspace: workspace, surface: .info)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 44, height: 44)
                .contentShape(Circle())
                .glassCircle()
        }
        .accessibilityLabel("More: copy workspace name, fork, archive")
    }

    private func roundButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(XumColor.contentPrimary)
        .glassCircle()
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
        case .stats:
            await store.loadUsage()
            await store.loadPostCompaction()
        case .artifacts: await store.loadArtifacts()
        case .changes: await store.loadChanges()
        case .timeline: break
        // The tab follows workflows.subscribe, whose next snapshot or change refreshes it.
        case .workflows: break
        // The goal comes from the activity stream; the board reloads with it.
        case .goal: await store.goals.loadBoard()
        case .memory:
            await store.loadMemory()
            if consolidationOn { await store.loadConsolidation() }
        }
    }
}

// MARK: - Shared pieces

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

private struct InfoRow: View {
    let label: String
    let value: String
    var detail: String?
    var secondaryLabel = false
    var mono = true

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).textStyle(.callout, size: 15).foregroundStyle(secondaryLabel ? XumColor.contentSecondary : XumColor.contentPrimary)
            Spacer(minLength: 12)
            if let detail { Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
            Text(value)
                .font(mono ? XumTextStyle.code.font(size: 14) : XumTextStyle.callout.font(size: 15))
                .foregroundStyle(XumColor.contentPrimary)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 46)
    }
}

private struct EmptyNote: View {
    let icon: String
    let text: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 26)).foregroundStyle(XumColor.contentSecondary)
            Text(text).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .padding(.horizontal, 20)
    }
}

enum InfoFormat {
    static func tokens(_ n: Int) -> String {
        if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1_000_000) }
        if n >= 10_000 { return "\(n / 1000)k" }
        if n >= 1000 { return String(format: "%.1fk", Double(n) / 1000) }
        return "\(n)"
    }

    static func cost(_ c: Double) -> String {
        if c == 0 { return "$0.00" }
        if c < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", c)
    }

    static func bytes(_ n: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file) }
}

// MARK: - Stats

private struct StatsTab: View {
    let store: WorkspaceInfoStore
    let chat: ChatStore?
    let workspace: Workspace?
    let serverName: String?
    let onCompact: (() -> Void)?
    let composerModel: String?
    let onOpenSideChat: ((Workspace) -> Void)?
    /// Opens the branch picker (the web BranchSelector's surface in Workspace Info).
    var onBranches: (() -> Void)?

    @Environment(AppModel.self) private var model
    @State private var closeSideChatError: String?

    private var contextModel: String? { store.contextModel ?? chat?.lastModel }
    /// The web's context display model: the streaming one, else the composer's.
    /// The model whose tokenizer counts the breakdown: the last request's, else the composer's.
    private var breakdownModel: String? { contextModel ?? composerModel }
    private var thresholdModel: String? { (chat?.isStreaming == true ? chat?.lastModel : nil) ?? composerModel ?? contextModel }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            summary
            sideChats
            // The last step's context (message contextUsage, the web's lastContextUsage). The usage
            // file's lastRequest sums every step of the last turn, so it overshoots the window.
            if let tokens = chat?.contextTokens {
                InfoSection(title: "Context") {
                    contextCard(ContextUse(tokens: tokens, window: ModelName.knownContextWindow(contextModel)))
                }
            }
            InfoSection(title: "Compaction") {
                CompactionSettingsCard(model: thresholdModel, projectPath: workspace?.projectPath, workspaceId: store.workspaceId)
            }
            if let state = store.postCompaction, !state.isEmpty {
                InfoSection(title: "Kept after compaction") {
                    PostCompactionCard(store: store, state: state)
                }
            }
            if let b = store.contextBreakdown, !b.files.isEmpty {
                InfoSection(title: "Files in context") {
                    ForEach(Array(b.files.enumerated()), id: \.element.path) { i, f in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        ShareRow(label: f.path.hasPrefix("./") ? String(f.path.dropFirst(2)) : f.path, tokens: f.tokens,
                                 share: b.totalTokens > 0 ? Double(f.tokens) / Double(b.totalTokens) : 0, mono: true)
                    }
                }
            }
            if store.contextBreakdownLoading && store.contextBreakdown == nil || store.contextBreakdown?.consumers.isEmpty == false {
                InfoSection(title: "Consumers") {
                    if let b = store.contextBreakdown, !b.consumers.isEmpty {
                        ForEach(Array(b.consumers.enumerated()), id: \.element.name) { i, c in
                            if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                            ShareRow(label: c.name, tokens: c.tokens, share: c.percentage / 100,
                                     fixedShare: c.fixedTokens.flatMap { f in c.variableTokens.map { _ in b.totalTokens > 0 ? Double(f) / Double(b.totalTokens) : 0 } })
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(20)
                    }
                }
            }
            InfoSection(title: "Cost this session", trailing: store.usage.isEmpty ? nil : InfoFormat.cost(store.totalCost),
                        trailingColor: XumColor.contentPrimary) {
                if !store.usageLoaded {
                    ProgressView().frame(maxWidth: .infinity).padding(20)
                } else if store.usage.isEmpty {
                    InfoRow(label: "No usage yet", value: "")
                } else {
                    ForEach(Array(store.usage.enumerated()), id: \.element.id) { i, u in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        ModelUsageRow(usage: u)
                    }
                    if store.hasUnknownCosts {
                        Divider().overlay(XumColor.border).padding(.leading, 14)
                        Text("Some prices are unknown.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                            .padding(.horizontal, 14).frame(minHeight: 40)
                    }
                    if let note = store.subagentNote {
                        Divider().overlay(XumColor.border).padding(.leading, 14)
                        Text(note)
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                            .padding(.horizontal, 14).frame(minHeight: 40)
                    }
                }
            }
            if let health = store.cacheHealth(live: chat?.liveUsage) {
                InfoSection(title: "Prompt cache", trailing: health.readRatio.map { "\(Int(($0 * 100).rounded()))% read" } ?? "– read") {
                    InfoRow(label: "Writes", value: InfoFormat.tokens(health.writeTokens))
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    InfoRow(label: "Rewrite cost", value: health.rewriteCost.map(InfoFormat.cost) ?? "–")
                }
            }
            StatsPanels(store: store)
        }
        .task { await store.followTiming() }
        .alert("Could not close side chat", isPresented: Binding(get: { closeSideChatError != nil }, set: { if !$0 { closeSideChatError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(closeSideChatError ?? "")
        }
        .task(id: breakdownModel) { if let breakdownModel { await store.loadContextBreakdown(model: breakdownModel) } }
        // A finished turn changes the totals and what fills the context.
        .onChange(of: chat?.isStreaming) { _, streaming in
            guard streaming == false else { return }
            Task {
                await store.loadUsage()
                await store.loadPostCompaction()
                if let breakdownModel { await store.loadContextBreakdown(model: breakdownModel) }
            }
        }
    }

    @ViewBuilder private var summary: some View {
        if let workspace {
            VStack(spacing: 0) {
                if !workspace.isScratch {
                    branchRow(workspace)
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                }
                InfoRow(label: "Runs on", value: RunsOn.label(workspace.runtime), secondaryLabel: true, mono: false)
                if let serverName {
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    InfoRow(label: "Server", value: serverName, secondaryLabel: true, mono: false)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
            .padding(.top, 8)
        }
    }

    /// The web BranchSelector is offered for every repository workspace; outside a git repo the
    /// picker says so when opened. The row never probes on its own: opening Workspace Info must
    /// not wake a stopped container runtime (executeBash calls ensureReady), so until the user
    /// opens the picker the row shows the workspace's metadata name, like the web's overview row
    /// before its gated passive git status answers.
    @ViewBuilder private func branchRow(_ workspace: Workspace) -> some View {
        if store.branchIsGit == false {
            InfoRow(label: "Branch", value: workspace.name, secondaryLabel: true)
        } else {
            Button {
                onBranches?()
            } label: {
                HStack(spacing: 0) {
                    InfoRow(label: "Branch", value: store.branch ?? workspace.name, secondaryLabel: true)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .padding(.trailing, 14)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(store.isSwitchingBranch)
            .accessibilityLabel("Branch \(store.branch ?? workspace.name)")
        }
    }

    /// RightSidebarOverview's Side chats: the only way back to a side chat whose sheet the app
    /// lost (every other list hides side chats).
    @ViewBuilder private var sideChats: some View {
        let rows = onOpenSideChat == nil ? [] : SideChats.rows(of: store.workspaceId, in: model.list?.workspaces ?? [])
        if let onOpenSideChat, !rows.isEmpty {
            InfoSection(title: "Side chats") {
                ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                    // Row dividers sit on the card's raised fill, where the plain border token all but
                    // vanishes in dark theme; the secondary border keeps them visible.
                    if i > 0 { Divider().overlay(XumColor.borderSecondary).padding(.leading, 44) }
                    SideChatRow(row: row, onOpen: { onOpenSideChat(row.workspace) }) {
                        Task {
                            do { try await model.closeSideChat(row.workspace) } catch {
                                closeSideChatError = error.localizedDescription
                            }
                        }
                    }
                }
            }
        }
    }

    private func contextCard(_ use: ContextUse) -> some View {
        HStack(spacing: 14) {
            if let fraction = use.fraction {
                ContextUseRing(fraction: fraction)
                    .accessibilityLabel("\(Int((fraction * 100).rounded())) percent")
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(use.percentLabel ?? "\(InfoFormat.tokens(use.tokens)) tokens")
                    .textStyle(.rowTitle, size: 17)
                    .foregroundStyle(XumColor.contentPrimary)
                Text(contextDetail(use))
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if let onCompact {
                Button("Compact", action: onCompact)
                    .buttonStyle(CardChipStyle(kind: .secondary))
                    .disabled(chat?.isStreaming == true)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func contextDetail(_ use: ContextUse) -> String {
        var parts: [String] = []
        if let window = use.window { parts.append("\(InfoFormat.tokens(use.tokens)) of \(InfoFormat.tokens(window)) tokens") }
        if let contextModel { parts.append(ModelName.display(contextModel)) }
        return parts.joined(separator: " · ")
    }
}

private struct SideChatRow: View {
    let row: SideChats.Row
    let onOpen: () -> Void
    let onClose: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onOpen) {
                HStack(spacing: 12) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 14))
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(width: 18)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.label).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                        if let ordinal = row.ordinal {
                            Text(ordinal).textStyle(.caption).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    Spacer(minLength: 8)
                }
                .padding(.leading, 14)
                .frame(minHeight: 46)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(row.ordinal.map { "\(row.label) \($0)" } ?? row.label)
            .accessibilityHint("Opens the side chat")
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(width: 44, height: 46)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close side chat")
        }
    }
}

/// One token consumer or file: its share of the context as a bar, with tool definitions
/// (`fixedShare`) shaded apart from the calls when the server splits them.
private struct ShareRow: View {
    let label: String
    let tokens: Int
    let share: Double
    var fixedShare: Double?
    var mono = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(label)
                    .font(mono ? XumTextStyle.code.font(size: 13) : XumTextStyle.callout.font(size: 15))
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 12)
                Text("\(InfoFormat.tokens(tokens)) · \(String(format: "%.1f", share * 100))%")
                    .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                    .fixedSize()
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(XumColor.surfaceQuaternary)
                    Capsule().fill(XumColor.contentPrimary).frame(width: g.size.width * min(max(share, 0), 1))
                    if let fixedShare {
                        Capsule().fill(XumColor.contentSecondary).frame(width: g.size.width * min(max(fixedShare, 0), 1))
                    }
                }
            }
            .frame(height: 4)
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }
}

/// The plan and file diffs compaction attaches to the next message (web PostCompactionSection).
/// Each row includes or excludes its item; the file header toggles every file.
private struct PostCompactionCard: View {
    let store: WorkspaceInfoStore
    let state: PostCompactionState
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let plan = state.planPath {
                item(PostCompactionState.planItem, title: "Plan file", detail: (plan as NSString).lastPathComponent)
            }
            if !state.trackedFilePaths.isEmpty {
                if state.planPath != nil { Divider().overlay(XumColor.border).padding(.leading, 14) }
                let items = state.trackedFilePaths.map(PostCompactionState.fileItem)
                let included = items.filter { !state.excluded.contains($0) }.count
                HStack {
                    Text("\(included) of \(items.count) file diff\(items.count == 1 ? "" : "s")").textStyle(.callout, size: 15).foregroundStyle(XumColor.contentSecondary)
                    Spacer(minLength: 12)
                    Button(included == 0 ? "Include all" : "Exclude all") { toggle(items, included > 0) }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .disabled(busy)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 50)
                ForEach(Array(zip(state.trackedFilePaths, names)), id: \.0) { path, name in
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                    item(PostCompactionState.fileItem(path), title: name, mono: true)
                }
            }
            if let error = store.postCompactionError {
                Divider().overlay(XumColor.border).padding(.leading, 14)
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                    .padding(.horizontal, 14).padding(.vertical, 10)
            }
        }
    }

    /// File names, with the parent folder when two tracked files share a name (as the web does).
    private var names: [String] {
        let last = state.trackedFilePaths.map { ($0 as NSString).lastPathComponent }
        return zip(state.trackedFilePaths, last).map { path, name in
            let parts = path.split(separator: "/")
            return last.filter { $0 == name }.count > 1 && parts.count > 1 ? parts.suffix(2).joined(separator: "/") : name
        }
    }

    private func item(_ id: String, title: String, detail: String? = nil, mono: Bool = false) -> some View {
        let excluded = state.excluded.contains(id)
        return Button { toggle([id], !excluded) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(mono ? XumTextStyle.code.font(size: 13) : XumTextStyle.callout.font(size: 15))
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(1).truncationMode(.middle)
                    if let detail { Text(detail).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle) }
                }
                .opacity(excluded ? 0.5 : 1)
                Spacer(minLength: 12)
                Image(systemName: excluded ? "eye.slash" : "eye")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(excluded ? XumColor.contentSecondary : XumColor.contentPrimary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(title)
        .accessibilityValue(excluded ? "Excluded" : "Included")
        .accessibilityHint(excluded ? "Include in context" : "Exclude from context")
    }

    private func toggle(_ items: [String], _ excluded: Bool) {
        busy = true
        Task {
            await store.setExcluded(items, excluded)
            busy = false
        }
    }
}

/// The context card's ring: the composer ring's colors at the card's size.
private struct ContextUseRing: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle().stroke(XumColor.surfaceQuaternary, lineWidth: 7)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(fraction > 0.6 ? ContextRing.color(fraction) : XumColor.contentPrimary, style: StrokeStyle(lineWidth: 7, lineCap: .butt))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: 40, height: 40)
        .padding(3)
    }
}

private struct ModelUsageRow: View {
    let usage: ModelUsage

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(ModelName.display(usage.model)).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text(breakdown).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 12)
            Text(usage.hasUnknownCosts && usage.cost == 0 ? "–" : InfoFormat.cost(usage.cost))
                .textStyle(.callout, size: 15).monospacedDigit().foregroundStyle(XumColor.contentPrimary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 60)
        .accessibilityElement(children: .combine)
    }

    /// `in 1.2M · cached 9.4M · out 86k`, plus cache writes and reasoning when there are any.
    private var breakdown: String {
        let parts: [(String, ModelUsage.Bucket)] = [("in", usage.input), ("cached", usage.cached), ("write", usage.cacheCreate),
                                                     ("out", usage.output), ("reasoning", usage.reasoning)]
        return parts.filter { $0.1.tokens > 0 }.map { "\($0.0) \(InfoFormat.tokens($0.1.tokens))" }.joined(separator: " · ")
    }
}

// MARK: - Artifacts

private struct ArtifactsTab: View {
    let store: WorkspaceInfoStore
    let onOpen: (ArtifactEntry) -> Void

    var body: some View {
        VStack(spacing: 0) {
            // The web picker's groups: pinned checkout files, the artifacts, then the shelf.
            if store.artifactsLoaded, !store.pinnedFiles.isEmpty {
                InfoSection(title: "Pinned files") { rows(store.pinnedFiles) }
            }
            if !store.artifactsLoaded {
                ProgressView().frame(maxWidth: .infinity).padding(40)
            } else if let reason = store.artifactsUnavailable {
                EmptyNote(icon: "doc.richtext", text: reason)
            } else if store.artifacts.isEmpty {
                EmptyNote(icon: "doc.richtext", text: "No artifacts yet. Files the agent writes to $XUM_SCRATCH_DIR/artifacts show up here.")
            } else {
                InfoSection(title: "\(store.artifacts.count) \(store.artifacts.count == 1 ? "file" : "files")") { rows(store.artifacts) }
            }
            if store.artifactsLoaded, !store.shelfEntries.isEmpty {
                InfoSection(title: "Shelf") { rows(store.shelfEntries) }
            }
        }
        // The agent may write more while the panel is open (desktop polls every 3 s too).
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { break }
                await store.loadArtifacts()
            }
        }
    }

    private func rows(_ entries: [ArtifactEntry]) -> some View {
        ForEach(Array(entries.enumerated()), id: \.element.id) { i, entry in
            if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 52) }
            Button { onOpen(entry) } label: { ArtifactRow(entry: entry) }
                .buttonStyle(.plain)
        }
    }
}

private struct ArtifactRow: View {
    let entry: ArtifactEntry

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: ArtifactKind.icon(entry.kind))
                .font(.system(size: 15))
                .foregroundStyle(XumColor.contentPrimary)
                .frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                Text((entry.path as NSString).lastPathComponent).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                Text(subtitle).textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
    }

    private var subtitle: String {
        let when = entry.modified?.formatted(.relative(presentation: .named))
        if case .shelf(let scope, _, _, let byAgent) = entry.source {
            return [scope, "pinned by \(byAgent ? "agent" : "you")", when].compactMap { $0 }.joined(separator: " · ")
        }
        let dir = (entry.path as NSString).deletingLastPathComponent
        return [dir.isEmpty ? nil : dir, entry.size.map(InfoFormat.bytes) ?? "missing", when].compactMap { $0 }.joined(separator: " · ")
    }
}

enum ArtifactKind {
    static func icon(_ kind: String) -> String {
        switch kind {
        case "markdown": "doc.text"
        case "json": "curlybraces"
        case "image": "photo"
        case "html": "globe"
        case "svg": "scribble.variable"
        case "csv": "tablecells"
        case "mermaid": "point.3.connected.trianglepath.dotted"
        case "diff": "plusminus"
        case "pdf": "doc.richtext"
        case "canvas": "rectangle.on.rectangle"
        default: "doc.plaintext"
        }
    }
}

private struct ArtifactPreview: View {
    let store: WorkspaceInfoStore
    let entry: ArtifactEntry
    /// The Full Screen cover, presented here where the loaded page and its bridge live.
    @Binding var fullScreen: Bool

    @Environment(\.colorScheme) private var colorScheme
    @State private var content: ArtifactContent?
    @State private var error: String?
    @State private var pdf: PDFDocument?
    /// `window.xum` for this page: workspace HTML artifacts only, as on the web (pinned files
    /// and shelf copies are read-only).
    @State private var interactions: ArtifactInteractions?
    @State private var initialState: JSONValue?
    @State private var showRawJSON = false
    /// The page's one WKWebView, shared with the full-screen cover.
    @State private var webViewBox = ArtifactWebViewBox()
    /// False while the cover hosts the page's WebView; the inline preview shows a placeholder
    /// until it returns.
    @State private var webVisible = true

    private var interactive: Bool { entry.source == .workspace && entry.kind == "html" }

    var body: some View {
        Group {
            previewBody(hostsWebView: webVisible)
        }
        .background(XumColor.surfacePrimary)
        .task { await load() }
        .fullScreenCover(isPresented: $fullScreen, onDismiss: { webVisible = true }) {
            fullScreenCover
        }
        .onChange(of: fullScreen) { _, presented in
            if presented { webVisible = false }
        }
    }

    /// The inline preview and the cover show the same body in every state: loading, error,
    /// or content (for an HTML page, the page's WebView when this host owns it).
    @ViewBuilder private func previewBody(hostsWebView: Bool) -> some View {
        if let error {
            EmptyNote(icon: "exclamationmark.triangle", text: error)
        } else if let content {
            rendered(content, hostsWebView: hostsWebView)
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// "Show the whole plan" for artifacts: the same preview over the whole screen, with a
    /// Done button; for an HTML page it is the very WebView the inline preview hosted.
    private var fullScreenCover: some View {
        NavigationStack {
            previewBody(hostsWebView: true)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(XumColor.surfacePrimary.ignoresSafeArea())
                .navigationTitle((entry.path as NSString).lastPathComponent)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { fullScreen = false } }
                }
        }
    }

    private func load() async {
        // Loading runs once: a re-run while the page's WebView is alive would replace the
        // interactions its bridge reads, stranding a pending send. A cancelled read (the
        // cover taking the preview offscreen mid-load) is not an error; reappearing retries.
        guard content == nil, error == nil else { return }
        do {
            // The page gets its persisted state before its first script runs.
            async let state = interactive ? store.artifactState(entry.path) : nil
            let read = try await store.read(entry)
            initialState = await state
            if interactive {
                interactions = ArtifactInteractions { [store, path = entry.path] text, data in
                    try await store.sendInteraction(path, text: text, data: data)
                }
            }
            content = read
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private var bridge: ArtifactBridge.Host? {
        guard let interactions else { return nil }
        return ArtifactBridge.Host(initialState: initialState, theme: colorScheme == .dark ? "dark" : "light") { [store, path = entry.path] message in
            switch message {
            case .send(let text, let data): interactions.request(text: text, data: data)
            case .setState(let state): store.setArtifactState(path, state)
            }
        }
    }

    @ViewBuilder private func rendered(_ c: ArtifactContent, hostsWebView: Bool) -> some View {
        switch c {
        case .tooLarge(let size):
            EmptyNote(icon: "doc", text: "\(entry.path) is \(InfoFormat.bytes(size)), too large to preview here.")
        case .binary:
            EmptyNote(icon: "doc", text: "\(entry.path) is a binary file.")
        case .image(let data):
            if entry.kind == "pdf", let doc = PDFDocument(data: data) {
                PDFKitView(document: doc)
            } else if let image = UIImage(data: data) {
                ScrollView([.horizontal, .vertical]) {
                    Image(uiImage: image).resizable().scaledToFit().containerRelativeFrame(.horizontal)
                }
            } else {
                EmptyNote(icon: "photo", text: "This image could not be decoded.")
            }
        case .text(let text):
            switch entry.kind {
            case "markdown":
                ScrollView { AssistantTextView(text: text).padding(16).frame(maxWidth: .infinity, alignment: .leading) }
            case "html", "svg", "canvas":
                // The cover hosts the page's WebView; the inline preview holds a placeholder
                // until the cover is gone, so the page is never mounted twice.
                if hostsWebView {
                    webViewPage(text)
                } else {
                    Color.clear
                }
            case "csv":
                if let table = ArtifactTable.delimited(text, path: entry.path) { DataTableView(table: table) } else { EmptyNote(icon: "tablecells", text: "This file is empty.") }
            case "json":
                if let table = ArtifactTable.json(text), !showRawJSON {
                    DataTableView(table: table).safeAreaInset(edge: .top, spacing: 0) { jsonModePicker }
                } else {
                    ScrollView { mono(JSONValue.parse(Data(text.utf8))?.prettyString ?? text) }
                        .safeAreaInset(edge: .top, spacing: 0) { if ArtifactTable.json(text) != nil { jsonModePicker } }
                }
            default:
                ScrollView { mono(text) }
            }
        }
    }

    /// The page's WebView with its send strip, in the inline preview and in the cover alike.
    private func webViewPage(_ text: String) -> some View {
        SandboxedWebView(html: entry.kind == "svg" ? svgPage(text) : text, bridge: bridge, box: webViewBox)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let interactions, interactions.pending != nil { ArtifactSendStrip(interactions: interactions) }
            }
    }

    /// The web JSON viewer's Table and Raw modes, for a file with the table hint.
    private var jsonModePicker: some View {
        Picker("View", selection: $showRawJSON) {
            Text("Table").tag(false)
            Text("Raw").tag(true)
        }
        .pickerStyle(.segmented)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(XumColor.surfacePrimary)
    }

    private func mono(_ text: String) -> some View {
        ScrollView(.horizontal) {
            Text(text).font(.geistMono(12.5)).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled).padding(16)
        }
    }

    private func svgPage(_ svg: String) -> String {
        "<!doctype html><meta name=viewport content='width=device-width'><style>body{margin:0;display:flex;justify-content:center}svg{max-width:100%;height:auto}</style>" + svg
    }
}

/// The web's DataTable: plain cells, with a note when rows or columns were cut.
private struct DataTableView: View {
    let table: ArtifactTable

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if table.totalRows > table.rows.count {
                    note("Showing first \(table.rows.count) of \(table.totalRows) rows")
                }
                if table.totalColumns > ArtifactTable.maxColumns {
                    note("Showing first \(ArtifactTable.maxColumns) of \(table.totalColumns) columns")
                }
                MarkdownTableView(table: table.markdown, plainCells: true).font(.system(size: 13))
            }
            .padding(16)
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).monospacedDigit()
    }
}

/// The web's ArtifactSendStrip: the message a page asked to send, outside the page so its
/// script cannot tap Send. Send arms after `ArtifactInteractions.armDelay`.
private struct ArtifactSendStrip: View {
    let interactions: ArtifactInteractions

    var body: some View {
        if let pending = interactions.pending {
            VStack(alignment: .leading, spacing: 8) {
                Text("The artifact wants to send this message:").textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary)
                ScrollView {
                    Text(pending.text).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 96)
                .fixedSize(horizontal: false, vertical: true)
                if let data = pending.data {
                    Text(Self.compact(data)).font(.geistMono(11)).foregroundStyle(XumColor.contentSecondary).lineLimit(3)
                }
                if let error = interactions.error {
                    Text(error).textStyle(.caption, size: 12).foregroundStyle(XumColor.destructive)
                }
                HStack(spacing: 8) {
                    Spacer()
                    Button("Dismiss") { interactions.dismiss() }
                        .buttonStyle(OutlineActionButtonStyle(border: XumColor.border, minHeight: 36))
                        .disabled(interactions.sending)
                    Button { Task { await interactions.confirm() } } label: { Label("Send", systemImage: "paperplane") }
                        .buttonStyle(PrimaryActionButtonStyle())
                        .disabled(!interactions.armed || interactions.sending)
                }
            }
            .padding(12)
            .background(XumColor.surfaceSecondary)
            .overlay(alignment: .top) { Divider().overlay(XumColor.border) }
            .task(id: pending.id) {
                try? await Task.sleep(for: ArtifactInteractions.armDelay)
                if !Task.isCancelled { interactions.arm(pending.id) }
            }
        }
    }

    private static func compact(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
}

private struct PDFKitView: UIViewRepresentable {
    let document: PDFDocument
    func makeUIView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.document = document
        return v
    }
    func updateUIView(_ v: PDFView, context: Context) {}
}

/// HTML/SVG artifacts are agent-written, so they render with no network access (every http(s)
/// load is blocked by a content rule, as the desktop's CSP does) and cannot navigate away.
struct SandboxedWebView: UIViewRepresentable {
    let html: String
    /// `window.xum` (ArtifactBridge); nil leaves the page without it.
    var bridge: ArtifactBridge.Host?
    /// The artifact preview's holder: re-adopts the same WKWebView instead of loading a fresh
    /// page, so the inline preview and the full-screen cover keep one page running.
    var box: ArtifactWebViewBox?

    private static let blockNetwork = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}}]"#

    /// SECURITY AUDIT: content rules do not cover WebRTC, whose ICE traffic (STUN/TURN) can reach
    /// any host, so every RTC global is deleted before any artifact script runs, in every frame
    /// (WebKit runs it in a script-made about:blank frame too; ArtifactSandboxTests checks both),
    /// as the desktop artifact bridge does. `frame-src`/`child-src 'none'` matches the desktop's
    /// frame policy as a second layer; CSP policies intersect, so the artifact cannot loosen it.
    static let noWebRTC = """
    (() => { for (const k of Object.getOwnPropertyNames(window)) { if (/^(webkit)?RTC/.test(k)) { try { delete window[k]; } catch (e) {} } } })();
    """
    static let noFramesPolicy = #"<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">"#

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let view = box?.acquire { Self.load(html, delegate: context.coordinator, bridge: bridge) }
            ?? Self.load(html, delegate: context.coordinator, bridge: bridge)
        view.navigationDelegate = context.coordinator
        return view
    }

    /// Builds the locked-down view and loads `html` once the network rule is in place.
    static func load(_ html: String, delegate: WKNavigationDelegate, bridge: ArtifactBridge.Host? = nil) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(WKUserScript(source: noWebRTC, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        if let bridge {
            config.userContentController.addUserScript(WKUserScript(source: ArtifactBridge.script(state: bridge.initialState, theme: bridge.theme),
                                                                    injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController.add(BridgeHandler(bridge), name: ArtifactBridge.handlerName)
        }
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = delegate
        view.isOpaque = false
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "xum-artifact-offline", encodedContentRuleList: blockNetwork) { list, _ in
            // Never load the page without the rule: an error leaves the view empty.
            guard let list else { return }
            config.userContentController.add(list)
            view.loadHTMLString(withPolicy(html), baseURL: nil)
        }
        return view
    }

    /// The policy goes after a doctype, never before it: text ahead of the doctype would put the
    /// page in quirks mode.
    static func withPolicy(_ html: String) -> String {
        let lead = html.prefix(while: \.isWhitespace)
        let rest = html.dropFirst(lead.count)
        guard rest.lowercased().hasPrefix("<!doctype"), let end = rest.firstIndex(of: ">") else { return noFramesPolicy + html }
        return String(rest[...end]) + noFramesPolicy + String(rest[rest.index(after: end)...])
    }

    func updateUIView(_ v: WKWebView, context: Context) {}

    /// SECURITY AUDIT: the handler is reachable from every frame of the page, so only the main
    /// frame's posts count (the desktop accepts only the document it built); every send still
    /// waits for the user's tap (ArtifactInteractions).
    private final class BridgeHandler: NSObject, WKScriptMessageHandler {
        let host: ArtifactBridge.Host
        /// The page can post to the handler directly, past the shim's throttle, so the rate is
        /// enforced here, before any parsing, malformed posts included (the web's frameDocumentChannel).
        private var limiter = ArtifactBridge.RateLimiter()
        init(_ host: ArtifactBridge.Host) { self.host = host }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, limiter.allow(), let parsed = ArtifactBridge.message(message.body) else { return }
            host.onMessage(parsed)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            action.navigationType == .other ? .allow : .cancel
        }
    }
}

/// One WKWebView per artifact page, held across the inline preview and the full-screen cover:
/// the next host re-adopts the held view, so the page never reloads and keeps its state,
/// scroll, sandbox rules and bridge. Only one host owns it at a time.
@MainActor
final class ArtifactWebViewBox {
    private var view: WKWebView?

    /// The held view, re-adopted for the calling host (or built once, through `build`).
    func acquire(build: () -> WKWebView) -> WKWebView {
        if let view {
            view.removeFromSuperview()
            return view
        }
        let view = build()
        self.view = view
        return view
    }
}

// MARK: - Changes

private struct ChangesTab: View {
    let store: WorkspaceInfoStore
    let onOpen: (ChangedFile) -> Void

    var body: some View {
        if !store.changesLoaded {
            ProgressView().frame(maxWidth: .infinity).padding(40)
        } else {
            ReviewBaseBar(store: store)
            if let error = store.preferenceError {
                Label(error, systemImage: "exclamationmark.triangle")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
            }
            if let error = store.changesError {
                EmptyNote(icon: "exclamationmark.triangle", text: error)
            } else if store.changes.isEmpty {
                EmptyNote(icon: "checkmark.circle", text: "No changes against the base branch.")
            } else {
                let added = store.changes.reduce(0) { $0 + $1.added }
                let removed = store.changes.reduce(0) { $0 + $1.removed }
                InfoSection(title: "\(store.changes.count) \(store.changes.count == 1 ? "file" : "files") · +\(added) −\(removed)", trailing: store.changesBase.map { "vs \($0)" }) {
                    ForEach(Array(store.changes.enumerated()), id: \.element.id) { i, f in
                        if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 14) }
                        Button { onOpen(f) } label: { ChangeRow(file: f, notes: store.reviewState.openNotes(for: f.path).count) }.buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

/// The desktop Review panel's base picker and uncommitted filter (ReviewControls.tsx).
private struct ReviewBaseBar: View {
    let store: WorkspaceInfoStore
    @State private var customBase: String?

    var body: some View {
        let base = store.diffBase ?? WorkspaceInfoStore.fallbackBase
        HStack(spacing: 10) {
            Menu {
                ForEach(store.availableBases, id: \.self) { b in
                    Button { Task { await store.setDiffBase(b) } } label: {
                        if b == base { Label(b, systemImage: "checkmark") } else { Text(b) }
                    }
                }
                Button { customBase = base } label: { Label("Other base…", systemImage: "pencil") }
                if store.projectPath != nil, store.projectBase != base {
                    Divider()
                    Button { Task { await store.makeProjectDefault() } } label: { Label("Set as project default", systemImage: "star") }
                }
            } label: {
                HStack(spacing: 4) {
                    Text("Base").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    Text(base).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary).lineLimit(1).truncationMode(.middle)
                    if store.projectBase == base { Image(systemName: "star.fill").font(.system(size: 10)).foregroundStyle(XumColor.contentSecondary) }
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(XumColor.surfaceSecondary, in: Capsule())
            }
            .accessibilityLabel("Diff base \(base)")
            .task { await store.loadBaseSuggestions() }
            Spacer(minLength: 8)
            Toggle("Uncommitted", isOn: Binding(get: { store.includeUncommitted }, set: { on in Task { await store.setIncludeUncommitted(on) } }))
                .toggleStyle(.button)
                .textStyle(.caption)
                .tint(XumColor.highlightSky)
        }
        .padding(.top, 10)
        .alert("Diff base", isPresented: Binding(get: { customBase != nil }, set: { if !$0 { customBase = nil } })) {
            TextField("Branch, tag or commit", text: Binding(get: { customBase ?? "" }, set: { customBase = $0 }))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) {}
            Button("Use") { if let b = customBase { Task { await store.setDiffBase(b) } } }
        }
    }
}

private struct ChangeRow: View {
    let file: ChangedFile
    var notes = 0

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(file.shownName).textStyle(.code, size: 14).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                let dir = file.shownFolder
                if !dir.isEmpty || file.untracked {
                    Text([dir.isEmpty ? nil : dir, file.untracked ? "new" : nil].compactMap { $0 }.joined(separator: " · "))
                        .textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer(minLength: 8)
            if notes > 0 {
                Label("\(notes)", systemImage: "text.bubble").labelStyle(.titleAndIcon).textStyle(.caption, size: 12)
                    .foregroundStyle(XumColor.highlightSky).accessibilityLabel("\(notes) review notes")
            }
            if file.binary {
                Text("binary").textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary)
            } else {
                DiffStatText(additions: file.added, deletions: file.removed)
            }
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 50)
        .contentShape(Rectangle())
    }
}

/// One file's hunks, as the desktop Review panel shows them: tap a line, then another in the same
/// hunk, to select a range and comment on it; a hunk's check marks it read and folds it.
private struct FileDiffView: View {
    let store: WorkspaceInfoStore
    let file: ChangedFile

    @State private var hunks: [ReviewDiffHunk]?
    @State private var error: String?
    @State private var selection: (hunk: String, anchor: Int, end: Int)?
    @State private var draft: String?
    @State private var saveError: String?
    @State private var changeError: String?
    /// Read hunks opened again on this screen.
    @State private var unfolded: Set<String> = []

    private var reviews: ReviewStateStore { store.reviewState }

    var body: some View {
        Group {
            if let error {
                EmptyNote(icon: "exclamationmark.triangle", text: error)
            } else if let hunks {
                ScrollView([.vertical, .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if hunks.isEmpty { Text(file.binary ? "(binary file)" : "(no textual changes)").textStyle(.code, size: 12.5).padding(12) }
                        ForEach(hunks) { hunk in
                            // One lazy item per hunk: rows keyed by their offset alone repeat
                            // across hunks, and the lazy stack then dropped a later hunk's rows.
                            VStack(alignment: .leading, spacing: 0) {
                                let read = reviews.readHunks.contains(hunk.id)
                                header(hunk, read: read)
                                if !read || unfolded.contains(hunk.id) {
                                    let anchored = ReviewDiff.noteAnchors(hunk.lines, notes: reviews.notes(for: file.path))
                                    ForEach(Array(hunk.lines.enumerated()), id: \.offset) { i, line in
                                        row(line, selected: selected(hunk.id, i))
                                            .onTapGesture { tap(hunk.id, i) }
                                        ForEach(anchored[i] ?? []) { note in noteRow(note) }
                                    }
                                }
                            }
                        }
                    }
                    .padding(.vertical, 8)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(XumColor.surfacePrimary)
        .safeAreaInset(edge: .bottom) { if let selection { selectionBar(selection) } }
        .alert("Comment", isPresented: Binding(get: { draft != nil }, set: { if !$0 { draft = nil; saveError = nil } })) {
            TextField("Note for the agent", text: Binding(get: { draft ?? "" }, set: { draft = $0 }), axis: .vertical)
            Button("Cancel", role: .cancel) {}
            Button("Add to message") { addNote() }
        } message: {
            Text(saveError.map { "The note was not saved: \($0)" } ?? "The note goes into your next message with the selected lines.")
        }
        .alert("Change not saved", isPresented: Binding(get: { changeError != nil }, set: { if !$0 { changeError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(changeError ?? "")
        }
        .task {
            do {
                hunks = ReviewDiff.parse(try await store.diff(file), path: file.path)
            } catch { self.error = error.localizedDescription }
        }
    }

    private func selected(_ hunk: String, _ i: Int) -> Bool {
        guard let s = selection, s.hunk == hunk else { return false }
        return (min(s.anchor, s.end)...max(s.anchor, s.end)).contains(i)
    }

    /// The first tap picks a line; a second in the same hunk extends to it; a tap on the only
    /// selected line clears it.
    private func tap(_ hunk: String, _ i: Int) {
        if let s = selection, s.hunk == hunk {
            selection = s.anchor == i && s.end == i ? nil : (hunk, s.anchor, i)
        } else {
            selection = (hunk, i, i)
        }
    }

    private func addNote() {
        guard let s = selection, let note = draft?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty,
              let hunk = hunks?.first(where: { $0.id == s.hunk }) else { return }
        let lines = Array(hunk.lines[min(s.anchor, s.end)...max(s.anchor, s.end)])
        Task {
            if await reviews.add(ReviewNote.data(filePath: file.path, lines: lines, note: note)) {
                saveError = nil
                if selection?.hunk == s.hunk { selection = nil }
            } else {
                // Reopen the form with the typed note, so a dropped connection loses nothing.
                saveError = reviews.error ?? "Unknown error"
                draft = note
            }
        }
    }

    private func header(_ hunk: ReviewDiffHunk, read: Bool) -> some View {
        HStack(spacing: 8) {
            Button { change { await reviews.setRead(hunk.id, !read) } } label: {
                Image(systemName: read ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 15))
                    .foregroundStyle(read ? XumColor.success : XumColor.contentSecondary)
                    .frame(width: 32, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(read ? "Mark hunk unread" : "Mark hunk read")
            Text(hunk.header).textStyle(.code, size: 12.5).foregroundStyle(XumColor.highlightSky).lineLimit(1)
            if read {
                Button(unfolded.contains(hunk.id) ? "Fold" : "Show") {
                    if unfolded.contains(hunk.id) { unfolded.remove(hunk.id) } else { unfolded.insert(hunk.id) }
                }
                .textStyle(.caption, size: 12)
            }
        }
        .padding(.horizontal, 6)
        .frame(minWidth: 600, minHeight: 32, alignment: .leading)
        .background(XumColor.surfaceSecondary)
    }

    private func row(_ line: ReviewDiffLine, selected: Bool) -> some View {
        let add = line.indicator == "+", del = line.indicator == "-"
        return HStack(spacing: 0) {
            Text(line.oldLine.map(String.init) ?? "").frame(width: 34, alignment: .trailing)
            Text(line.newLine.map(String.init) ?? "").frame(width: 34, alignment: .trailing)
            Text(Syntax.highlight(line.raw, path: file.path)).padding(.leading, 8)
        }
        .textStyle(.code, size: 12.5)
        .foregroundStyle(XumColor.contentPrimary)
        .padding(.trailing, 12)
        .frame(minWidth: 600, minHeight: 20, alignment: .leading)
        .background(selected ? XumColor.surfaceSky : add ? XumColor.surfaceGitAdded : del ? XumColor.surfaceGitDeleted : Color.clear)
        .contentShape(Rectangle())
    }

    private func change(_ write: @escaping () async -> Bool) {
        Task { if await !write() { changeError = reviews.error ?? "Unknown error" } }
    }

    private func noteRow(_ note: ReviewNote) -> some View {
        // Stacked so the status stays on screen: the rows are wider than the phone and scroll sideways.
        VStack(alignment: .leading, spacing: 0) {
            ReviewNoteChip(data: note.data, maxWidth: 300)
            Menu {
                switch note.status {
                case .attached:
                    Button { change { await reviews.setStatus([note.id], .pending) } } label: { Label("Detach from message", systemImage: "arrow.uturn.left") }
                    Button { change { await reviews.setStatus([note.id], .checked) } } label: { Label("Mark as done", systemImage: "checkmark") }
                case .pending:
                    Button { change { await reviews.setStatus([note.id], .attached) } } label: { Label("Attach to message", systemImage: "paperclip") }
                    Button { change { await reviews.setStatus([note.id], .checked) } } label: { Label("Mark as done", systemImage: "checkmark") }
                case .checked:
                    Button { change { await reviews.setStatus([note.id], .pending) } } label: { Label("Mark as not done", systemImage: "arrow.uturn.left") }
                }
                Button(role: .destructive) { change { await reviews.delete(note.id) } } label: { Label("Delete", systemImage: "trash") }
            } label: {
                Text(note.status == .attached ? "In message" : note.status == .checked ? "Done" : "Not attached")
                    .textStyle(.caption, size: 12)
                    .foregroundStyle(note.status == .attached ? XumColor.highlightSky : note.status == .checked ? XumColor.success : XumColor.contentSecondary)
                    .frame(minHeight: 32)
            }
        }
        .padding(.leading, 12)
        .padding(.vertical, 4)
    }

    private func selectionBar(_ s: (hunk: String, anchor: Int, end: Int)) -> some View {
        let count = abs(s.end - s.anchor) + 1
        return HStack(spacing: 10) {
            Text(count == 1 ? "1 line" : "\(count) lines").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
            Spacer()
            Button("Clear") { selection = nil }.buttonStyle(OutlineActionButtonStyle(border: XumColor.border, minHeight: 36))
            Button { draft = "" } label: { Label("Comment", systemImage: "text.bubble") }.buttonStyle(PrimaryActionButtonStyle())
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(XumColor.surfacePrimary)
    }
}

// MARK: - Branch picker

/// The web BranchSelector as a pushed page: a search field, expandable remotes and a tap-to-checkout
/// list running the same git commands through `workspace/executeBash`. Outside a git repo it shows
/// plain text only. A failed checkout keeps the page open with git's own error; a success closes it
/// (the web closes the popover) with the branch row already showing the new branch.
private struct BranchPickerView: View {
    let store: WorkspaceInfoStore
    let workspaceName: String
    var onDone: () -> Void

    @State private var search = ""
    @State private var expanded: Set<String> = []

    private var needle: String { search.lowercased() }
    /// One match rule for headers and rows: an empty search matches every branch.
    private var branchMatches: (String) -> Bool { WorkspaceInfoStore.matchesBranchFilter(needle) }
    private var filteredLocals: [String] { store.localBranches.filter(branchMatches) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            searchField
            if store.branchIsGit == false {
                EmptyNote(icon: "arrow.triangle.branch", text: "\(workspaceName) is not a git repository.")
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        remotesSection
                        localSection
                        if let error = store.checkoutError {
                            Text(error)
                                .textStyle(.caption)
                                .foregroundStyle(XumColor.destructive)
                        }
                    }
                    .padding(.bottom, 24)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(XumColor.surfacePrimary)
        .task { await store.openBranchPicker() }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14))
                .foregroundStyle(XumColor.contentSecondary)
            TextField("Search branches", text: $search)
                .font(XumTextStyle.code.font(size: 14))
                .foregroundStyle(XumColor.contentPrimary)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
            if store.branchesLoading || store.isSwitchingBranch {
                ProgressView().controlSize(.small)
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .card(radius: 12)
    }

    /// Remotes as expandable groups, their branch lists lazy-loaded the web's way; fetched remotes
    /// with no match for the search hide themselves.
    @ViewBuilder private var remotesSection: some View {
        ForEach(store.remotes, id: \.self) { remote in
            let fetched = store.remotesFetched(remote)
            let matches = (store.remoteBranches[remote] ?? []).filter(branchMatches)
            if !fetched || !matches.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        toggle(remote)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .rotationEffect(.degrees(expanded.contains(remote) ? 90 : 0))
                            Image(systemName: "globe").font(.system(size: 13))
                            Text(remote).font(XumTextStyle.code.font(size: 13))
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(XumColor.contentPrimary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 40)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if expanded.contains(remote) {
                        Group {
                            if store.remoteBranches[remote] == nil {
                                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 8)
                            } else if matches.isEmpty {
                                Text("No branches").textStyle(.caption).foregroundStyle(XumColor.contentSecondary).padding(.leading, 24)
                            } else {
                                ForEach(matches, id: \.self) { ref in
                                    branchRow(shortName(ref, in: remote), checked: WorkspaceInfoStore.shortRemoteBranch(ref) == store.branch) {
                                        checkout(ref, isRemote: true)
                                    }
                                }
                                if store.remoteTruncated[remote] == true && needle.isEmpty {
                                    moreNote
                                }
                            }
                        }
                        .padding(.leading, 16)
                    }
                }
            }
        }
    }

    @ViewBuilder private var localSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            if store.branchesLoading && store.localBranches.count <= 1 {
                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 12)
            } else if let error = store.branchError, store.localBranches.isEmpty {
                // A probe that cannot tell is not an empty repository: say why instead.
                Text(error)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.destructive)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            } else if filteredLocals.isEmpty {
                Text("No matching branches")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            } else {
                ForEach(filteredLocals, id: \.self) { name in
                    branchRow(name, checked: name == store.branch) { checkout(name, isRemote: false) }
                }
                if store.localBranchesTruncated && needle.isEmpty { moreNote }
            }
        }
    }

    private var moreNote: some View {
        Text("+more branches (use search)")
            .textStyle(.caption)
            .italic()
            .foregroundStyle(XumColor.contentSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
    }

    private func branchRow(_ name: String, checked: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(XumColor.contentPrimary)
                    .opacity(checked ? 1 : 0)
                    .frame(width: 14)
                Text(name)
                    .font(XumTextStyle.code.font(size: 13))
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(store.isSwitchingBranch)
        .accessibilityLabel(checked ? "\(name), current branch" : name)
    }

    /// A remote row shows the web's display name (`<branch>` for `origin/<branch>`).
    private func shortName(_ ref: String, in remote: String) -> String {
        ref.hasPrefix("\(remote)/") ? String(ref.dropFirst(remote.count + 1)) : ref
    }

    private func toggle(_ remote: String) {
        if expanded.contains(remote) {
            expanded.remove(remote)
        } else {
            expanded.insert(remote)
            Task { await store.loadRemoteBranches(remote) }
        }
    }

    private func checkout(_ row: String, isRemote: Bool) {
        Task {
            await store.checkoutBranch(row, isRemote: isRemote)
            if store.checkoutError == nil { onDone() }
        }
    }
}
