import SwiftUI

/// The web's "Workspace actions" rows (WorkspaceActionsMenuContent.tsx), with its labels.
enum WorkspaceAction: Hashable {
    case togglePinned, editTitle, generateTitle, markUnread, markRead, fork, archive

    func label(pinned: Bool) -> String {
        switch self {
        case .togglePinned: pinned ? "Unpin workspace" : "Pin workspace"
        case .editTitle: "Edit workspace title"
        case .generateTitle: "Generate new title"
        case .markUnread: "Mark unread"
        // The web marks a chat read only by opening it; a swipe needs the inverse action too.
        case .markRead: "Mark read"
        case .fork: "Fork workspace"
        case .archive: "Archive workspace"
        }
    }

    func icon(pinned: Bool) -> String {
        switch self {
        case .togglePinned: pinned ? "pin.slash" : "pin"
        case .editTitle: "pencil"
        case .generateTitle: "sparkles"
        case .markUnread: "eye.slash"
        case .markRead: "eye"
        case .fork: "arrow.triangle.branch"
        case .archive: "archivebox"
        }
    }

    /// workspaceActionItems.ts getWorkspaceActionGroups, sidebar surface: Pin, Title, the row's
    /// read state, Lifecycle. Scratch chats have no repository, so no Fork.
    static func sidebarGroups(_ w: Workspace, unread: Bool, selected: Bool) -> [[WorkspaceAction]] {
        [
            w.isPinnable ? [.togglePinned] : [],
            [.editTitle, .generateTitle],
            selected ? [] : [unread ? .markRead : .markUnread],
            (w.isScratch ? [] : [.fork]) + [.archive],
        ].filter { !$0.isEmpty }
    }

    /// The top bar surface: Title, Pin, Lifecycle (no read state: the chat is open).
    static func topBarGroups(_ w: Workspace) -> [[WorkspaceAction]] {
        [
            [.editTitle, .generateTitle],
            w.isPinnable ? [.togglePinned] : [],
            (w.isScratch ? [] : [.fork]) + [.archive],
        ].filter { !$0.isEmpty }
    }
}

/// Dialogs the actions open, presented once at the root so every screen shares them.
enum WorkspaceDialog: Identifiable {
    case rename(Workspace)
    /// The server held an archive back because it would delete untracked files.
    case lossyArchive(Workspace, JSONValue)
    case failure(String)

    var id: String {
        switch self {
        case .rename(let w): "rename-\(w.id)"
        case .lossyArchive(let w, _): "lossy-\(w.id)"
        case .failure(let m): "failure-\(m)"
        }
    }
}

extension AppModel {
    func perform(_ action: WorkspaceAction, on w: Workspace) {
        guard let list else { return }
        switch action {
        case .editTitle: workspaceDialog = .rename(w)
        case .markUnread: list.markUnread(w.id)
        case .markRead: list.markRead(w.id)
        case .togglePinned: run { try await list.setPinned(w.id, !w.isPinned) }
        case .generateTitle: run { try await list.regenerateTitle(w.id) }
        case .fork: run { try await self.forkAndOpen(w.id) }
        case .archive: Task { await archive(w) }
        }
    }

    func archive(_ w: Workspace, acknowledging confirmation: JSONValue? = nil) async {
        guard let list else { return }
        do {
            switch try await list.actions.archive(w.id, acknowledging: confirmation) {
            case .needsConfirmation(let data): workspaceDialog = .lossyArchive(w, data)
            case .archived: await list.refresh()
            }
        } catch {
            workspaceDialog = .failure(error.localizedDescription)
        }
    }

    func rename(_ w: Workspace, to title: String) {
        guard let list else { return }
        run { try await list.updateTitle(w, to: title) }
    }

    private func run(_ op: @escaping () async throws -> Void) {
        Task {
            do { try await op() } catch { workspaceDialog = .failure(error.localizedDescription) }
        }
    }
}

/// A Menu or context menu body: the groups with dividers between them.
struct WorkspaceActionItems: View {
    @Environment(AppModel.self) private var model
    let workspace: Workspace
    let groups: [[WorkspaceAction]]

    var body: some View {
        ForEach(Array(groups.enumerated()), id: \.offset) { i, group in
            if i > 0 { Divider() }
            ForEach(group, id: \.self) { action in
                Button(role: action == .archive ? .destructive : nil) {
                    model.perform(action, on: workspace)
                } label: {
                    Label(action.label(pinned: workspace.isPinned), systemImage: action.icon(pinned: workspace.isPinned))
                }
                .disabled(action == .generateTitle && model.list?.generatingTitle.contains(workspace.id) == true)
            }
        }
    }
}

/// Rename alert, lossy archive confirmation and action failures.
struct WorkspaceDialogs: ViewModifier {
    @Environment(AppModel.self) private var model
    @State private var title = ""

    func body(content: Content) -> some View {
        content
            .alert("Edit workspace title", isPresented: binding(\.isRename), presenting: renaming) { w in
                TextField("Title", text: $title)
                Button("Cancel", role: .cancel) {}
                Button("Save") { model.rename(w, to: title) }
            }
            .confirmationDialog(lossyTitle, isPresented: binding(\.isLossy), titleVisibility: .visible, presenting: lossy) { pending in
                Button("Archive and Lose Files", role: .destructive) {
                    Task { await model.archive(pending.0, acknowledging: pending.1) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { pending in
                Text(Self.lossyMessage(pending.1))
            }
            .alert("Something went wrong", isPresented: binding(\.isFailure), presenting: failure) { _ in
                Button("OK", role: .cancel) {}
            } message: { Text($0) }
            .onChange(of: renaming?.id, initial: true) { title = renaming?.displayName ?? "" }
    }

    private var renaming: Workspace? { if case .rename(let w)? = model.workspaceDialog { w } else { nil } }
    private var lossy: (Workspace, JSONValue)? { if case .lossyArchive(let w, let c)? = model.workspaceDialog { (w, c) } else { nil } }
    private var failure: String? { if case .failure(let m)? = model.workspaceDialog { m } else { nil } }
    private var lossyTitle: String { "Archive \(lossy?.0.displayName ?? "workspace")?" }

    private func binding(_ kind: KeyPath<WorkspaceDialog, Bool>) -> Binding<Bool> {
        Binding(get: { model.workspaceDialog?[keyPath: kind] == true }, set: { if !$0 { model.workspaceDialog = nil } })
    }

    static func lossyMessage(_ c: JSONValue) -> String {
        let paths = (c["paths"]?.array ?? []).compactMap(\.string)
            + (c["subagents"]?.array ?? []).flatMap { ($0["paths"]?.array ?? []).compactMap(\.string) }
        let shown = paths.prefix(5).joined(separator: "\n")
        let more = paths.count > 5 ? "\nand \(paths.count - 5) more" : ""
        return "Archiving deletes \(paths.count) untracked \(paths.count == 1 ? "file" : "files") that git does not keep:\n\(shown)\(more)"
    }
}

private extension WorkspaceDialog {
    var isRename: Bool { if case .rename = self { true } else { false } }
    var isLossy: Bool { if case .lossyArchive = self { true } else { false } }
    var isFailure: Bool { if case .failure = self { true } else { false } }
}
