import GameController
import SwiftUI

/// Workspaces tab root (W1): Pinned, one section per project and `Chats` last, a pinned filter
/// under the toolbar, the shared row actions, an Archived row at the foot, pull to refresh.
struct WorkspacesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.inSidebar) private var sidebar
    @State private var filter: WorkspaceFilter = .all
    @State private var editingPins: [Workspace]?
    @State private var filterWidth: CGFloat = .infinity
    @State private var hasHardwareKeyboard = false

    var body: some View {
        Group {
            if let editingPins, let list = model.list {
                PinnedChatEditor(list: list, pins: editingPins, sidebar: sidebar) { self.editingPins = nil }
            } else {
                workspaces
            }
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .onChange(of: model.list.map(ObjectIdentifier.init)) { editingPins = nil }
    }

    private var workspaces: some View {
        Group {
            if let list = model.list {
                if list.loaded {
                    if list.listSections.isEmpty { emptyView } else { listView(list) }
                } else if let coder = coderStatus {
                    CoderStatusPanel(server: coder.server, status: coder.status, card: false)
                } else if let server = unauthorizedServer {
                    EmptyStateView(
                        "Sign in to \(server.name)",
                        systemImage: "key",
                        description: "The server needs its token, or a GitHub sign-in when it offers one."
                    ) {
                        Button("Sign In") { model.sheet = .signIn(serverID: server.id) }.primaryActionStyle(controlSize: .large)
                        Button("Switch Server") { model.sheet = .servers }.secondaryActionStyle(controlSize: .large)
                    }
                } else if let err = list.error {
                    EmptyStateView("Can't reach \(model.servers.current?.name ?? "server")", systemImage: "wifi.exclamationmark", description: err) {
                        Button("Try Again") { Task { await list.refresh() } }.primaryActionStyle(controlSize: .large)
                        Button("Switch Server") { model.sheet = .servers }.secondaryActionStyle(controlSize: .large)
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                EmptyStateView("No server", systemImage: "server.rack")
            }
        }
        .navigationTitle("Workspaces")
        .listTabTitle()
        .toolbar { ListToolbar() }
    }

    /// The current server answered 401: its token or session is missing or no longer valid.
    private var unauthorizedServer: ServerRecord? {
        model.servers.current.flatMap { model.servers.currentStatus?.signInReason != nil ? $0 : nil }
    }

    /// The current server is reached through Coder, and Coder answered instead of the server.
    private var coderStatus: (server: ServerRecord, status: ServerStatus)? {
        guard let server = model.servers.current, let status = model.servers.currentStatus,
              CoderStatusPanel.shows(status) else { return nil }
        return (server, status)
    }

    private var emptyView: some View {
        EmptyStateView("No workspaces", systemImage: "square.stack.3d.up", description: "Start a new chat to create one.") {
            Button("New Chat") { model.sheet = .newChat(projectPath: nil) }
                .primaryActionStyle(controlSize: .large)
                .disabled(model.currentOffline)
            Button("Projects") { model.sheet = .projects }
                .secondaryActionStyle(controlSize: .large)
        }
    }

    /// Cards above the rows: sign-in needed, a failed refresh, and the Offline card.
    @ViewBuilder private func statusBanner(_ list: WorkspaceListStore) -> some View {
        if let coder = coderStatus {
            CoderStatusPanel(server: coder.server, status: coder.status)
        } else if let offline {
            OfflineCard(server: offline.server, since: offline.since, plainHTTPOnly: offline.plainHTTPOnly)
        } else if let server = unauthorizedServer {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "key")
                    .foregroundStyle(XumColor.warning)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(server.name) needs you to sign in again.")
                        .textStyle(.rowTitle)
                        .foregroundStyle(XumColor.contentPrimary)
                    Button("Sign In") { model.sheet = .signIn(serverID: server.id) }
                        .buttonStyle(.plain)
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentLink)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(12)
            .card(stroke: XumColor.borderWarning)
        } else if let err = list.error {
            ErrorAlertBox(message: err) {
                Button("Retry") { Task { await list.refresh() } }
                    .buttonStyle(.plain)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentLink)
            }
        }
    }

    private var hasBanner: Bool { coderStatus != nil || offline != nil || unauthorizedServer != nil || model.list?.error != nil }

    /// S5 (docs/01 §7.7): the current server went Offline with the list loaded. The rows stay,
    /// dimmed, under the Offline card; the navigation title and the filter keep full contrast.
    private var offline: (server: ServerRecord, since: Date, plainHTTPOnly: URL?)? {
        guard model.list?.loaded == true, let server = model.servers.current,
              case .offline(let since, let plain)? = model.servers.currentStatus else { return nil }
        return (server, since, plain)
    }

    private func listView(_ list: WorkspaceListStore) -> some View {
        let sections = filteredSections(list)
        return List {
            if hasBanner {
                Section {
                    statusBanner(list)
                        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                        .listRowBackground(Color.clear)
                }
            }
            if filter == .active {
                // List sections cannot nest: the Active filter's top-level sections are Running,
                // Watching and Scheduled; inside each, pinned rows first, then the rest in the All
                // list's order, each row wearing its project like the flat list does.
                ForEach(ActiveSection.allCases) { kind in
                    let rows = list.activeRows(kind)
                    if !rows.isEmpty {
                        Section {
                            rootRows(rows, list: list)
                        } header: {
                            SectionLabel("\(kind.title) · \(rows.count)")
                                .accessibilityAddTraits(.isHeader)
                        }
                    }
                }
            } else {
                ForEach(sections) { section in
                    Section {
                        rootRows(list.visibleItems(section), list: list)
                        ForEach(list.tierHeaders(section)) { header in
                            AgeTierRow(header: header, sidebar: sidebar) {
                                list.toggleExpanded(WorkspaceListStore.tierKey(section.id, header.tier.index), showing: header.open)
                            }
                            .opacity(offline == nil ? 1 : 0.5)
                            if header.open {
                                ForEach(header.tier.items) { w in rootRow(w, list: list) }
                            }
                        }
                    } header: {
                        sectionHeader(section, first: section.id == sections.first?.id, list: list)
                    }
                }
                if filter == .all {
                    Section {
                        footRow("Projects", systemImage: "folder", sheet: .projects)
                        footRow("Archived", systemImage: "archivebox", sheet: .archived)
                    }
                }
            }
        }
        .animation(.easeInOut(duration: 0.2), value: offline == nil)
        .modifier(SidebarAwareListStyle(sidebar: sidebar))
        .scrollContentBackground(.hidden)
        // The filter is a bar under the navigation bar: it stays while rows scroll under it, and
        // the system's scroll edge effect keeps them from drawing over it.
        .safeAreaBar(edge: .top) { filterBar(list) }
        .overlay {
            if sections.isEmpty, filter != .all {
                ContentUnavailableView {
                    Label(filter.emptyText, systemImage: filter == .active ? "circle.dashed" : "checkmark.circle")
                } actions: {
                    Button("Show All") { filter = .all }
                }
            }
        }
        .refreshable { await list.refresh() }
        .background {
            if sidebar {
                WorkspaceShortcuts(order: { visibleWorkspaceOrder(list, sections: sections) },
                                   editChatOrder: { editOpenChatOrder(list, sections: sections) })
            }
        }
    }

    /// The workspace rows the list draws now, in order: the sections and tiers the user opened,
    /// each root followed by its expanded tree's workspace rows.
    private func visibleWorkspaceOrder(_ list: WorkspaceListStore, sections: [WorkspaceSection]) -> [String] {
        var ids: [String] = []
        if filter == .active {
            for kind in ActiveSection.allCases { appendTree(list, into: &ids, roots: list.activeRows(kind)) }
        } else {
            for section in sections where list.isSectionExpanded(section.id) {
                appendTree(list, into: &ids, roots: list.visibleItems(section))
                for header in list.tierHeaders(section) where header.open { appendTree(list, into: &ids, roots: header.tier.items) }
            }
        }
        return ids
    }

    private func appendTree(_ list: WorkspaceListStore, into ids: inout [String], roots: [Workspace]) {
        for w in roots {
            ids.append(w.id)
            if list.isExpanded(w.id) == true {
                for row in list.treeRows(w.id) {
                    if case .workspace(let child) = row.content { ids.append(child.id) }
                }
            }
        }
    }

    private func footRow(_ title: String, systemImage: String, sheet: AppSheet) -> some View {
        Button { model.sheet = sheet } label: {
            HStack {
                Label(title, systemImage: systemImage)
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.contentPrimary)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(XumColor.contentSecondary)
            }
            .contentShape(Rectangle())
        }
        .hoverEffect(.highlight)
        .surfaceListRow(minHeight: 48)
        .opacity(offline == nil ? 1 : 0.5)
    }

    private func rootRows(_ rows: [Workspace], list: WorkspaceListStore) -> some View {
        // Only the visible pins in this section move. Hidden pins keep their server slots.
        let pins = rows.filter(\.isPinned)
        return ForEach(rows) { w in
            rootRow(w, list: list, editChatOrder: w.isPinned && pins.count > 1 ? { editOrder(of: pins) } : nil)
        }
    }

    private func editOrder(of pins: [Workspace]) {
        // Keep the implicitly selected first iPad chat open even if its pin moves.
        if sidebar { model.selectedWorkspaceId = model.shownWorkspaceId }
        editingPins = pins
    }

    /// The shortcut's version of the row menu's "Edit chat order", for the open chat's row.
    private func editOpenChatOrder(_ list: WorkspaceListStore, sections: [WorkspaceSection]) {
        let groups = filter == .active
            ? ActiveSection.allCases.map { list.activeRows($0) }
            : sections.filter { list.isSectionExpanded($0.id) }.map { list.visibleItems($0) }
        let pins = groups.map { $0.filter(\.isPinned) }.first { $0.contains { $0.id == model.shownWorkspaceId } }
        if let pins, pins.count > 1 { editOrder(of: pins) }
    }

    @ViewBuilder private func rootRow(_ w: Workspace, list: WorkspaceListStore, editChatOrder: (() -> Void)? = nil) -> some View {
        let expanded = list.isExpanded(w.id)
        WorkspaceListRow(workspace: w, state: list.rowState(w.id), sidebar: sidebar, dimmed: offline != nil,
                         disclosure: expanded.map { e in (e, { list.toggleExpanded(w.id, showing: e) }) },
                         badge: rowBadge(w, list: list), editChatOrder: editChatOrder)
        if expanded == true {
            let rows = list.treeRows(w.id)
            ForEach(rows) { row in
                treeRow(row, list: list, endsTree: row.id == rows.last?.id)
            }
        }
    }

    /// Tapping a header collapses or expands its section (the web sidebar's project toggle).
    private func sectionHeader(_ section: WorkspaceSection, first: Bool, list: WorkspaceListStore) -> some View {
        let open = list.isSectionExpanded(section.id)
        return Button {
            withAnimation(.easeInOut(duration: 0.2)) { list.toggleExpanded(WorkspaceListStore.sectionKey(section.id), showing: open) }
        } label: {
            HStack(spacing: XumMetrics.space4) {
                sectionLabel(section, first: first)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .foregroundStyle(XumColor.contentSecondary)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(section.title), \(section.allItems.count)")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityAddTraits(.isHeader)
    }

    /// The first header ends "As of <relative>" while offline: the rows are what the server last sent.
    @ViewBuilder private func sectionLabel(_ section: WorkspaceSection, first: Bool) -> some View {
        let base = "\(section.title) · \(section.allItems.count)"
        if first, let offline {
            // Ticks with the Offline card's "Last answered" line so the two never disagree.
            TimelineView(.periodic(from: .now, by: 1)) { context in
                SectionLabel("\(base) · As of \(RelativeTime.ago(offline.server.lastConnectedAt ?? offline.since, now: context.date))")
            }
        } else {
            SectionLabel(base)
        }
    }

    private func filterBar(_ list: WorkspaceListStore) -> some View {
        VStack(spacing: XumMetrics.space8) {
            if sidebar { searchField.dynamicTypeSize(...DynamicTypeSize.xxxLarge) }
            // Equal segments need the widest label three times over, which a 290 pt sidebar does not
            // have: there the labels drop to their short form and VoiceOver still reads the full one.
            // (ViewThatFits picks the short form on a phone too, where the full one fits.)
            filterPicker(list, short: filterWidth < 360)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { filterWidth = $0 }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var searchField: some View {
        Button {
            model.tab = .search
        } label: {
            HStack(spacing: XumMetrics.space8) {
                Image(systemName: "magnifyingglass")
                Text("Search workspaces")
                Spacer(minLength: 0)
                if hasHardwareKeyboard { Text("⌘K").textStyle(.caption) }
            }
            .foregroundStyle(XumColor.contentSecondary)
            .inputFieldChrome()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Search workspaces")
        .keyboardShortcut("k", modifiers: .command)
        .onAppear { hasHardwareKeyboard = GCKeyboard.coalesced != nil }
        .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidConnect)) { _ in hasHardwareKeyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidDisconnect)) { _ in hasHardwareKeyboard = false }
    }

    private func filterPicker(_ list: WorkspaceListStore, short: Bool) -> some View {
        Picker("Filter", selection: $filter) {
            ForEach(WorkspaceFilter.allCases, id: \.self) { f in
                let full = f.label(active: list.summary.active, waiting: list.summary.waiting)
                Text(short ? f.shortLabel(active: list.summary.active, waiting: list.summary.waiting) : full)
                    .accessibilityLabel(full)
                    .tag(f)
            }
        }
        .pickerStyle(.segmented)
        .accessibilityLabel("Filter")
    }

    /// A sub-agent or task group under a root (the web sidebar's tree, `WorkspaceTree`).
    @ViewBuilder private func treeRow(_ row: WorkspaceTreeRow, list: WorkspaceListStore, endsTree: Bool) -> some View {
        let disclosure = row.isExpanded.map { e in (e, { list.toggleExpanded(row.id, showing: e) }) }
        switch row.content {
        case .workspace(let w):
            WorkspaceListRow(workspace: w, state: list.rowState(w.id), sidebar: sidebar, dimmed: offline != nil,
                             disclosure: disclosure, tree: row, endsTree: endsTree)
        case .group(let g):
            TaskGroupRow(group: g, row: row, sidebar: sidebar, endsTree: endsTree, isExpanded: row.isExpanded) {
                if let e = row.isExpanded { list.toggleExpanded(row.id, showing: e) }
            }
            .opacity(offline == nil ? 1 : 0.5)
        }
    }

    /// "All" reads no live dictionary, so an activity event does not re-render the list.
    private func filteredSections(_ list: WorkspaceListStore) -> [WorkspaceSection] {
        guard filter != .all else { return list.listSections }
        return list.listSections.compactMap { section in
            // A filtered list is short: it shows every match, older ones included, without tiers.
            let matches = section.filterItems.filter { filter.matches($0, activeSection: list.activeSection, attention: list.attention) }
            let items = WorkspaceTree.withoutDrawnMatches(matches) { rootId in
                list.isExpanded(rootId) == true ? list.treeRows(rootId).map(\.id) : []
            }
            guard !items.isEmpty else { return nil }
            return WorkspaceSection(id: section.id, title: section.title, projectPath: section.projectPath, items: items)
        }
    }

    /// The Active filter's rows show their project like the flat list does, whatever the grouping.
    private func rowBadge(_ w: Workspace, list: WorkspaceListStore) -> ProjectBadge? {
        filter == .active ? list.activeBadge(w) : list.badge(w)
    }
}

/// Keep the drag order local until Done. Metadata events must not move rows under a grab handle.
private struct PinnedChatEditor: View {
    @Environment(AppModel.self) private var model
    let list: WorkspaceListStore
    let pins: [Workspace]
    let sidebar: Bool
    let done: () -> Void
    @State private var draft: [Workspace]?
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        let rows = draft ?? pins
        List {
            ForEach(rows) { w in
                let state = list.rowState(w.id)
                let selected = sidebar && model.shownWorkspaceId == w.id
                WorkspaceRow(workspace: w, activity: state.activity, attention: state.attention,
                             selected: selected, diff: state.diff, delegated: state.delegated,
                             sidebar: sidebar, unread: !selected && state.unread, badge: list.badge(w))
                    .modifier(WorkspaceRow.Chrome(sidebar: sidebar, selected: selected, minHeight: 62))
            }
            .onMove { from, to in
                var next = rows
                next.move(fromOffsets: from, toOffset: to)
                draft = next
            }
        }
        .environment(\.editMode, .constant(.active))
        .modifier(SidebarAwareListStyle(sidebar: sidebar))
        .scrollContentBackground(.hidden)
        .contentMargins(.top, sidebar ? 0 : 12, for: .scrollContent)
        .disabled(saving)
        .navigationTitle("Edit chat order")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Done", systemImage: "checkmark", action: finish)
                    .labelStyle(.iconOnly)
                    .keyboardShortcut("e", modifiers: [.command, .option, .shift])
                    .disabled(saving)
            }
        }
        .alert("Could not save chat order", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("Retry", action: finish)
            Button("Discard changes", role: .cancel, action: done)
        } message: { Text(error ?? "") }
    }

    private func finish() {
        guard !saving else { return }
        guard let ids = draft?.map(\.id), ids != pins.map(\.id) else { return done() }
        saving = true
        Task {
            defer { saving = false }
            do {
                try await list.reorderPinned(ids)
                if model.list === list { done() }
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// A list row that observes only its own `WorkspaceRowState`.
private struct WorkspaceListRow: View {
    @Environment(AppModel.self) private var model
    let workspace: Workspace
    let state: WorkspaceRowState
    let sidebar: Bool
    let dimmed: Bool
    /// The chevron's state and action, for a row with children.
    var disclosure: (expanded: Bool, toggle: () -> Void)?
    /// Set for a row under a root: its depth and tree lines.
    var tree: WorkspaceTreeRow?
    /// The last row under its root draws the separator under the tree.
    var endsTree = false
    /// The flat list's project avatar.
    var badge: ProjectBadge?
    var editChatOrder: (() -> Void)?

    var body: some View {
        let w = workspace
        let selected = sidebar && model.shownWorkspaceId == w.id
        let unread = !selected && state.unread
        let rowView = WorkspaceRow(
            workspace: w,
            activity: state.activity,
            attention: state.attention,
            selected: selected,
            diff: state.diff,
            delegated: state.delegated,
            sidebar: sidebar,
            unread: unread,
            disclosure: disclosure,
            compact: tree != nil,
            badge: badge,
            hiddenSubAgents: state.hiddenSubAgents
        )
        Button { model.open(w.id) } label: {
            HStack(spacing: 2) {
                if let tree { TreeLines(row: tree, bleed: sidebar ? 0 : 10) }
                rowView
            }
        }
            .accessibilityLabel(rowView.accessibilityText)
            .modifier(WorkspaceRow.Chrome(sidebar: sidebar, selected: selected, minHeight: tree != nil ? 48 : w.isScratch ? 52 : 62))
            .hoverEffect(.automatic)
            .modifier(TreeSeparator(inTree: tree != nil, hasChildren: tree == nil && disclosure?.expanded == true, endsTree: endsTree))
            .workspaceSwipeActions(w, unread: selected ? nil : unread)
            .contextMenu {
                WorkspaceActionItems(workspace: w, groups: WorkspaceAction.groups(w, unread: selected ? nil : unread,
                    runtimeStatus: model.list?.runtimeStatuses[w.id]), editChatOrder: editChatOrder)
            }
            .opacity(dimmed ? 0.5 : 1)
    }
}

/// Inset grouped on iPhone; plain rows in the regular-width sidebar.
struct SidebarAwareListStyle: ViewModifier {
    let sidebar: Bool
    func body(content: Content) -> some View {
        if sidebar {
            content.listStyle(.plain).contentMargins(.top, 0, for: .scrollContent)
        } else {
            content.listStyle(.insetGrouped)
        }
    }
}

extension StatusAppearance {
    static let running = StatusAppearance(label: "Running", glyph: .spinner, color: XumColor.contentLink)
    static let watching = StatusAppearance(label: "Watching", glyph: .pulse, color: XumColor.backgrounded)
    static let heartbeat = StatusAppearance(label: "Heartbeat on", glyph: .symbol("waveform.path.ecg"),
                                            color: XumColor.contentSecondary)

    /// The list's status marks (docs/03 §1): spinner running, question mark waiting on you,
    /// triangle stopped with an error, blue pulse watching (an armed bash monitor will wake it),
    /// pulse line for a heartbeat, check done, hollow circle idle, speech bubble for chats.
    static func listMark(streaming: Bool, attention: Attention?, watching: Bool = false, heartbeat: Bool = false,
                         done: Bool, scratch: Bool) -> StatusAppearance {
        if streaming { return .running }
        if let attention {
            return attention.isWaiting
                ? StatusAppearance(label: "Waiting on you", glyph: .symbol("questionmark.circle"), color: XumColor.warning)
                : StatusAppearance(label: "Error", glyph: .symbol("exclamationmark.triangle"), color: XumColor.destructive)
        }
        // AgentListItem getVisualState: live but parked, so it reads apart from both.
        if watching { return .watching }
        // The web shows its heartbeat icon only on a row with no other state.
        if heartbeat { return .heartbeat }
        if done { return StatusAppearance(label: "Done", glyph: .symbol("checkmark"), color: XumColor.contentSecondary) }
        return scratch
            ? StatusAppearance(label: "Chat", glyph: .symbol("bubble.left"), color: XumColor.contentSecondary)
            : StatusAppearance(label: "Idle", glyph: .symbol("circle"), color: XumColor.contentSecondary)
    }
}

/// One workspace row: the status mark, the title, line 2 (runtime prefix, status, sub-agents),
/// and a trailing column with the relative time over the unread dot or the diff stat.
struct WorkspaceRow: View {
    @Environment(\.compactSidebar) private var compactSidebar
    let workspace: Workspace
    let activity: WorkspaceActivity?
    let attention: Attention?
    let selected: Bool
    var diff: (added: Int, removed: Int)?
    var delegated = DelegatedActivity()
    var sidebar = false
    /// The web's unread state: activity since this iPhone last showed the chat.
    var unread = false
    /// The chevron of a row with sub-agents or tasks (Coder iOS ChatRowView's expand button).
    var disclosure: (expanded: Bool, toggle: () -> Void)?
    /// A row under a root: a smaller mark, no time or runtime prefix.
    var compact = false
    /// The flat list's project avatar, which takes the mark's place and wears it in its corner.
    var badge: ProjectBadge?
    /// What the row's hidden sub-agents do (`ui.sidebarHideSubAgents`).
    var hiddenSubAgents: String?

    private var mark: StatusAppearance {
        StatusAppearance.listMark(
            streaming: WorkspaceActivity.isRowActive(activity, delegated: delegated),
            attention: attention,
            watching: (activity?.activeBashMonitorCount ?? 0) > 0 || (activity?.activeBashExitWakeCount ?? 0) > 0,
            heartbeat: workspace.heartbeatEnabled,
            done: ["\u{2705}", "\u{2713}", "\u{2714}\u{FE0F}"].contains(activity?.statusLine?.emoji ?? ""),
            scratch: workspace.isScratch
        )
    }

    private var time: String { RelativeTime.short(activity?.recency ?? workspace.createdAt) }

    /// AgentListItem's pin mark; the flat list's avatar rows show pinning by their section instead.
    var showsPin: Bool { workspace.isPinned && badge == nil && !compact }

    /// "<title>, <status>, <project>, <time>" (docs/03 §1).
    var accessibilityText: String {
        var parts = [workspace.displayName, mark.label, badge?.name ?? (workspace.isScratch ? "Chats" : workspace.projectName), time]
        if showsPin { parts.append("Pinned") }
        if unread { parts.append("Unread") }
        return parts.filter { !$0.isEmpty }.joined(separator: ", ")
    }

    var body: some View {
        HStack(spacing: compact ? XumMetrics.space8 : XumMetrics.space12) {
            if let badge {
                ProjectAvatar(badge: badge, mark: mark, pinned: workspace.isPinned)
            } else {
                StatusGlyph(appearance: mark, size: compact ? 16 : XumMetrics.statusGlyph)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(workspace.displayName)
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                if let line = secondLine { line.textStyle(.caption).lineLimit(1) }
            }
            Spacer(minLength: 8)
            if compact {
                if unread { StatusDot(color: XumColor.contentLink, size: 9).accessibilityLabel("Unread") }
            } else {
                VStack(alignment: .trailing, spacing: 5) {
                    HStack(spacing: XumMetrics.space4) {
                        if showsPin {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 10, weight: .semibold))
                                .accessibilityHidden(true)
                        }
                        Text(time)
                            .textStyle(.caption)
                            .monospacedDigit()
                    }
                    .foregroundStyle(XumColor.contentSecondary)
                    if sidebar && !compactSidebar {
                        HStack(spacing: XumMetrics.space4) {
                            secondLineMark
                            if let disclosure {
                                DisclosureChevron(expanded: disclosure.expanded, action: disclosure.toggle, inline: true)
                            }
                        }
                    } else {
                        secondLineMark
                    }
                }
            }
            if let disclosure, !sidebar || compactSidebar || compact { DisclosureChevron(expanded: disclosure.expanded, action: disclosure.toggle) }
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder private var secondLineMark: some View {
        if unread {
            StatusDot(color: XumColor.contentLink, size: 9).accessibilityLabel("Unread")
        } else if let diff, diff.added + diff.removed > 0 {
            DiffStatText(additions: diff.added, deletions: diff.removed)
        }
    }

    struct Chrome: ViewModifier {
        let sidebar: Bool
        let selected: Bool
        let minHeight: CGFloat

        func body(content: Content) -> some View {
            if sidebar {
                let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
                content
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    // The preview alone can cover the padding while the trackpad still misses it.
                    .contentShape([.interaction, .hoverEffect], shape)
                    .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
                    .listRowSeparator(.hidden)
                    .listRowBackground(
                        shape
                            // The web marks the current chat with `surface-quaternary` at 50%.
                            .fill(selected ? XumColor.surfaceQuaternary.opacity(0.5) : .clear)
                            .padding(.horizontal, 8)
                    )
            } else {
                content.surfaceListRow(minHeight: minHeight)
            }
        }
    }

    /// The waiting or error text in its status color; otherwise the server's status message.
    private var secondLine: Text? {
        var parts: [Text] = []
        if !compact, let runtimePrefix { parts.append(Text(runtimePrefix).foregroundStyle(XumColor.contentLink)) }
        switch attention {
        case .error(let m)?: parts.append(Text("Stopped: \(m)").foregroundStyle(XumColor.destructive))
        case let a?: parts.append(Text(a.line).foregroundStyle(XumColor.warning))
        case nil:
            // AgentListItem: the hidden sub-agents' summary outranks the row's own status.
            if let hiddenSubAgents {
                parts.append(Text(hiddenSubAgents).foregroundStyle(XumColor.contentSecondary))
            } else if let m = activity?.statusLine?.message, !m.isEmpty {
                parts.append(Text(m).foregroundStyle(XumColor.contentSecondary))
            } else if let m = activityText {
                parts.append(Text(m).foregroundStyle(XumColor.contentSecondary))
            }
        }
        guard var line = parts.first else { return nil }
        let separator = Text(" · ").foregroundStyle(XumColor.contentSecondary)
        for p in parts.dropFirst() { line = Text("\(line)\(separator)\(p)") }
        return line
    }

    /// AgentListItem.tsx: with no status of its own, a row says what keeps it busy: its workflow
    /// runs, then an armed background bash monitor, then a background bash whose exit wakes it,
    /// then its working sub-agents.
    private var activityText: String? {
        let runs = activity?.activeWorkflowRunIds.count ?? 0, monitors = activity?.activeBashMonitorCount ?? 0
        let exitWakes = activity?.activeBashExitWakeCount ?? 0
        if activity?.streaming != true {
            if runs > 0 { return runs == 1 ? "Workflow running" : "\(runs) workflows running" }
            if monitors > 0 { return monitors == 1 ? "Watching background bash" : "Watching \(monitors) background bashes" }
            if exitWakes > 0 { return exitWakes == 1 ? "Waiting on background bash" : "Waiting on \(exitWakes) background bashes" }
        }
        return delegated.text
    }

    /// A Coder workspace is `ssh` with a `coder` object (runtime.ts), so test for that first.
    private var runtimePrefix: String? {
        if workspace.runtime == .ssh, let c = workspace.raw["runtimeConfig"]?["coder"], !c.isNull { return "coder" }
        switch workspace.runtime {
        case .ssh: return "ssh"
        case .docker: return "docker"
        case .coder: return "coder"
        default: return nil
        }
    }
}

/// Hidden shortcut buttons for the list. They stay out of its rows: SwiftUI fires every
/// default-style Button in a List row when the row is clicked.
private struct WorkspaceShortcuts: View {
    @Environment(AppModel.self) private var model
    let order: () -> [String]
    let editChatOrder: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button("Previous workspace") { openNeighbor(step: -1) }
                .keyboardShortcut(.upArrow, modifiers: [.option, .command])
            Button("Next workspace") { openNeighbor(step: 1) }
                .keyboardShortcut(.downArrow, modifiers: [.option, .command])
            Button("Edit chat order", action: editChatOrder)
                .keyboardShortcut("e", modifiers: [.command, .option, .shift])
        }
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    private func openNeighbor(step: Int) {
        if let id = WorkspaceListStore.neighbor(of: model.shownWorkspaceId, in: order(), step: step) { model.open(id) }
    }
}
