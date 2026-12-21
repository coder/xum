import SwiftUI
import UIKit

/// Every workspace action, defined once: swipe actions, the row context menu, the chat "..."
/// menu and workspace info draw their labels, symbols, order and roles from here.
enum WorkspaceAction: Hashable {
    case togglePinned, movePinnedUp(before: String), movePinnedDown(after: String)
    case rename, generateTitle, configureMCP, configureHeartbeat, configureGoal, fork, stopRuntime, markUnread, markRead, copyName, archive, delete

    /// The web's row labels (WorkspaceActionsMenuContent.tsx ACTION_ROWS, UNPIN_ROW): one noun for
    /// every kind of workspace. Mark read, Copy workspace name and Delete workspace are the phone's
    /// own rows, named the same way.
    func label(_ w: Workspace) -> String {
        switch self {
        case .togglePinned: w.isPinned ? "Unpin workspace" : "Pin workspace"
        case .movePinnedUp: "Move up"
        case .movePinnedDown: "Move down"
        case .rename: "Edit workspace title"
        case .generateTitle: "Generate new title"
        case .configureMCP: "Configure MCP servers"
        case .configureHeartbeat: "Configure heartbeat"
        // The Goal section lives two levels down on the phone (Workspace info > Stats menu > Goal),
        // so the menu points at it like the web's always-visible sidebar tab does.
        case .configureGoal: "Configure goal"
        case .fork: "Fork workspace"
        // The web's lifecycle group stops a running devcontainer before archive (workspaceActionItems.ts).
        case .stopRuntime: "Stop container"
        case .markUnread: "Mark unread"
        // The web marks a chat read only by opening it; a swipe needs the inverse action too.
        case .markRead: "Mark read"
        case .copyName: "Copy workspace name"
        case .archive: "Archive workspace"
        case .delete: "Delete workspace"
        }
    }

    func icon(_ w: Workspace) -> String {
        switch self {
        case .togglePinned: w.isPinned ? "pin.slash" : "pin"
        case .movePinnedUp: "arrow.up"
        case .movePinnedDown: "arrow.down"
        case .rename: "pencil"
        case .generateTitle: "sparkles"
        case .configureMCP: "server.rack"
        case .configureHeartbeat: "waveform.path.ecg"
        case .configureGoal: "target"
        case .fork: "arrow.triangle.branch"
        // The web's Square icon (WorkspaceMenuBar.tsx).
        case .stopRuntime: "square"
        case .markUnread: "envelope.badge"
        case .markRead: "envelope.open"
        case .copyName: "doc.on.doc"
        case .archive: "archivebox"
        case .delete: "trash"
        }
    }

    var role: ButtonRole? { self == .archive || self == .delete ? .destructive : nil }

    /// Use the rendered section, not every pin on the server: a filtered list can skip neighbors.
    static func pinnedMoves(in rows: [Workspace], at index: Int) -> [WorkspaceAction] {
        guard rows[index].isPinned else { return [] }
        var moves: [WorkspaceAction] = []
        if index > 0, rows[index - 1].isPinned { moves.append(.movePinnedUp(before: rows[index - 1].id)) }
        if index + 1 < rows.count, rows[index + 1].isPinned { moves.append(.movePinnedDown(after: rows[index + 1].id)) }
        return moves
    }

    var pinMoveKey: KeyEquivalent? {
        switch self {
        case .movePinnedUp: .upArrow
        case .movePinnedDown: .downArrow
        default: nil
        }
    }

    enum Surface { case list, chat, info }

    /// workspaceActionItems.ts getWorkspaceActionGroups, sidebar order, for every menu: pin actions,
    /// title, settings (MCP for every workspace), the row's read state (plus copy), then lifecycle. `unread` is nil where the
    /// read state does not apply (the open chat, the selected sidebar row). Scratch chats have no
    /// repository, so no Fork; sub-agents cannot be pinned and never fire heartbeats. Empty groups
    /// are dropped. `configureGoal` joins the settings group on the chat surface only: Workspace
    /// info lives in the chat, and a child workspace's Goal section is the web's read-only
    /// "No goal is set" note, so it has nothing to configure. `runtimeStatus` is the workspace's
    /// last probed `getRuntimeStatuses` answer: a running devcontainer gets the web's Stop
    /// container row before Archive (WorkspaceMenuBar.tsx isDevcontainerRuntime).
    static func groups(_ w: Workspace, unread: Bool?, configureGoal: Bool = false, runtimeStatus: String? = nil,
                       pinnedMoves: [WorkspaceAction] = []) -> [[WorkspaceAction]] {
        [
            w.isPinnable ? [.togglePinned] + pinnedMoves : [],
            [.rename, .generateTitle],
            [.configureMCP] + (w.canConfigureHeartbeat ? [.configureHeartbeat] : [])
                + (configureGoal && w.canConfigureGoal ? [.configureGoal] : []),
            (unread.map { $0 ? [.markRead] : [.markUnread] } ?? []) + [.copyName],
            (w.isScratch ? [] : [.fork])
                + (w.runtime == .devcontainer && runtimeStatus == "running" ? [.stopRuntime] : [])
                + [.archive, .delete],
        ].filter { !$0.isEmpty }
    }

