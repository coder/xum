import SwiftUI

/// The web's Archived Workspaces list (ArchivedWorkspaces.tsx): newest archive first, each row
/// restored to the list with `workspace/unarchive`.
struct ArchivedWorkspacesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var items: [Workspace]?
    @State private var restoring: Set<String> = []
    @State private var cleaning: String?
    @State private var cleaned: String?
    @State private var pendingCleanup: Workspace?
    @State private var cleanupError: String?
    @State private var storage: [String: WorkspaceActions.Storage] = [:]
    @State private var measurement: Task<Void, Never>?
    @State private var measurementError: String?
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
        .alert("Run the cleanup hook?", isPresented: Binding(get: { pendingCleanup != nil }, set: { if !$0 { pendingCleanup = nil } }),
               presenting: pendingCleanup) { workspace in
            Button("Run cleanup", role: .destructive) { Task { await clean(workspace) } }
            Button("Cancel", role: .cancel) {}
        } message: { workspace in
            Text("Run .xum/cleanup in \(workspace.projectName) / \(workspace.name)? This runs arbitrary project code with your permissions. Only run it if you trust this project.")
        }
        .alert("Cleanup did not complete", isPresented: Binding(get: { cleanupError != nil }, set: { if !$0 { cleanupError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(cleanupError ?? "") }
        .onDisappear { invalidateStorage() }
        // The rows belong to the current server: after a switch, Restore would go to the new one.
        .task(id: model.servers.currentID) {
            items = nil
            pendingCleanup = nil
            cleanupError = nil
            cleaned = nil
            invalidateStorage()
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
            if items.contains(where: \.hasKeptWorktree) {
                storageControls(items)
            }
            Section {
                ForEach(items) { w in
                    let canClean = w.canRunCleanup && storage[w.id] != .missing
                    VStack(alignment: .leading, spacing: 6) {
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
                            if canClean {
                                Button { pendingCleanup = w } label: {
                                    if cleaning == w.id {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Image(systemName: "paintbrush")
                                    }
                                }
                                .buttonStyle(.plain)
                                .frame(width: XumMetrics.touchTarget, height: XumMetrics.touchTarget)
                                .accessibilityLabel("Clean generated outputs for \(w.displayName)")
                            }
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
                            .accessibilityLabel("Restore workspace \(w.displayName)")
                        }
                        if cleaned == w.id {
                            Text("Cleanup finished. The checkout will initialize again on restore.").textStyle(.caption)
                        }
                        if let status = storage[w.id] {
                            Text(status.description).textStyle(.caption).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    .surfaceListRow(minHeight: 60)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button { Task { await restore(w) } } label: { Label("Restore to sidebar", systemImage: "arrow.uturn.backward") }
                            .tint(XumColor.contentLink)
                        if canClean {
                            Button { pendingCleanup = w } label: { Label("Clean outputs", systemImage: "paintbrush") }
                                .tint(XumColor.contentSecondary)
                        }
                    }
                    .contextMenu {
                        Button { Task { await restore(w) } } label: { Label("Restore to sidebar", systemImage: "arrow.uturn.backward") }
                        if canClean {
                            Button { pendingCleanup = w } label: { Label("Clean generated outputs", systemImage: "paintbrush") }
                        }
                    }
                    .disabled(restoring.contains(w.id) || cleaning != nil || measurement != nil)
                }
            } header: {
                SectionLabel("Archived · \(items.count)")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable { await load() }
    }

    private func storageControls(_ items: [Workspace]) -> some View {
        Section {
            if measurement != nil {
                HStack {
                    ProgressView().controlSize(.small)
                    Text("Measuring storage…")
                    Spacer()
                    Button("Cancel") { invalidateStorage() }
                }.surfaceListRow()
            } else {
                Button(storage.isEmpty && measurementError == nil ? "Measure storage" : "Refresh storage") { measure(items) }
                    .disabled(cleaning != nil || !restoring.isEmpty || model.list == nil)
                    .surfaceListRow()
            }
            if let measurementError {
                ErrorAlertBox(message: "Could not measure storage: \(measurementError)")
            }
        } footer: {
            Text("Scans each listed worktree. Estimated reclaimable space is for removing the whole checkout, not for running cleanup.")
        }
    }

    private func invalidateStorage() {
        measurement?.cancel()
        measurement = nil
        storage = [:]
        measurementError = nil
    }

    private func measure(_ items: [Workspace]) {
        guard let list = model.list, cleaning == nil, restoring.isEmpty, measurement == nil else { return }
        invalidateStorage()
        measurement = Task {
            defer { if !Task.isCancelled { measurement = nil } }
            do {
                let statuses = try await list.actions.storageStatuses(items)
                guard !Task.isCancelled, list === model.list else { return }
                storage = statuses
            } catch {
                guard !Task.isCancelled, list === model.list else { return }
                measurementError = error.localizedDescription
            }
        }
    }

    private func load() async {
        guard let list = model.list else { return }
        do {
            let all = try await list.actions.listArchived()
            guard list === model.list else { return }
            invalidateStorage()
            cleaned = nil
            items = all.sorted { Workspace.ms($0.archivedAt) > Workspace.ms($1.archivedAt) }
            error = nil
        } catch {
            guard list === model.list else { return }
            self.error = error.localizedDescription
        }
    }

    private func restore(_ w: Workspace) async {
        guard let list = model.list, !restoring.contains(w.id), cleaning == nil, measurement == nil else { return }
        restoring.insert(w.id)
        defer { restoring.remove(w.id) }
        do {
            try await list.actions.unarchive(w.id)
            guard list === model.list else { return }
            invalidateStorage()
            items?.removeAll { $0.id == w.id }
            await list.refresh()
        } catch {
            guard list === model.list else { return }
            self.error = error.localizedDescription
        }
    }

    private func clean(_ w: Workspace) async {
        guard let list = model.list, items?.contains(w) == true, w.canRunCleanup, storage[w.id] != .missing,
              cleaning == nil, measurement == nil, !restoring.contains(w.id) else { return }
        // A failed hook may have already removed files. Never start another scan implicitly.
        invalidateStorage()
        cleaned = nil
        cleaning = w.id
        defer { cleaning = nil }
        do {
            let result = try await list.actions.runCleanup(w.id)
            guard list === model.list else { return }
            if result == .skipped {
                cleanupError = "No .xum/cleanup hooks ran. Check that the project is trusted and has an executable hook."
            } else {
                cleaned = w.id
            }
        } catch {
            guard list === model.list else { return }
            cleanupError = error.localizedDescription
        }
    }
}

private extension WorkspaceActions.Storage {
    var description: String {
        func size(_ bytes: Int64?) -> String {
            guard let bytes else { return "Unavailable" }
            return bytes == 0 ? "0 bytes" : ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
        }
        switch self {
        case let .measured(allocated, apparent, privateBytes, shared, estimate):
            return ["Apparent: \(size(apparent))", "Allocated: \(size(allocated))", "Private: \(size(privateBytes))",
                    "Shared: \(size(shared))", "Est. reclaimable: \(size(estimate))"].joined(separator: "\n")
        case .missing: return "Checkout missing"
        case .unsupported: return "Storage measurement unsupported"
        case .unknown(let error): return error.map { "Storage measurement failed: \($0)" } ?? "Storage unavailable"
        }
    }
}
