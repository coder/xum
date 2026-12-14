import SwiftUI

/// The web's Archived Workspaces list (ArchivedWorkspaces.tsx): newest archive first, each row
/// restored to the list with `workspace/unarchive`.
struct ArchivedWorkspacesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var items: [Workspace]?
    @State private var restoring: Set<String> = []
    @State private var cleaning: Set<String> = []
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Group {
                if let items {
                    if items.isEmpty {
                        EmptyStateView("No archived workspaces", systemImage: "archivebox")
                    } else {
                        list(items)
                    }
                } else if let error {
                    EmptyStateView("Could not load archived workspaces", systemImage: "wifi.exclamationmark", description: error) {
                        Button("Try Again") { Task { await load() } }.primaryActionStyle(controlSize: .large)
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Archived Workspaces")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // The same close as the Servers sheet (Servers-List.html "Close").
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label("Close", systemImage: "xmark") }
                }
            }
        }
        // The rows belong to the current server: after a switch, Restore would go to the new one.
        .task(id: model.servers.currentID) {
            items = nil
            error = nil
            await load()
        }
    }

    private func list(_ items: [Workspace]) -> some View {
        List {
            if let error, self.items != nil {
                ErrorAlertBox(message: error)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
            }
            Section {
                ForEach(items) { w in
                    HStack(spacing: XumMetrics.space12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(w.displayName)
                                .textStyle(w.isScratch ? .rowTitle : .codeTitle, size: w.isScratch ? nil : 15)
                                .foregroundStyle(XumColor.contentPrimary)
                                .lineLimit(1)
                            Text(w.isScratch ? "Chats" : w.projectName)
                                .textStyle(.caption)
                                .foregroundStyle(XumColor.contentSecondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        Button {
                            Task { await restore(w) }
                        } label: {
                            if restoring.contains(w.id) {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.uturn.backward")
                            }
                        }
                        .buttonStyle(.plain)
                        .frame(width: XumMetrics.touchTarget, height: XumMetrics.touchTarget)
                        .disabled(restoring.contains(w.id))
                        .accessibilityLabel("Restore workspace \(w.displayName)")
                    }
                    .surfaceListRow(minHeight: 60)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button { Task { await restore(w) } } label: { Label("Restore to sidebar", systemImage: "arrow.uturn.backward") }
                            .tint(XumColor.contentLink)
                        Button { Task { await clean(w) } } label: { Label("Clean outputs", systemImage: "paintbrush") }
                            .tint(XumColor.contentSecondary)
                            .disabled(cleaning.contains(w.id))
                    }
                    .contextMenu {
                        Button { Task { await restore(w) } } label: { Label("Restore to sidebar", systemImage: "arrow.uturn.backward") }
                        Button { Task { await clean(w) } } label: { Label("Clean generated outputs", systemImage: "paintbrush") }
                    }
                }
            } header: {
                SectionLabel("Archived · \(items.count)")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable { await load() }
    }

    private func load() async {
        guard let list = model.list else { return }
        do {
            let all = try await list.actions.listArchived()
            guard list === model.list else { return }
            items = all.sorted { Workspace.ms($0.archivedAt) > Workspace.ms($1.archivedAt) }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func restore(_ w: Workspace) async {
        guard let list = model.list, !restoring.contains(w.id) else { return }
        restoring.insert(w.id)
        defer { restoring.remove(w.id) }
        do {
            try await list.actions.unarchive(w.id)
            items?.removeAll { $0.id == w.id }
            await list.refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }/// Runs the workspace's `.xum/cleanup` hooks (generated outputs such as node_modules); the
    /// backend re-initializes them when the workspace is restored. The list itself does not change.
    private func clean(_ w: Workspace) async {
        guard let list = model.list, !cleaning.contains(w.id) else { return }
        cleaning.insert(w.id)
        defer { cleaning.remove(w.id) }
        do {
            let result = try await list.actions.runCleanup(w.id)
            guard list === model.list else { return }
            if let error = result.error {
                self.error = error
            } else if result.skipped {
                self.error = "No .xum/cleanup hooks ran for this workspace"
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