    /// A side chat has none: the web shows it as a bare chat pane (SideChatPanel), since its
    /// checkout and lifecycle belong to its main chat and Fork would turn it into a workspace.
    static func groups(_ w: Workspace, surface: Surface, unread: Bool = false, runtimeStatus: String? = nil) -> [[WorkspaceAction]] {
        if w.isSideChat { return [] }
        return switch surface {
        case .list: groups(w, unread: unread, runtimeStatus: runtimeStatus)
        case .chat: groups(w, unread: nil, configureGoal: true, runtimeStatus: runtimeStatus)
        // Workspace info's More menu (docs/02 §10): copy, Fork, then Archive on its own.
        case .info: [[.copyName] + (w.isScratch ? [] : [.fork]), [.archive]]
        }
    }
}

/// Dialogs the actions open, presented once at the root so every screen shares them.
enum WorkspaceDialog: Identifiable {
    case rename(Workspace)
    /// WorkspaceHeartbeatModal: a sheet, not an alert.
    case heartbeat(Workspace)
    /// WorkspaceMCPModal: a sheet as well.
    case mcp(Workspace)
    /// useArchiveWorkspaceConfirmation: untracked files the archive would delete, a live stream, or both.
    case archive(Workspace, lossy: JSONValue?, streaming: Bool)
    case delete(Workspace)
    /// ForceDeleteModal: the plain removal failed.
    case forceDelete(Workspace, WorkspaceActions.RemoveResult)
    enum ProcessRecovery {
        case archive(lossy: JSONValue?)
        case remove(WorkspaceActions.RemoveOptions)

        var action: String {
            switch self { case .archive: "archive"; case .remove: "remove" }
        }
    }
    case unknownProcesses(Workspace, ProcessRecovery, [WorkspaceActions.ProcessRecord])
    case notice(title: String, message: String)

    var id: String {
        switch self {
        case .rename(let w): "rename-\(w.id)"
        case .heartbeat(let w): "heartbeat-\(w.id)"
        case .mcp(let w): "mcp-\(w.id)"
        case .archive(let w, _, _): "archive-\(w.id)"
        case .delete(let w): "delete-\(w.id)"
        case .forceDelete(let w, _): "force-\(w.id)"
        case .unknownProcesses(let w, let recovery, _): "unknown-\(w.id)-\(recovery.action)"
        case .notice(let t, let m): "notice-\(t)-\(m)"
        }
    }
}

extension AppModel {
    func perform(_ action: WorkspaceAction, on w: Workspace) {
        guard let list else { return }
        switch action {
        case .rename: workspaceDialog = .rename(w)
        case .configureHeartbeat: workspaceDialog = .heartbeat(w)
        case .configureMCP: workspaceDialog = .mcp(w)
        // The chat's own store answers with GoalTabRequest; ChatView opens Workspace info on Goal.
        case .configureGoal: chatStore(w.id)?.openGoalTab()
        case .markUnread: list.markUnread(w.id)
        case .markRead: list.markRead(w.id)
        case .copyName: UIPasteboard.general.string = w.displayName
        case .togglePinned: run { try await list.setPinned(w.id, !w.isPinned) }
        case .movePinnedUp(let previous): run { try await list.movePinned(w.id, before: previous) }
        case .movePinnedDown(let next): run { try await list.movePinned(next, before: w.id) }
        case .generateTitle: run { try await list.regenerateTitle(w.id) }
        case .fork: run { try await self.forkAndOpen(w.id) }
        case .stopRuntime: Task { await stopRuntime(w) }
        case .archive: Task { await requestArchive(w) }
        case .delete: workspaceDialog = .delete(w)
        }
    }

