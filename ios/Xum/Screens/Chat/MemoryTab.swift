import SwiftUI

/// The web's right-sidebar Memory tab (MemoryTab.tsx via MemoryBrowser): the chat's global,
/// project, workspace and session memory files, with the /dream footer under them. The app cannot
/// follow memory/onChange, so the tab refreshes on appear, on pull to refresh and on a poll, like
/// the Artifacts tab.
struct MemoryTab: View {
    let store: WorkspaceInfoStore
    let onOpen: (MemoryFile) -> Void
    @Environment(AppModel.self) private var model
    @State private var running = false
    @State private var runError: String?

    /// MEMORY_SCOPES and SCOPE_LABELS (MemoryBrowser.tsx): the scope order and names.
    private static let scopes: [(id: String, label: String)] = [
        ("global", "Global"), ("project", "Project"), ("workspace", "Workspace"), ("session", "Session"),
    ]

    private var consolidationOn: Bool { model.serverConfig?["experiments"]?[Experiment.memoryConsolidation]?.bool == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            // The web's ConsolidationFooter renders outside the file list (MemoryBrowser.tsx), so it shows
            // even when the listing fails or a workspace has no files yet.
            if !store.memoriesLoaded {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 40)
            } else {
                if let error = store.memoryError {
                    note("exclamationmark.triangle", error)
                } else if store.memories.isEmpty {
                    note("brain", "No memory files yet. The agent records durable facts and preferences here as it works.")
                } else {
                    ForEach(Self.scopes, id: \.id) { scope in
                        let files = store.memories.filter { $0.scope == scope.id }
                        if !files.isEmpty { section(scope.label, files) }
                    }
                }
                if consolidationOn { consolidation }
            }
        }
        .padding(.top, 8)
        // The agent may edit memory while the panel is open; the web follows memory/onChange,
        // which this app's transport does not carry, so the list polls like the Artifacts tab.
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { break }
                await store.loadMemory()
                if consolidationOn { await store.loadConsolidation() }
            }
        }
    }

    private func section(_ label: String, _ files: [MemoryFile]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                SectionLabel(label)
                Spacer()
                Text("\(files.count) \(files.count == 1 ? "file" : "files")")
                    .textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
            }
            .padding(.horizontal, 4)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(files.enumerated()), id: \.element.id) { i, file in
                    if i > 0 { Divider().overlay(XumColor.border).padding(.leading, 52) }
                    Button { onOpen(file) } label: { row(file) }.buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
        }
    }

    private func row(_ file: MemoryFile) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "brain").font(.system(size: 15)).foregroundStyle(XumColor.contentPrimary).frame(width: 26)
            VStack(alignment: .leading, spacing: 2) {
                Text(file.name).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                if !file.description.isEmpty {
                    Text(file.description).textStyle(.caption, size: 12).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if file.pinned {
                Image(systemName: "pin.fill").font(.system(size: 13)).foregroundStyle(XumColor.contentSecondary)
                    .accessibilityLabel("Pinned")
            }
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(XumColor.contentSecondary)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// The web's ConsolidationFooter: one status line per scope a run can cover, the shared run's
    /// cost, the latest harvest, plus the manual run button ("Consolidate now", MemoryBrowser.tsx:738).
    @ViewBuilder private var consolidation: some View {
        let footer = ConsolidationFooter(workspace: store.workspaceConsolidation, project: store.projectConsolidation,
                                         projectAvailable: store.projectConsolidationAvailable,
                                         global: store.globalConsolidation, harvest: store.latestHarvest)
        let summaries = [store.workspaceConsolidation, store.projectConsolidation, store.globalConsolidation].map { $0?.summary ?? "" }
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("Consolidation").padding(.horizontal, 4)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(footer.scopeLines.enumerated()), id: \.offset) { i, line in
                    recordRow(line.label, line.text, hint: summaries[i])
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                }
                if let shared = footer.sharedRunLine {
                    fullLine(shared, color: XumColor.contentPrimary)
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                }
                recordRow("Harvest", footer.harvest, hint: "")
                Divider().overlay(XumColor.border).padding(.leading, 14)
                if let error = footer.harvestError {
                    fullLine("Harvest error: \(error)", color: XumColor.destructive)
                    Divider().overlay(XumColor.border).padding(.leading, 14)
                }
                HStack {
                    Spacer(minLength: 8)
                    Button(running ? "Consolidating…" : "Consolidate now") { Task { await runConsolidation() } }
                        .buttonStyle(CardChipStyle(kind: .secondary))
                        .disabled(running)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 46)
                if let runError {
                    Text(runError).textStyle(.caption).foregroundStyle(XumColor.destructive)
                        .padding(.horizontal, 14).padding(.bottom, 8)
                }
            }
            .padding(.vertical, 2)
            .card(radius: 24)
        }
    }

    private func recordRow(_ label: String, _ text: String, hint: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentSecondary)
            Spacer(minLength: 12)
            Text(text).textStyle(.callout, size: 15).foregroundStyle(XumColor.contentPrimary).monospacedDigit()
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 46)
        .accessibilityHint(hint)
    }

    private func fullLine(_ text: String, color: Color) -> some View {
        Text(text).textStyle(.callout, size: 15).foregroundStyle(color).monospacedDigit()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14).padding(.vertical, 12)
    }

    private func runConsolidation() async {
        running = true
        // The web clears a stale error before starting a new run.
        runError = nil
        defer { running = false }
        do {
            try await store.consolidate()
        } catch {
            runError = error.localizedDescription
            return
        }
        await store.loadMemory()
        await store.loadConsolidation()
    }

    private func note(_ icon: String, _ text: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 26)).foregroundStyle(XumColor.contentSecondary)
            Text(text).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}
