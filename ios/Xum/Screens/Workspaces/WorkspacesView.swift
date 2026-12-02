import SwiftUI

/// Workspaces tab root: one section per project (plus `Chats` for scratch chats), a filter and
/// New chat capsule, swipe-to-archive and pull to refresh.
struct WorkspacesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.inSidebar) private var sidebar
    @State private var filter: WorkspaceFilter = .all
    /// An archive the server held back because it would lose untracked files (`confirm-lossy-untracked-files`).
    @State private var lossyArchive: (workspace: Workspace, confirmation: JSONValue)?

    var body: some View {
        Group {
            if let list = model.list {
                if list.loaded {
                    Group {
                        if list.sections.isEmpty { emptyView } else { listView(list) }
                    }
                    // A later refresh or archive failure keeps the loaded rows and says so.
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if let server = unauthorizedServer {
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
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .background(XumColor.surfacePrimary)
                        } else if let err = list.error {
                            ErrorAlertBox(message: err) {
                                Button("Retry") { Task { await list.refresh() } }
                                    .buttonStyle(.plain)
                                    .textStyle(.callout)
                                    .foregroundStyle(XumColor.contentLink)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .background(XumColor.surfacePrimary)
                        }
                    }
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
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Workspaces")
        .navigationBarTitleDisplayMode(sidebar ? .large : .automatic)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { ServerMenuButton() }
            ToolbarItemGroup(placement: .topBarTrailing) { trailingCapsule.foregroundStyle(XumColor.contentPrimary) }
        }
    }

    /// The current server answered 401: its token or session is missing or no longer valid.
    private var unauthorizedServer: ServerRecord? {
        model.servers.current.flatMap { model.servers.reachability[$0.id] == .unauthorized ? $0 : nil }
    }

    private var trailingCapsule: some View {
        Group {
            Menu {
                ForEach(WorkspaceFilter.allCases, id: \.self) { f in
                    Button {
                        filter = f
                    } label: {
                        if f == filter { Label(f.label, systemImage: "checkmark") } else { Text(f.label) }
                    }
                }
            } label: {
                Image(systemName: "line.3.horizontal.decrease")
            }
            .accessibilityLabel("Filter workspaces")
            Button {
                model.sheet = .newChat(projectPath: nil)
            } label: {
                Image(systemName: "plus")
            }
            .accessibilityLabel("New chat")
        }
    }

    private var emptyView: some View {
        EmptyStateView("No workspaces", systemImage: "square.stack.3d.up", description: "Start a new chat to create one.") {
            Button("New Chat") { model.sheet = .newChat(projectPath: nil) }
                .primaryActionStyle(controlSize: .large)
        }
    }

    @ViewBuilder private func listView(_ list: WorkspaceListStore) -> some View {
        if sidebar { listBody(list).listStyle(.plain) } else { listBody(list).listStyle(.insetGrouped) }
    }

    private func listBody(_ list: WorkspaceListStore) -> some View {
        List {
            // The project path is unique where titles are not (shared display names, a project named
            // Chats); scratch chats have no path.
            ForEach(filteredSections(list), id: \.projectPath) { section in
                Section {
                    ForEach(Array(section.items.enumerated()), id: \.element.id) { i, w in
                        row(w, index: i, count: section.items.count, list: list)
                    }
                } header: {
                    SectionLabel("\(section.title) · \(section.items.count)")
                }
            }
        }
        .scrollContentBackground(.hidden)
        .scrollTopFade()
        .refreshable { await list.refresh() }
        .confirmationDialog(lossyTitle, isPresented: Binding(get: { lossyArchive != nil }, set: { if !$0 { lossyArchive = nil } }),
                            titleVisibility: .visible, presenting: lossyArchive) { pending in
            Button("Archive and Lose Files", role: .destructive) {
                Task { await archive(pending.workspace, in: list, acknowledging: pending.confirmation) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { pending in
            Text(Self.lossyMessage(pending.confirmation))
        }
    }

    private var lossyTitle: String { "Archive \(lossyArchive?.workspace.displayName ?? "workspace")?" }

    static func lossyMessage(_ c: JSONValue) -> String {
        let paths = (c["paths"]?.array ?? []).compactMap(\.string)
            + (c["subagents"]?.array ?? []).flatMap { ($0["paths"]?.array ?? []).compactMap(\.string) }
        let shown = paths.prefix(5).joined(separator: "\n")
        let more = paths.count > 5 ? "\nand \(paths.count - 5) more" : ""
        return "Archiving deletes \(paths.count) untracked \(paths.count == 1 ? "file" : "files") that git does not keep:\n\(shown)\(more)"
    }

    private func row(_ w: Workspace, index i: Int, count: Int, list: WorkspaceListStore) -> some View {
        let selected = sidebar && model.shownWorkspaceId == w.id
        return WorkspaceRow(
            workspace: w,
            activity: list.activity[w.id],
            attention: list.attention[w.id],
            isFirst: i == 0,
            isLast: i == count - 1,
            selected: selected,
            diff: list.diffStats[w.id],
            sidebar: sidebar
        )
        .onTapGesture { model.open(w.id) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                Task { await archive(w, in: list) }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
    }

    private func filteredSections(_ list: WorkspaceListStore) -> [(title: String, projectPath: String?, items: [Workspace])] {
        list.sections.compactMap { section in
            let items = section.items.filter { filter.matches($0, activity: list.activity, attention: list.attention) }
            guard !items.isEmpty else { return nil }
            return (title: section.title, projectPath: section.projectPath, items: items)
        }
    }

    private func archive(_ w: Workspace, in list: WorkspaceListStore, acknowledging confirmation: JSONValue? = nil) async {
        guard let client = model.servers.currentClient else { return }
        var body: [String: JSONValue] = ["workspaceId": .string(w.id)]
        if let confirmation {
            body["acknowledgedUntrackedPaths"] = confirmation["paths"] ?? []
            var bySubagent: [String: JSONValue] = [:]
            for sub in confirmation["subagents"]?.array ?? [] {
                if let id = sub["workspaceId"]?.string { bySubagent[id] = sub["paths"] ?? [] }
            }
            if !bySubagent.isEmpty { body["acknowledgedSubagentUntrackedPaths"] = .object(bySubagent) }
        }
        do {
            let r = try await client.call("workspace/archive", .object(body))
            if r["data"]?["kind"]?.string == "confirm-lossy-untracked-files", let data = r["data"] {
                lossyArchive = (w, data)
                return
            }
            await list.refresh()
        } catch {
            list.error = error.localizedDescription
        }
    }
}

extension Attention {
    /// Questions, plans and approvals mean the agent stopped for the user; error rows are
    /// failures, not waits.
    var isWaiting: Bool {
        switch self {
        case .question, .planReady, .approval: true
        case .error: false
        }
    }
}

enum WorkspaceFilter: CaseIterable, Hashable {
    case all, running, waitingOnYou

    var label: String {
        switch self {
        case .all: "All"
        case .running: "Running"
        case .waitingOnYou: "Waiting on you"
        }
    }

    func matches(_ w: Workspace, activity: [String: WorkspaceActivity], attention: [String: Attention]) -> Bool {
        switch self {
        case .all: true
        case .running: activity[w.id]?.streaming == true
        case .waitingOnYou: attention[w.id]?.isWaiting == true
        }
    }
}

/// One workspace row (Coder Agents docs/10 row anatomy): the status glyph, the name on one line,
/// the status line, and a trailing column with the relative time over the unread dot (waiting on
/// you) or the diff stat.
struct WorkspaceRow: View {
    let workspace: Workspace
    let activity: WorkspaceActivity?
    let attention: Attention?
    let isFirst: Bool
    let isLast: Bool
    let selected: Bool
    var diff: (added: Int, removed: Int)?
    var sidebar = false

    private var waiting: Bool { attention?.isWaiting ?? false }

    private var status: StatusAppearance {
        StatusAppearance(
            streaming: activity?.streaming == true,
            attention: attention,
            todosDone: ["\u{2705}", "\u{2713}", "\u{2714}\u{FE0F}"].contains(activity?.statusLine?.emoji ?? ""),
            scratch: workspace.isScratch
        )
    }

    var body: some View {
        HStack(spacing: XumMetrics.space12) {
            StatusGlyph(appearance: status)
            VStack(alignment: .leading, spacing: 2) {
                Text(workspace.displayName)
                    .textStyle(workspace.isScratch ? .rowTitle : .codeTitle, size: workspace.isScratch ? nil : 15)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(1)
                statusLine
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 5) {
                Text(RelativeTime.short(activity?.recency ?? workspace.createdAt))
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                    .monospacedDigit()
                if waiting {
                    StatusDot(color: XumColor.contentLink)
                } else if let diff, diff.added + diff.removed > 0 {
                    DiffStatText(additions: diff.added, deletions: diff.removed)
                }
            }
        }
        .modifier(RowChrome(sidebar: sidebar, selected: selected, minHeight: workspace.isScratch ? 56 : 64))
    }

    private struct RowChrome: ViewModifier {
        let sidebar: Bool
        let selected: Bool
        let minHeight: CGFloat

        func body(content: Content) -> some View {
            if sidebar {
                content
                    .padding(.horizontal, 12)
                    .frame(minHeight: 52)
                    .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
                    .listRowSeparator(.hidden)
                    .listRowBackground(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            // The web marks the current chat with `surface-quaternary` at 50%.
                            .fill(selected ? XumColor.surfaceQuaternary.opacity(0.5) : .clear)
                            .padding(.horizontal, 8)
                    )
            } else {
                content
                    .contentShape(Rectangle())
                    .surfaceListRow(minHeight: minHeight)
            }
        }
    }

    private var statusLine: some View {
        HStack(spacing: 0) {
            if let prefix {
                Text(prefix).foregroundStyle(XumColor.contentLink)
            }
            if let attention {
                Text(attention.line)
                    .foregroundStyle(attention.isWaiting ? XumColor.warning : XumColor.destructive)
            } else if let message = activity?.statusLine?.message {
                Text(message).foregroundStyle(XumColor.contentSecondary)
            } else {
                Text("Idle").foregroundStyle(XumColor.contentSecondary)
            }
        }
        .textStyle(.caption)
        .lineLimit(1)
    }

    /// `ssh · ` for remote runtimes, in `content-link` (docs/03 §6).
    private var prefix: String? {
        switch workspace.runtime {
        case .ssh: "ssh · "
        case .docker: "docker · "
        case .coder: "coder · "
        default: nil
        }
    }
}