    /// WorkspaceMenuBar.handleStopRuntime: no confirmation; the store clears the cached
    /// "running" as soon as the stop succeeds (before its re-probe), so the menu hides Stop at
    /// once, and a refusal reports the server's error.
    func stopRuntime(_ w: Workspace) async {
        guard let list else { return }
        do {
            guard let r = try await list.stopRuntime(w.id) else { return } // a stop is already in flight
            if !r.success {
                show(.notice(title: "Couldn't stop container", message: r.error ?? "Failed to stop container"), for: list)
            }
        } catch {
            show(.notice(title: "Couldn't stop container", message: error.localizedDescription), for: list)
        }
    }

    /// useArchiveWorkspaceConfirmation.requestArchive: preflight, then archive at once or ask first.
    func requestArchive(_ w: Workspace) async {
        guard let list else { return }
        let streaming = list.activity[w.id]?.streaming == true
        do {
            guard let preflight = try await list.preflightArchive(w.id) else { return }
            if case .lossy(let data) = preflight {
                show(.archive(w, lossy: data, streaming: streaming), for: list)
            } else if streaming {
                show(.archive(w, lossy: nil, streaming: true), for: list)
            } else {
                await performArchive(w, on: list)
            }
        } catch {
            show(.notice(title: "Couldn't archive", message: error.localizedDescription), for: list)
        }
    }

    /// A dialog about `list`'s workspace, unless another server became current while it was
    /// waiting: its actions would go to that server.
    private func show(_ dialog: WorkspaceDialog, for list: WorkspaceListStore) {
        if list === self.list { workspaceDialog = dialog }
    }

    /// performArchive: archive with the acknowledged paths; a new set of untracked files reopens
    /// the confirmation.
    /// `list`: the workspace's server, when the request started before a server switch.
    func performArchive(_ w: Workspace, acknowledging confirmation: JSONValue? = nil, processRecords: [String]? = nil, on list: WorkspaceListStore? = nil) async {
        guard let list = list ?? self.list else { return }
        list.archiving.insert(w.id)
        defer { list.archiving.remove(w.id) }
        do {
            switch try await list.actions.archive(w.id, acknowledging: confirmation, processRecords: processRecords) {
            case .unknownProcesses(let records):
                show(.unknownProcesses(w, .archive(lossy: confirmation), records), for: list)
            case .needsConfirmation(let data):
                show(.archive(w, lossy: data, streaming: confirmation == nil && list.activity[w.id]?.streaming == true), for: list)
            case .archived:
                await list.refresh()
            }
        } catch {
            if case .lossy(let data)? = try? await list.actions.preflightArchive(w.id), data != confirmation {
                show(.archive(w, lossy: data, streaming: list.activity[w.id]?.streaming == true), for: list)
            } else {
                show(.notice(title: "Couldn't archive", message: error.localizedDescription), for: list)
            }
        }
    }

    /// ArchivedWorkspaces.handleDelete: a plain `workspace.remove`, then the force dialog with
    /// what the server reported.
    /// `list`: the workspace's server, when the request started before a server switch.
    func delete(_ w: Workspace, _ options: WorkspaceActions.RemoveOptions = .init(), on list: WorkspaceListStore? = nil) async {
        guard let list = list ?? self.list else { return }
        do {
            let r = try await list.actions.remove(w.id, options)
            if r.success {
                if !r.warnings.isEmpty { show(.notice(title: "Deleted with leftovers", message: r.warnings.joined(separator: "\n")), for: list) }
                await list.refresh()
            } else if options.acknowledgedUnknownProcessRecords == nil, !r.unknownProcesses.isEmpty {
                show(.unknownProcesses(w, .remove(options), r.unknownProcesses), for: list)
            } else if !options.force {
                show(.forceDelete(w, r), for: list)
            } else {
                show(.notice(title: "Couldn't delete", message: r.error ?? "Failed to remove workspace"), for: list)
            }
        } catch {
            show(.notice(title: "Couldn't delete", message: error.localizedDescription), for: list)
        }
    }

    func forceDelete(_ w: Workspace, _ r: WorkspaceActions.RemoveResult) async {
        await delete(w, .init(force: true, acknowledgedDescendantIds: r.descendants.isEmpty ? nil : r.descendants.map(\.workspaceId)))
    }

    func rename(_ w: Workspace, to title: String) {
        guard let list else { return }
        run { try await list.updateTitle(w, to: title) }
    }

    private func run(_ op: @escaping () async throws -> Void) {
        Task {
            do { try await op() } catch { workspaceDialog = .notice(title: "Something went wrong", message: error.localizedDescription) }
        }
    }
}

/// A Menu or context menu body: the groups with dividers between them.
struct WorkspaceActionItems: View {
    @Environment(AppModel.self) private var model
    let workspace: Workspace
    let groups: [[WorkspaceAction]]

    init(workspace: Workspace, groups: [[WorkspaceAction]]) {
        self.workspace = workspace
        self.groups = groups
    }

    /// The menu for one surface: `.chat` for the open chat, `.list` with the row's unread state.
    /// `runtimeStatus` gates the Stop container row (a running devcontainer only).
    init(workspace: Workspace, surface: WorkspaceAction.Surface, unread: Bool = false, runtimeStatus: String? = nil) {
        self.init(workspace: workspace, groups: WorkspaceAction.groups(workspace, surface: surface, unread: unread, runtimeStatus: runtimeStatus))
    }

    var body: some View {
        ForEach(Array(groups.enumerated()), id: \.offset) { i, group in
            if i > 0 { Divider() }
            ForEach(group, id: \.self) { action in
                WorkspaceActionButton(action: action, workspace: workspace)
            }
        }
    }
}

/// One action as a button: the same label, symbol and role on every surface.
struct WorkspaceActionButton: View {
    @Environment(\.inSidebar) private var sidebar
    @Environment(AppModel.self) private var model
    let action: WorkspaceAction
    let workspace: Workspace

    var body: some View {
        Button(role: action.role) {
            // The iPad initially shows the first row implicitly. Moving it must not switch chats.
            if sidebar, action.pinMoveKey != nil { model.selectedWorkspaceId = model.shownWorkspaceId }
            model.perform(action, on: workspace)
        } label: {
            Label(action.label(workspace), systemImage: action.icon(workspace))
        }
        .disabled(disabled)
    }

    private var disabled: Bool {
        switch action {
        case .generateTitle: model.list?.generatingTitle.contains(workspace.id) == true
        case .archive: model.list?.archiving.contains(workspace.id) == true
        default: false
        }
    }
}

extension View {
    /// The list row's swipes: Archive (full swipe) and Pin trailing, the read state leading.
    func workspaceSwipeActions(_ w: Workspace, unread: Bool?) -> some View {
        self
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                WorkspaceActionButton(action: .archive, workspace: w).tint(XumColor.destructive)
                if w.isPinnable { WorkspaceActionButton(action: .togglePinned, workspace: w).tint(XumColor.warning) }
            }
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                if let unread { WorkspaceActionButton(action: unread ? .markRead : .markUnread, workspace: w).tint(XumColor.contentLink) }
            }
    }
}

/// Rename, archive and delete confirmations and action failures.
struct WorkspaceDialogs: ViewModifier {
    @Environment(AppModel.self) private var model
    @State private var title = ""

    func body(content: Content) -> some View {
        content
            .alert("Edit workspace title", isPresented: binding { if case .rename = $0 { true } else { false } }, presenting: renaming) { w in
                TextField("Title", text: $title)
                Button("Cancel", role: .cancel) {}
                Button("Save") { model.rename(w, to: title) }
            }
            .confirmationDialog(archiveText?.title ?? "", isPresented: binding { if case .archive = $0 { true } else { false } },
                                titleVisibility: .visible, presenting: archiving) { pending in
                Button(archiveText?.confirmLabel ?? "Archive", role: .destructive) {
                    Task { await model.performArchive(pending.0, acknowledging: pending.1) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text(archiveText?.message ?? "")
            }
            .confirmationDialog(deleting.map { "Delete \($0.displayName)?" } ?? "", isPresented: binding { if case .delete = $0 { true } else { false } },
                                titleVisibility: .visible, presenting: deleting) { w in
                Button("Delete", role: .destructive) { Task { await model.delete(w) } }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("This permanently removes the workspace, its chat history and its local branch.")
            }
            .alert(forceTitle, isPresented: binding { if case .forceDelete = $0 { true } else { false } }, presenting: forcing) { pending in
                if pending.1.descendants.contains(where: \.active) {
                    Button("Close", role: .cancel) {}
                } else {
                    Button(pending.1.descendants.isEmpty ? "Force Delete" : "Delete Workspace and Descendants", role: .destructive) {
                        Task { await model.forceDelete(pending.0, pending.1) }
                    }
                    Button("Cancel", role: .cancel) {}
                }
            } message: { pending in
                Text(Self.forceMessage(pending.1))
            }
            .alert("\(unknown?.1.action.capitalized ?? "") workspace with unknown process activity?", isPresented: binding { if case .unknownProcesses = $0 { true } else { false } },
                   presenting: unknown) { pending in
                Button("Accept risk and \(pending.1.action) workspace", role: .destructive) {
                    let paths = pending.2.map(\.recordPath)
                    switch pending.1 {
                    case .archive(let lossy):
                        Task { await model.performArchive(pending.0, acknowledging: lossy, processRecords: paths) }
                    case .remove(var options):
                        options.acknowledgedUnknownProcessRecords = paths
                        Task { await model.delete(pending.0, options) }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: { pending in
                Text("Xum cannot verify whether these background commands stopped.\n\n"
                     + pending.2.map { "\($0.recordPath): \($0.reason)" }.joined(separator: "\n")
                     + "\n\nCommands can still run. Continuing can cause data loss.")
            }
            .alert(notice?.0 ?? "", isPresented: binding { if case .notice = $0 { true } else { false } }, presenting: notice) { _ in
                Button("OK", role: .cancel) {}
            } message: { Text($0.1) }
            .sheet(isPresented: binding { if case .heartbeat = $0 { true } else { false } }) {
                if let w = heartbeat, let client = model.list?.client {
                    WorkspaceHeartbeatSheet(workspaceId: w.id, client: client)
                        .xumPresentationTheme()
                }
            }
            .sheet(isPresented: binding { if case .mcp = $0 { true } else { false } }) {
                if let w = mcp, let client = model.list?.client {
                    WorkspaceMCPSheet(workspace: w, client: client)
                        .xumPresentationTheme()
                }
            }
            .onChange(of: renaming?.id, initial: true) { title = renaming?.displayName ?? "" }
    }

    private var renaming: Workspace? { if case .rename(let w)? = model.workspaceDialog { w } else { nil } }
    private var archiving: (Workspace, JSONValue?)? { if case .archive(let w, let l, _)? = model.workspaceDialog { (w, l) } else { nil } }
    private var archiveText: ArchiveConfirmText? {
        guard case .archive(let w, let l, let s)? = model.workspaceDialog else { return nil }
        return ArchiveConfirmText(displayTitle: w.displayName, lossy: l, isStreaming: s)
    }
    private var heartbeat: Workspace? { if case .heartbeat(let w)? = model.workspaceDialog { w } else { nil } }
    private var mcp: Workspace? { if case .mcp(let w)? = model.workspaceDialog { w } else { nil } }
    private var deleting: Workspace? { if case .delete(let w)? = model.workspaceDialog { w } else { nil } }
    private var forcing: (Workspace, WorkspaceActions.RemoveResult)? { if case .forceDelete(let w, let r)? = model.workspaceDialog { (w, r) } else { nil } }
    private var unknown: (Workspace, WorkspaceDialog.ProcessRecovery, [WorkspaceActions.ProcessRecord])? {
        if case .unknownProcesses(let w, let o, let p)? = model.workspaceDialog { (w, o, p) } else { nil }
    }
    private var notice: (String, String)? { if case .notice(let t, let m)? = model.workspaceDialog { (t, m) } else { nil } }

    private var forceTitle: String {
        guard let r = forcing?.1 else { return "" }
        if r.descendants.contains(where: \.active) { return "Cannot Delete Workspace" }
        return r.descendants.isEmpty ? "Force Delete Workspace?" : "Delete Workspace and Descendants?"
    }

    /// ForceDeleteModal's body: the error, the descendants, then what force deletion loses.
    static func forceMessage(_ r: WorkspaceActions.RemoveResult) -> String {
        var parts = [r.error ?? "The workspace could not be removed normally."]
        if !r.descendants.isEmpty {
            parts.append("Deletion includes these descendants, deepest-first:\n"
                         + r.descendants.map { "\($0.title) (\($0.active ? "Active" : "Inactive"))" }.joined(separator: "\n"))
        }
        if r.descendants.contains(where: \.active) {
            parts.append("Stop the active descendants before deleting this workspace.")
        } else if !r.descendants.isEmpty {
            parts.append("Deletion permanently removes this workspace and the listed descendants, including their histories and local branches. Uncommitted work can be lost.")
        } else {
            parts.append("Force deletion permanently removes this workspace and its local branch. Uncommitted work and other data can be lost.")
        }
        return parts.joined(separator: "\n\n")
    }

    private func binding(_ matches: @escaping (WorkspaceDialog) -> Bool) -> Binding<Bool> {
        Binding(get: { model.workspaceDialog.map(matches) == true }, set: { if !$0 { model.workspaceDialog = nil } })
    }
}
