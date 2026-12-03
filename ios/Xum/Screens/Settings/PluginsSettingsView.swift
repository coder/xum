import SwiftUI
import UIKit

/// Server > Plugins (src/browser/features/Settings/Sections/PluginsSettingsSection.tsx). Managed
/// installs come from the plugin registry; unmanaged plugin folders are listed read-only. Update
/// checks run when the page opens and on Check for updates only, and updates never auto-apply.
struct PluginsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var plugins = PluginsSettingsModel()
    @State private var addPanel: AddPanel?
    /// The plugins Settings > Backup handed over, reviewed once the page shows.
    @State private var pendingBackup: [PluginBackupEntry]

    /// The open Add plugin sheet: the plain form, or the install reviews of a backup's plugins.
    /// A new id starts a backup reinstall from its first plugin.
    private enum AddPanel: Identifiable {
        case plain(UUID)
        case backup(UUID, [PluginBackupEntry])

        var id: UUID {
            switch self {
            case .plain(let id), .backup(let id, _): id
            }
        }
    }

    /// `backup`: the BackupPluginEntry rows of Settings > Backup's "Review and install".
    init(backup: [JSONValue] = []) {
        _pendingBackup = State(initialValue: backup.compactMap(PluginBackupEntry.init(json:)))
    }

    private func openAddPanel(_ backup: [PluginBackupEntry]? = nil) {
        // Feedback belongs to the completed install, not the next attempt from any entry point.
        plugins.addPanelOpened()
        addPanel = backup.map { .backup(UUID(), $0) } ?? .plain(UUID())
    }

    private func addPanelClosed(installed: Bool) {
        addPanel = nil
        if installed { Task { await plugins.installed(model.serverSettings) } }
    }

    var body: some View {
        ServerSettingsPage(title: "Plugins", load: { await plugins.load(model.serverSettings) }) { s in
            Section {
                Text(introText).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            }
            PluginNoticeSections(plugins: plugins)
            Section {
                if plugins.updateAllCount > 0 {
                    Button { Task { await plugins.updateAll(s) } } label: {
                        ProgressLabel(title: "Update all (\(plugins.updateAllCount))", systemImage: "arrow.down.to.line", busy: plugins.updateAllRunning)
                    }
                    .disabled(plugins.busyPlugin != nil)
                    .surfaceListRow()
                }
                Button { Task { await plugins.checkForUpdates(s) } } label: {
                    ProgressLabel(title: "Check for updates", systemImage: "arrow.clockwise", busy: plugins.checkingUpdates)
                }
                .disabled(plugins.checkingUpdates)
                .surfaceListRow()
                Button { openAddPanel() } label: { Label("Add plugin", systemImage: "plus") }
                    .surfaceListRow()
            } header: { SettingsHeader("Installed plugins") }
            PluginOpenReviewSections(plugins: plugins, itemID: nil)
            Section {
                if let items = plugins.items {
                    if items.isEmpty {
                        Text("No plugins installed yet.").textStyle(.body).foregroundStyle(XumColor.contentSecondary).surfaceListRow()
                    }
                    ForEach(items) { item in
                        NavigationLink {
                            PluginDetailView(plugins: plugins, id: item.id)
                        } label: {
                            PluginRowSummary(item: item, check: plugins.check(item))
                        }
                        .surfaceListRow(minHeight: 60)
                    }
                } else {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Loading plugins…").foregroundStyle(XumColor.contentSecondary)
                    }
                    .surfaceListRow()
                }
            }
        }
        .sheet(item: $addPanel) { panel in
            NavigationStack {
                switch panel {
                case .plain:
                    AddPluginView { addPanelClosed(installed: true) }
                case .backup(_, let entries):
                    PluginBackupQueueView(entries: entries) { addPanelClosed(installed: $0) }
                }
            }
        }
        .onAppear {
            guard !pendingBackup.isEmpty else { return }
            openAddPanel(pendingBackup)
            pendingBackup = []
        }
        // A background pass (the backend retries every 30 s) can clear or change the record
        // without any action here, so the page re-lists while the notice shows.
        .task(id: plugins.pendingSignOuts?.shown == true) {
            guard plugins.pendingSignOuts?.shown == true else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                if Task.isCancelled { break }
                await plugins.refresh(model.serverSettings)
            }
        }
    }

    private var introText: String {
        "Install Agent Plugins from git repositories into \(plugins.containerLocation ?? "the managed plugins directory"). "
            + "Plugins contribute skills and default-disabled MCP servers. Installs are global (shared by all projects); "
            + "updates are manual, and updating discards any local edits to the plugin directory."
    }
}

// MARK: - Notices

private struct PluginNoticeSections: View {
    @Environment(AppModel.self) private var model
    let plugins: PluginsSettingsModel

    var body: some View {
        if let status = plugins.updateAllStatus {
            Section { PluginNotice(text: status.message, tone: status.warning ? .warning : .success) }
        }
        if plugins.installSucceeded {
            Section { PluginNotice(text: "Plugin installed.", tone: .success) }
        }
        if let error = plugins.error {
            Section { PluginNotice(text: error, tone: .error) }
        }
        if let error = plugins.updateCheckError {
            Section { PluginNotice(text: "Update check failed: \(error)", tone: .warning) }
        }
        switch plugins.pendingSignOuts {
        case .pending(let servers, let lastError):
            Section {
                PluginNotice(text: PluginSettings.pendingSignOutText(servers: servers), tone: .warning)
                if let lastError { PluginNotice(text: "Last attempt: \(lastError)", tone: .warning) }
            }
        case .broken(let reason):
            Section {
                PluginNotice(text: "Managed plugins are unavailable to agents. \(reason)", tone: .warning)
                Button {
                    Task { await plugins.signOutPluginServers(model.serverSettings) }
                } label: {
                    ProgressLabel(title: plugins.signingOut ? "Signing out…" : "Sign out of plugin MCP servers",
                                  systemImage: "rectangle.portrait.and.arrow.right", busy: plugins.signingOut)
                }
                .disabled(plugins.signingOut)
                .surfaceListRow()
                if let error = plugins.signOutError { PluginNotice(text: error, tone: .warning) }
            }
        case .none?, nil:
            EmptyView()
        }
        if plugins.componentReviewNoticeShown {
            Section {
                PluginNotice(text: "Some plugins have components (such as skills, MCP servers or workflow scripts) that you have not reviewed on this install. "
                    + "Xum loads a plugin component only after you approve its current version. A skill or workflow script that changed after you approved it "
                    + "keeps working in the version you approved. Other components do not load until you review them. After an upgrade, each plugin needs "
                    + "this review once. Select Review on each plugin marked \"needs review\" to approve them.", tone: .warning)
            }
        }
    }
}

/// The open update review and component review. They render under their plugin's row on the web;
/// here they show on the list and on the plugin's page, so a review that Update all queued is in
/// view wherever the user is.
private struct PluginOpenReviewSections: View {
    @Environment(AppModel.self) private var model
    let plugins: PluginsSettingsModel
    /// nil: the list page, which shows every open review.
    let itemID: String?

    var body: some View {
        let s = model.serverSettings
        if let review = plugins.openUpdateReview, let item = managedItem(review.name) {
            PluginReviewPanel(review: review, mode: .update, title: itemID == nil ? item.name : "Update",
                              selective: item.importedComponents != nil, busy: plugins.busyPlugin == item.name,
                              locked: plugins.busyPlugin != nil,
                              onConfirm: { Task { await plugins.confirmUpdate(review, s) } },
                              onCancel: { plugins.cancelUpdateReview(review) })
        }
        if let review = plugins.componentReview, let item = managedItem(review.name) {
            PluginReviewPanel(review: review, mode: .components, title: itemID == nil ? item.name : "Component review",
                              selective: false, busy: plugins.busyPlugin == item.name, locked: plugins.busyPlugin != nil,
                              onConfirm: { Task { await plugins.confirmComponentReview(review, s) } },
                              onCancel: { plugins.closeComponentReview() })
        }
    }

    /// Managed rows only: an unmanaged plugin can share the name, and the review acts on the managed install.
    private func managedItem(_ name: String) -> PluginListItem? {
        guard let item = plugins.items?.first(where: { $0.managed && $0.name == name }) else { return nil }
        if let itemID, plugins.item(itemID)?.name != name || plugins.item(itemID)?.managed != true { return nil }
        return item
    }
}

// MARK: - Rows and the plugin page

private struct PluginRowSummary: View {
    let item: PluginListItem
    let check: PluginUpdateCheck?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            PluginTitleLine(item: item, check: check)
            if let description = item.description {
                Text(description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(2)
            }
        }
    }
}

private struct PluginTitleLine: View {
    let item: PluginListItem
    let check: PluginUpdateCheck?

    var body: some View {
        FlowLayout(spacing: 6) {
            Text(item.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            if let version = item.version {
                Text("v\(version)").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if !item.managed { PluginBadge(text: "unmanaged", tone: .muted) }
            if item.managed, !item.present { PluginBadge(text: "missing", tone: .error) }
            switch check?.status {
            case .updateAvailable?: PluginBadge(text: "update available", tone: .accent)
            case .tagMoved?: PluginBadge(text: "tag moved", tone: .warning)
            case .pinned?: PluginBadge(text: "pinned", tone: .muted)
            case .error?: PluginBadge(text: "check failed", tone: .warning)
            default: EmptyView()
            }
            if item.needsReview { PluginBadge(text: "needs review", tone: .warning) }
        }
    }
}

/// One plugin: what it is, where it comes from, and its actions (the web's plugin card).
struct PluginDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let plugins: PluginsSettingsModel
    let id: String
    @State private var deletePluginData = false

    var body: some View {
        List {
            if let item = plugins.item(id) {
                content(item)
            } else {
                ContentUnavailableView("Plugin removed", systemImage: "puzzlepiece.extension")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle(plugins.item(id)?.name ?? "Plugin")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func content(_ item: PluginListItem) -> some View {
        let s = model.serverSettings
        let check = plugins.check(item)
        let locked = plugins.busyPlugin != nil
        Section {
            VStack(alignment: .leading, spacing: 6) {
                PluginTitleLine(item: item, check: check)
                if let description = item.description {
                    Text(description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                if let info = item.interface { PluginInterfaceDetails(info: info) }
                Text(PluginSettings.counts(item)).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
                if let source = PluginSettings.sourceLine(item) {
                    Text(source).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
                }
                if check?.status == .error, let message = check?.message {
                    Label(message, systemImage: "exclamationmark.circle").textStyle(.caption).foregroundStyle(XumColor.warning)
                }
            }
            .surfaceListRow()
        }
        PluginNotAppliedSection(items: item.notApplied)
        if let error = plugins.error {
            Section { PluginNotice(text: error, tone: .error) }
        }
        if item.managed {
            Section {
                if item.present, item.needsReview {
                    Button("Review") { Task { await plugins.openComponentReview(item.name, s) } }
                        .disabled(locked)
                        .accessibilityLabel("Review components of \(item.name)")
                        .surfaceListRow()
                }
                if item.present {
                    NavigationLink {
                        PluginComponentsView(name: item.name) { await plugins.refresh(s) }
                    } label: { Label("Manage components", systemImage: "square.stack.3d.up") }
                        .disabled(locked)
                        .accessibilityLabel("Manage components for \(item.name)")
                        .surfaceListRow()
                    NavigationLink {
                        // Keyed by the installed commit too: an update shows the new hooks, never the old trust states.
                        PluginHooksView(name: item.name).id("\(item.name)@\(item.lockedSha ?? "")")
                    } label: { Label("Hooks", systemImage: "link") }
                        .disabled(locked)
                        .accessibilityLabel("Review hooks for \(item.name)")
                        .surfaceListRow()
                }
                if check?.updateAvailable == true {
                    Button { Task { await plugins.update(item.name, s) } } label: {
                        ProgressLabel(title: "Update", systemImage: "arrow.down.to.line", busy: plugins.busyPlugin == item.name)
                    }
                    .disabled(locked)
                    .surfaceListRow()
                }
                Button(role: .destructive) {
                    deletePluginData = false
                    plugins.uninstallTarget = plugins.uninstallTarget == item.name ? nil : item.name
                } label: { Label("Uninstall", systemImage: "trash") }
                    .disabled(locked)
                    .accessibilityLabel("Uninstall \(item.name)")
                    .surfaceListRow()
            }
            PluginOpenReviewSections(plugins: plugins, itemID: id)
            if plugins.uninstallTarget == item.name {
                uninstallConfirm(item, s)
            }
        }
    }

    @ViewBuilder private func uninstallConfirm(_ item: PluginListItem, _ s: ServerSettingsStore) -> some View {
        let busy = plugins.busyPlugin == item.name
        Section {
            Text("Uninstall \(item.name)? This removes the plugin directory and its workspace MCP overrides.")
                .textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
            Toggle("Also delete stored plugin data", isOn: $deletePluginData)
                .toggleStyle(.xumSwitch)
                .disabled(busy)
            HStack {
                Button(busy ? "Uninstalling…" : "Uninstall", role: .destructive) {
                    Task {
                        if await plugins.uninstall(item.name, deletePluginData: deletePluginData, s) { dismiss() }
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(XumColor.destructive)
                .disabled(busy || plugins.busyPlugin != nil)
                Button("Cancel") { plugins.uninstallTarget = nil }
                    .buttonStyle(.bordered)
                    .disabled(busy)
            }
        }
    }
}

/// The update review, reused for the component review of an installed tree: the same Before and
/// After rows, with the mode changing only the wording and the confirm action.
private struct PluginReviewPanel: View {
    let review: PluginUpdateReview
    let mode: PluginSettings.ReviewMode
    let title: String
    let selective: Bool
    /// This review's plugin has the action in flight.
    let busy: Bool
    /// Another plugin's action is in flight: a confirm waits until it settles.
    let locked: Bool
    let onConfirm: () -> Void
    let onCancel: () -> Void

    var body: some View {
        Section {
            Text(PluginSettings.reviewIntro(review, mode: mode)).textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
            if mode == .update, selective {
                Text("Your imported selection is preserved. Newly disclosed skills and MCP servers stay unimported until you add them; this review still covers the full package.")
                    .textStyle(.caption).foregroundStyle(XumColor.warning)
            }
            ForEach(Array(review.changes.enumerated()), id: \.offset) { _, change in
                PluginChangeRow(change: change)
            }
            ForEach(review.warnings, id: \.self) { warning in
                Label(PluginSettings.showOneLineControls(warning), systemImage: "exclamationmark.triangle")
                    .textStyle(.caption).foregroundStyle(XumColor.warning)
            }
            if !review.notApplied.isEmpty { PluginNotAppliedRows(items: review.notApplied) }
            Text(PluginSettings.reviewCommits(review, mode: mode)).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
            HStack {
                Button(busy ? (mode == .update ? "Updating…" : "Approving…") : (mode == .update ? "Apply update" : "Approve components"), action: onConfirm)
                    .buttonStyle(.borderedProminent)
                    .disabled(busy || locked)
                Button("Cancel", action: onCancel)
                    .buttonStyle(.bordered)
                    .disabled(busy)
            }
        } header: { SettingsHeader(title) }
    }
}

/// One review row: its summary and its Before and After texts, each shown in full.
private struct PluginChangeRow: View {
    let change: PluginCapabilityChange

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(change.summary).textStyle(.caption).foregroundStyle(XumColor.contentPrimary)
            if let before = change.before { labeled("Before", before) }
            if let after = change.after { labeled("After", after) }
        }
        .padding(.vertical, 4)
    }

    private func labeled(_ label: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
            ReviewTextBox(text: text)
        }
    }
}

private struct PluginNotAppliedSection: View {
    let items: [PluginNotApplied]

    var body: some View {
        if !items.isEmpty {
            Section { PluginNotAppliedRows(items: items) }
        }
    }
}

private struct PluginNotAppliedRows: View {
    let items: [PluginNotApplied]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Not applied in Xum (\(items.count))").textStyle(.caption).fontWeight(.medium).foregroundStyle(XumColor.contentPrimary)
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                Text(PluginText.inline([(item.part + " ", false), (item.name, true), (": \(item.reason)", false)]))
                    .textStyle(.caption)
            }
        }
    }
}

// MARK: - Hooks

/// The hooks.json review of one plugin (PluginHooksPanel.tsx). Each hook shows its full
/// definition before Trust; there is no way to trust several at once.
struct PluginHooksView: View {
    @Environment(AppModel.self) private var model
    @State private var hooks: PluginHooksModel

    init(name: String) { _hooks = State(initialValue: PluginHooksModel(name: name)) }

    var body: some View {
        List {
            Section {
                Text(PluginSettings.hooksIntro(hooks.data)).textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
                if hooks.busy {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Loading hooks…").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
                ForEach([hooks.loadError, hooks.error].compactMap { $0 }, id: \.self) { message in
                    Text(message).textStyle(.caption).foregroundStyle(XumColor.destructive)
                }
            }
            if let fileReview = hooks.data?.fileReview {
                Section {
                    Text("Read every file before you trust this plugin's first hook: a command hook can run any of them.")
                        .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    ForEach(Array(fileReview.changes.enumerated()), id: \.offset) { _, change in PluginChangeRow(change: change) }
                } header: { SettingsHeader("Files (\(fileReview.changes.count))") }
            }
            if let data = hooks.data {
                if data.hooks.isEmpty {
                    Section { Text("No hooks.json hooks.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary) }
                }
                ForEach(data.hooks) { hook in
                    Section {
                        PluginHookRow(hook: hook, busy: hooks.busy) { state in
                            Task { await hooks.decide(hook, state, model.serverSettings) }
                        }
                    }
                }
                if !data.warnings.isEmpty {
                    Section {
                        ForEach(data.warnings, id: \.self) { warning in
                            Text(PluginSettings.showOneLineControls(warning)).textStyle(.caption).foregroundStyle(XumColor.warning)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Hooks")
        .navigationBarTitleDisplayMode(.inline)
        .task { await hooks.load(model.serverSettings) }
    }
}

private struct PluginHookRow: View {
    let hook: PluginHook
    let busy: Bool
    let onDecide: (PluginHookTrust) -> Void

    var body: some View {
        let note = PluginSettings.hookStatusNote(hook)
        let summary = PluginSettings.describeHandler(hook.handler)
        VStack(alignment: .leading, spacing: 6) {
            FlowLayout(spacing: 8) {
                Text(PluginSettings.showOneLineControls(hook.event)).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary)
                if let matcher = hook.matcher {
                    Text("matcher \(PluginSettings.showOneLineControls(matcher))").textStyle(.code, size: 13).foregroundStyle(XumColor.contentSecondary)
                }
                if note == nil, let review = hook.review {
                    Text(PluginSettings.reviewLabel(review)).textStyle(.caption).foregroundStyle(reviewColor(review))
                }
            }
            Text(summary).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
            if let detail = PluginSettings.hookDetail(hook.handler) {
                ReviewTextBox(text: detail.text).accessibilityLabel("Hook \(detail.noun)")
            }
            Text(PluginSettings.showOneLineControls(hook.source)).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            if hook.handler.isCursor {
                Text(PluginSettings.cursorHookRemoteNote).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
            if let note {
                Text(note).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            } else {
                decision(summary)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private func decision(_ summary: String) -> some View {
        if hook.review != .trusted {
            if hook.review == .changed {
                Text("This hook changed since your last decision. Read it again before you trust it.")
                    .textStyle(.caption).foregroundStyle(XumColor.warning)
            }
            if hook.handler.isCursorCommand {
                Text("Once trusted, this hook runs a shell command on this computer as you, without a sandbox. It can read and change any file you can.")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
        HStack {
            if hook.review != .trusted {
                Button("Trust") { onDecide(.trusted) }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy)
                    .accessibilityLabel("Trust \(hook.event) hook \(summary)")
            }
            if hook.review != .disabled {
                Button("Turn off") { onDecide(.disabled) }
                    .buttonStyle(.bordered)
                    .disabled(busy)
                    .accessibilityLabel("Turn off \(hook.event) hook \(summary)")
            }
        }
    }

    private func reviewColor(_ review: PluginHook.Review) -> Color {
        switch review {
        case .trusted: XumColor.success
        case .disabled: XumColor.contentSecondary
        case .new, .changed: XumColor.warning
        }
    }
}

// MARK: - Manage components

struct PluginComponentsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var components: PluginComponentsModel
    let onSaved: () async -> Void

    init(name: String, onSaved: @escaping () async -> Void) {
        _components = State(initialValue: PluginComponentsModel(name: name))
        self.onSaved = onSaved
    }

    var body: some View {
        let s = model.serverSettings
        List {
            Section {
                Text("Manage components from the installed version\(components.inventory.map { " · \($0.lockedSha.prefix(12))" } ?? ""). No remote fetch.")
                    .textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
                Text("Removing imports keeps source files, plugin data, and workspace MCP settings. Uninstall is separate.")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                if components.busy {
                    Text(components.inventory == nil ? "Loading components…" : "Saving components…").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                if let error = components.error {
                    Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
                }
                if components.saved {
                    Text("Component selection saved.").textStyle(.caption).foregroundStyle(XumColor.success)
                }
            }
            if let inventory = components.inventory {
                PluginComponentChooser(skills: inventory.skills, mcpServers: inventory.mcpServers, selected: components.selected,
                                       imported: components.imported, disabled: components.busy, onChange: components.select)
                Section {
                    Text("\(components.changes.added) to add · \(components.changes.removed) to remove")
                        .textStyle(.caption).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
                    if components.selected.count == 0 {
                        Text("No skills or MCP servers will be imported. The plugin stays installed.")
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
            Section {
                HStack {
                    if components.inventory != nil {
                        Button("Save changes") { Task { await components.save(s, onSaved: onSaved) } }
                            .buttonStyle(.borderedProminent)
                            .disabled(!components.canSave)
                    } else {
                        Button("Retry inventory") { Task { await components.retry(s) } }
                            .buttonStyle(.borderedProminent)
                            .disabled(components.busy)
                    }
                    Button(components.saved ? "Done" : "Cancel") { dismiss() }
                        .buttonStyle(.bordered)
                        .disabled(components.busy)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Manage components")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(components.busy)
        .task { await components.load(s) }
    }
}

/// Skills and MCP servers to import, with Select all and Clear per group (ComponentChooser).
/// Only these two groups are selective: the rest of the package installs whatever is picked.
private struct PluginComponentChooser: View {
    let skills: [PluginPreviewSkill]
    let mcpServers: [PluginPreviewMcpServer]
    let selected: PluginImports
    /// Set when managing an installed tree.
    let imported: PluginImports?
    let disabled: Bool
    let onChange: (PluginImports) -> Void

    private struct Entry {
        let name: String
        let detail: String?
        let directives: [String]
        let ruleType: String?
    }

    var body: some View {
        ForEach(PluginComponentGroup.allCases, id: \.self) { group in
            let entries = entries(group)
            let chosen = selected[group]
            let count = entries.filter { chosen.contains($0.name) }.count
            Section {
                HStack {
                    Button("Select all") { change(group, entries.map(\.name)) }
                        .disabled(disabled || count == entries.count)
                    Button("Clear") { change(group, []) }
                        .disabled(disabled || chosen.isEmpty)
                }
                .buttonStyle(.bordered)
                if entries.isEmpty {
                    Text("None available").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                ForEach(entries, id: \.name) { entry in
                    let on = chosen.contains(entry.name)
                    Button {
                        change(group, on ? chosen.filter { $0 != entry.name } : chosen + [entry.name])
                    } label: {
                        row(entry, on: on, imported: imported?[group].contains(entry.name) == true)
                    }
                    .buttonStyle(.plain)
                    .disabled(disabled)
                    .accessibilityLabel(entry.name)
                    .accessibilityValue(on ? "Selected" : "Not selected")
                }
            } header: {
                SettingsHeader("\(group.label) (\(count) of \(entries.count) selected)")
            } footer: {
                if group == .mcpServers {
                    SettingsFooter(imported != nil
                        ? "New MCP imports need workspace opt-in. Re-adding a server honors its saved workspace enablement."
                        : "Importing MCP servers only makes them available; they stay disabled until enabled per workspace.")
                }
            }
        }
    }

    private func entries(_ group: PluginComponentGroup) -> [Entry] {
        switch group {
        case .skills: skills.map { Entry(name: $0.name, detail: $0.description, directives: $0.directives, ruleType: $0.ruleType) }
        case .mcpServers: mcpServers.map { Entry(name: $0.serverName, detail: "\($0.transport) · \($0.summary)", directives: [], ruleType: nil) }
        }
    }

    private func change(_ group: PluginComponentGroup, _ names: [String]) {
        var next = selected
        next[group] = names
        onChange(next)
    }

    private func row(_ entry: Entry, on: Bool, imported: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: on ? "checkmark.square.fill" : "square")
                .foregroundStyle(on ? XumColor.contentLink : XumColor.contentSecondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(PluginText.inline([(entry.name, true)]
                    + (PluginSettings.ruleTypeLabel(entry.ruleType).map { [(" · \($0)", false)] } ?? [])
                    + (imported ? [(" · imported", false)] : [])))
                    .textStyle(.caption)
                if let detail = entry.detail, !detail.isEmpty {
                    Text(detail).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                if !entry.directives.isEmpty {
                    Text("Runs these commands when invoked, only while the Skill dynamic context injection experiment is on:")
                        .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    ForEach(Array(entry.directives.enumerated()), id: \.offset) { _, command in
                        Text(command).textStyle(.code, size: 12).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }
}

// MARK: - Add plugin

/// Add plugin: source, then the consent preview (or a marketplace's entries), then Install.
struct AddPluginView: View {
    /// The backup queue's line above the form, with its Skip.
    struct QueueHeader {
        let text: String
        let name: String
        let onSkip: () -> Void
    }

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var add: PluginAddModel
    private let queueHeader: QueueHeader?
    private let onCancel: (() -> Void)?
    private let onInstalled: () -> Void

    init(seed: PluginBackupEntry? = nil, queueHeader: QueueHeader? = nil, onCancel: (() -> Void)? = nil, onInstalled: @escaping () -> Void) {
        _add = State(initialValue: PluginAddModel(seed: seed))
        self.queueHeader = queueHeader
        self.onCancel = onCancel
        self.onInstalled = onInstalled
    }

    var body: some View {
        let s = model.serverSettings
        List {
            if let header = queueHeader {
                Section {
                    HStack(alignment: .firstTextBaseline) {
                        Text("\(header.text)\(Text(header.name).foregroundStyle(XumColor.contentPrimary))")
                            .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                        Spacer()
                        Button("Skip", action: header.onSkip).buttonStyle(.borderless).disabled(add.busy)
                    }
                }
            }
            if add.preview == nil, let listing = add.marketplace {
                PluginMarketplaceSections(add: add, listing: listing, initialEntry: add.previewedEntry)
            } else if let preview = add.preview {
                PluginInstallMethodSection(add: add, preview: preview)
                if add.cliChosen {
                    PluginSkillsCliSections(source: add.input.trimmingCharacters(in: .whitespacesAndNewlines),
                                            skills: preview.skillsCliSkills) { add.backToSource() }
                } else {
                    PluginPreviewConsentSections(add: add, preview: preview) {
                        Task { if await add.install(s) { onInstalled() } }
                    }
                }
            } else {
                sourceForm(s)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("Add plugin")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { if let onCancel { onCancel() } else { dismiss() } }.disabled(add.busy)
            }
        }
        // A backup queue ends only through Cancel, so installs it made are still reported.
        .interactiveDismissDisabled(add.busy || queueHeader != nil)
        .task { await add.previewBackedUp(s) }
    }

    @ViewBuilder private func sourceForm(_ s: ServerSettingsStore) -> some View {
        Section {
            field("Git URL or owner/repo",
                  placeholder: "e.g., owner/repo, owner/repo/path/to/plugin, owner/repo@v1.2.0, or https://github.com/owner/repo.git",
                  text: $add.input, s)
            field("Branch, tag, or commit SHA (optional, defaults to the default branch)",
                  placeholder: "e.g., main, v1.2.0, or a full 40-character SHA", text: $add.ref, s)
            // Full URLs (GitLab, self-hosted, SSH, file) cannot carry a folder in the source
            // field, so monorepo folders need their own field.
            field("Plugin folder in the repository (optional, for monorepos)", placeholder: "e.g., packages/my-plugin", text: $add.subpath, s)
        }
        if let error = add.error {
            Section { PluginNotice(text: error, tone: .error) }
        }
        Section {
            Button { Task { await add.preview(nil, s) } } label: {
                ProgressLabel(title: add.busy ? "Fetching…" : "Preview", systemImage: "magnifyingglass", busy: add.busy)
            }
            .disabled(!add.canPreview)
        }
    }

    private func field(_ title: String, placeholder: String, text: Binding<String>, _ s: ServerSettingsStore) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            TextField(placeholder, text: text, axis: .vertical)
                .textStyle(.code, size: 14)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.go)
                .onSubmit { Task { await add.preview(nil, s) } }
                .disabled(add.busy)
        }
        .padding(.vertical, 4)
    }
}

/// Reinstalls the plugins of a settings backup, one install review at a time (BackupInstallQueue
/// in PluginsSettingsSection.tsx). Each plugin gets its own Add plugin form (a new id resets it),
/// and nothing installs until the user confirms that plugin's preview.
private struct PluginBackupQueueView: View {
    @State private var queue: PluginBackupQueue
    let onFinish: (_ installedAny: Bool) -> Void

    init(entries: [PluginBackupEntry], onFinish: @escaping (_ installedAny: Bool) -> Void) {
        _queue = State(initialValue: PluginBackupQueue(entries))
        self.onFinish = onFinish
    }

    var body: some View {
        if let entry = queue.current {
            AddPluginView(seed: entry,
                          queueHeader: .init(text: queue.header, name: entry.name, onSkip: { leave(installed: false) }),
                          onCancel: { finish(queue.close) },
                          onInstalled: { leave(installed: true) })
                .id(queue.index)
        }
    }

    private func leave(installed: Bool) { finish(queue.next(installed: installed)) }

    private func finish(_ step: PluginBackupQueue.Step) {
        if case .finished(let installedAny) = step { onFinish(installedAny) }
    }
}

/// The entries of a marketplace repository: pick one plugin, then preview it with the normal
/// consent review. Builds that Xum cannot install are listed, disabled, with the reason.
private struct PluginMarketplaceSections: View {
    @Environment(AppModel.self) private var model
    let add: PluginAddModel
    let listing: PluginMarketplaceListing
    @State private var picked: Int?
    @State private var clicked: PluginMarketplaceFile?

    init(add: PluginAddModel, listing: PluginMarketplaceListing, initialEntry: String?) {
        self.add = add
        self.listing = listing
        _picked = State(initialValue: PluginSettings.initialPick(listing.entries, again: initialEntry))
    }

    var body: some View {
        let s = model.serverSettings
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Label(listing.name, systemImage: "storefront").textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Text("\(PluginSettings.marketplaceFilesLabel(listing)) · \(listing.entries.count == 1 ? "1 plugin" : "\(listing.entries.count) plugins")")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                if let description = listing.description {
                    Text(description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                Text("\(PluginSettings.displayRepoUrl(listing.source.url)) @ \(listing.source.ref) · \(listing.lockedSha.prefix(12))\(listing.owner.map { " · by \($0)" } ?? "")")
                    .textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
            }
        }
        Section {
            ForEach(Array(listing.entries.enumerated()), id: \.offset) { index, entry in
                Button {
                    picked = index
                    add.clearError()
                } label: { entryRow(entry, checked: picked == index) }
                    .buttonStyle(.plain)
                    .disabled(add.busy || !entry.pickable)
                    .opacity(entry.pickable ? 1 : 0.6)
                    .accessibilityAddTraits(picked == index ? .isSelected : [])
            }
        } header: { SettingsHeader("Pick one plugin to install") }
        if !listing.warnings.isEmpty || add.error != nil {
            Section {
                ForEach(listing.warnings, id: \.self) { Text($0).textStyle(.caption).foregroundStyle(XumColor.warning) }
                if let error = add.error { PluginNotice(text: error, tone: .error) }
            }
        }
        Section {
            if let index = picked, listing.entries.indices.contains(index) {
                let entry = listing.entries[index]
                ForEach(entry.builds, id: \.file) { build in
                    Button {
                        clicked = build.file
                        Task { await add.preview(PluginSettings.entrySelector(entry, build), s) }
                    } label: {
                        let fetching = add.busy && (entry.builds.count == 1 || clicked == build.file)
                        ProgressLabel(title: fetching ? "Fetching…" : PluginSettings.previewLabel(entry, build), systemImage: "eye", busy: fetching)
                    }
                    .disabled(add.busy || !build.installable)
                }
            } else {
                Button("Preview") {}.disabled(true)
            }
            ForEach(listing.methods, id: \.key) { method in
                Button("Install the repository as \(method.label)") { Task { await add.preview(method, s) } }
                    .disabled(add.busy)
            }
            Button { add.backFromMarketplace() } label: { Label("Back", systemImage: "arrow.left") }
                .disabled(add.busy)
        }
    }

    private func entryRow(_ entry: PluginMarketplaceEntry, checked: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: checked ? "largecircle.fill.circle" : "circle")
                .foregroundStyle(checked ? XumColor.contentLink : XumColor.contentSecondary)
            VStack(alignment: .leading, spacing: 2) {
                FlowLayout(spacing: 8) {
                    Text(entry.name).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary)
                    if entry.builds.count == 1 { buildFacts(entry.builds[0]) }
                }
                if let description = entry.description {
                    Text(description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                if entry.builds.count == 1 {
                    buildReason(entry.builds[0])
                } else {
                    ForEach(entry.builds, id: \.file) { build in
                        FlowLayout(spacing: 8) {
                            Text(build.file.build).textStyle(.meta).foregroundStyle(XumColor.contentPrimary)
                            buildFacts(build)
                        }
                        buildReason(build)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder private func buildFacts(_ build: PluginMarketplaceBuild) -> some View {
        if let count = build.skillCount {
            Text(count == 1 ? "1 skill" : "\(count) skills").textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
        }
        Text(build.source).textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
    }

    @ViewBuilder private func buildReason(_ build: PluginMarketplaceBuild) -> some View {
        if let reason = build.reason {
            Text(reason).textStyle(.caption).foregroundStyle(XumColor.warning)
        }
    }
}

/// The Install as choice; nothing when only one choice fits.
private struct PluginInstallMethodSection: View {
    @Environment(AppModel.self) private var model
    let add: PluginAddModel
    let preview: PluginInstallPreview

    private static let cliKey = "skills-cli"

    var body: some View {
        let cliOffered = add.cliOffered
        if PluginSettings.installMethodChoicesShown(methods: preview.methods, cliOffered: cliOffered) {
            let current = add.cliChosen ? Self.cliKey : preview.method.key
            Section {
                ForEach(preview.methods, id: \.key) { method in
                    choice(method.label, checked: current == method.key) {
                        if method.key == preview.method.key {
                            add.pickCurrentMethod()
                        } else {
                            Task { await add.pickMethod(method, model.serverSettings) }
                        }
                    }
                }
                if cliOffered {
                    choice("Skills CLI", checked: current == Self.cliKey) { add.pickCli() }
                }
            } header: { SettingsHeader("Install as") }
        }
    }

    private func choice(_ label: String, checked: Bool, action: @escaping () -> Void) -> some View {
        Button {
            // A pick while a preview or install runs is ignored.
            if !add.busy { action() }
        } label: {
            HStack {
                Text(label).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                if checked { Image(systemName: "checkmark").foregroundStyle(XumColor.contentLink) }
            }
        }
        .accessibilityAddTraits(checked ? .isSelected : [])
    }
}

/// The consent preview of a managed install: everything the plugin will contribute, before
/// anything is written (PreviewConsent).
private struct PluginPreviewConsentSections: View {
    let add: PluginAddModel
    let preview: PluginInstallPreview
    let onInstall: () -> Void

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                FlowLayout(spacing: 6) {
                    Text(preview.manifest.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    if let version = preview.manifest.version {
                        Text("v\(version)").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                    PluginBadge(text: preview.method.label, tone: .accent)
                    PluginBadge(text: "\(preview.source.refType) · \(preview.lockedSha.prefix(12))", tone: .muted)
                }
                if let description = preview.manifest.description {
                    Text(description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                if let info = preview.manifest.interface { PluginInterfaceDetails(info: info) }
                Text(sourceLine).textStyle(.meta).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
            }
        }
        if !preview.warnings.isEmpty {
            Section {
                ForEach(preview.warnings, id: \.self) { warning in
                    Label(PluginSettings.showOneLineControls(warning), systemImage: "exclamationmark.triangle")
                        .textStyle(.caption).foregroundStyle(XumColor.warning)
                }
            }
        }
        PluginComponentChooser(skills: preview.skills, mcpServers: preview.mcpServers, selected: add.selected, imported: nil,
                               disabled: add.busy, onChange: { add.selected = $0 })
        Section {
            Text((add.selected.count == 0 ? "No skills or MCP servers selected. " : "")
                + "Selection does not affect agents, workflows, slash commands, or hooks below: these remain part of the install, "
                + "even when neither group is selected. Skipped files stay on disk; this is not a filesystem sandbox.")
                .textStyle(.caption).foregroundStyle(XumColor.warning)
        }
        PluginPreviewDisclosures(preview: preview)
        if let error = add.error {
            Section { PluginNotice(text: error, tone: .error) }
        }
        if let reason = preview.installBlockedReason {
            // A name collision blocks only this method; the Install as choice stays usable.
            Section { PluginNotice(text: "Xum cannot install this as \(preview.method.label). \(reason)", tone: .error) }
        }
        Section {
            Button(action: onInstall) {
                ProgressLabel(title: add.busy ? "Installing…" : "Install", systemImage: "arrow.down.to.line", busy: add.busy)
            }
            .disabled(add.busy || preview.installBlockedReason != nil)
            Button { add.backToSource() } label: { Label("Back", systemImage: "arrow.left") }
                .disabled(add.busy)
        }
    }

    private var sourceLine: String {
        "\(PluginSettings.displayRepoUrl(preview.source.url))\(PluginSettings.subpathSuffix(preview.source.subpath)) @ \(preview.source.ref) → \(preview.targetPath)"
            + (preview.manifest.authorName.map { " · by \($0)" } ?? "") + (preview.manifest.license.map { " · \($0)" } ?? "")
    }
}

/// Agents, workflows, slash commands, reviewed definitions, hooks and files of a consent preview:
/// the import choice does not cover them.
private struct PluginPreviewDisclosures: View {
    let preview: PluginInstallPreview

    var body: some View {
        if !preview.agents.isEmpty {
            Section {
                Text(PluginText.inline(agentRuns + [(": become agent definitions. An agent in Claude Code or Cursor format (no Xum-only field such as base) "
                    + "becomes a hidden sub-agent with Exec's tools, narrowed only by its Claude Code tools or disallowedTools list. Unless that list "
                    + "removes Bash, it can run shell commands, which can change any file. A list of only Read, Grep, Glob and LS that names Grep, Glob "
                    + "or LS also gets the shell, for search. readonly: true removes only the file edit and task tools.", false)]))
                    .textStyle(.caption)
            } header: { SettingsHeader("Agents (\(preview.agents.count))") }
        }
        if !preview.workflows.isEmpty {
            Section {
                Text(PluginText.inline(list(preview.workflows) + [(": executable workflow scripts, invokable after install.", false)]))
                    .textStyle(.caption)
            } header: { SettingsHeader("Workflows (\(preview.workflows.count))") }
        }
        if !preview.slashCommands.isEmpty {
            Section {
                ForEach(preview.slashCommands, id: \.name) { command in
                    Text(PluginText.inline([("/\(command.name)", true)] + (command.description.map { [(": \($0)", false)] } ?? [])))
                        .textStyle(.caption)
                }
            } header: { SettingsHeader("Slash commands (\(preview.slashCommands.count))") }
        }
        if !preview.reviewedComponents.isEmpty {
            Section {
                Text("Installing approves these exact definitions. If one changes later, it does not load until you review it again.")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                ForEach(Array(preview.reviewedComponents.enumerated()), id: \.offset) { _, item in
                    DisclosureGroup {
                        ReviewTextBox(text: item.detail)
                    } label: {
                        Text(PluginText.inline([("\(PluginSettings.reviewedKindLabel(item.kind)) ", false), (item.name, true)])).textStyle(.caption)
                    }
                }
            } header: { SettingsHeader("Reviewed definitions (\(preview.reviewedComponents.count))") }
        }
        if !preview.codexHooks.isEmpty {
            Section {
                Text(PluginSettings.hooksRunNote(preview.codexHooks)).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                ForEach(preview.codexHooks) { hook in
                    Text(PluginText.inline(hookRuns(hook))).textStyle(.caption)
                }
            } header: { SettingsHeader("hooks.json hooks (\(preview.codexHooks.count))") }
        }
        if let hook = preview.hook {
            Section {
                // Executable code that loads automatically: consent must say so.
                Text(PluginText.inline([(hook.path, true), (": runs sandboxed on every agent request and can observe, rewrite, or block tool calls"
                    + (hook.toolGrants.isEmpty ? " (no tool visibility granted)" : " for: \(hook.toolGrants.joined(separator: ", "))") + ".", false)]))
                    .textStyle(.caption)
            } header: { SettingsHeader("Hooks") }
        }
        if !preview.fileChanges.isEmpty {
            Section {
                Text("A command hook of this plugin can run any of these files.").textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                ForEach(Array(preview.fileChanges.enumerated()), id: \.offset) { _, change in PluginChangeRow(change: change) }
            } header: { SettingsHeader("Files (\(preview.fileChanges.count))") }
        }
        PluginNotAppliedSection(items: preview.notApplied)
    }

    private var agentRuns: [(String, Bool)] {
        preview.agents.enumerated().flatMap { index, agent in
            (index > 0 ? [(", ", false)] : []) + [(agent, true)] + (PluginSettings.readonlyAgentNote(preview, agent).map { [(" \($0)", false)] } ?? [])
        }
    }

    private func list(_ names: [String]) -> [(String, Bool)] {
        names.enumerated().flatMap { index, name in (index > 0 ? [(", ", false)] : []) + [(name, true)] }
    }

    private func hookRuns(_ hook: PluginHook) -> [(String, Bool)] {
        let note = PluginSettings.hookStatusNote(hook)
        var tail = ": \(PluginSettings.describeHandler(hook.handler))"
        if let note { tail += ". \(note)" }
        if hook.handler.isCursor { tail += "\(note == nil ? "." : "") \(PluginSettings.cursorHookRemoteNote)" }
        return [(PluginSettings.showOneLineControls(hook.event), true)]
            + (hook.matcher.map { [(" (\(PluginSettings.showOneLineControls($0)))", true)] } ?? [])
            + [(tail, false)]
    }
}

/// The Skills CLI method: pick skills, then copy the command and run it in a terminal. Xum does
/// not run the CLI.
private struct PluginSkillsCliSections: View {
    @Environment(AppModel.self) private var model
    @State private var cli: PluginSkillsCliModel
    let onBack: () -> Void

    init(source: String, skills: [String], onBack: @escaping () -> Void) {
        _cli = State(initialValue: PluginSkillsCliModel(source: source, skills: skills))
        self.onBack = onBack
    }

    var body: some View {
        Section {
            PluginNotice(text: "The skills CLI copies the skills into ~/.agents/skills, where they load like skills you copied there by hand. "
                + "Xum does not run the CLI, and it does not review, update or remove these skills.", tone: .warning)
        }
        Section {
            HStack {
                Button("Select all") { cli.setSelected(cli.skills) }
                    .disabled(cli.loading || cli.selected.count == cli.skills.count)
                Button("Clear") { cli.setSelected([]) }
                    .disabled(cli.loading || cli.selected.isEmpty)
            }
            .buttonStyle(.bordered)
            ForEach(cli.skills, id: \.self) { name in
                let on = cli.selected.contains(name)
                Button { cli.toggle(name, !on) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: on ? "checkmark.square.fill" : "square")
                            .foregroundStyle(on ? XumColor.contentLink : XumColor.contentSecondary)
                        Text(name).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary)
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(cli.loading)
                .accessibilityLabel(name)
                .accessibilityValue(on ? "Selected" : "Not selected")
            }
        } header: { SettingsHeader("Skills (\(cli.selected.count) of \(cli.skills.count) selected)") }
        if let command = cli.command {
            Section {
                Text("Run this command in a terminal, from your home folder. Inside a project, npx would prefer a skills package from that project's node_modules.")
                    .textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                Text(command).textStyle(.code, size: 12).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                Button { UIPasteboard.general.string = command } label: { Label("Copy", systemImage: "doc.on.doc") }
            }
        }
        if let error = cli.error {
            Section { PluginNotice(text: error, tone: .error) }
        }
        Section {
            Button { Task { await cli.show(model.serverSettings) } } label: {
                ProgressLabel(title: "Show command (\(cli.selected.count))", systemImage: "terminal", busy: cli.loading)
            }
            .disabled(cli.loading || cli.selected.isEmpty)
            Button(action: onBack) { Label("Back", systemImage: "arrow.left") }
        }
    }
}

// MARK: - Shared pieces

/// OpenAI `interface` metadata as plain text; links are https only and open in the browser.
private struct PluginInterfaceDetails: View {
    @Environment(\.colorScheme) private var colorScheme
    let info: PluginInterface

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            if let image = logo {
                Image(uiImage: image).resizable().scaledToFit().frame(width: 32, height: 32).clipShape(RoundedRectangle(cornerRadius: 4))
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("\(info.displayName) · by \(info.developerName)").textStyle(.caption).foregroundStyle(XumColor.contentPrimary)
                Text(info.shortDescription).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                if !info.capabilities.isEmpty {
                    FlowLayout(spacing: 4) {
                        ForEach(info.capabilities, id: \.self) { PluginBadge(text: $0, tone: .muted) }
                    }
                }
                if !info.links.isEmpty {
                    HStack(spacing: 12) {
                        ForEach(info.links, id: \.label) { link in
                            Link(destination: link.url) { Label(link.label, systemImage: "arrow.up.right.square") }
                                .textStyle(.meta)
                                .buttonStyle(.borderless)
                        }
                    }
                }
            }
        }
    }

    private var logo: UIImage? {
        guard let url = info.logoDataURL(dark: colorScheme == .dark), let comma = url.firstIndex(of: ","),
              let data = Data(base64Encoded: String(url[url.index(after: comma)...])) else { return nil }
        return UIImage(data: data)
    }
}

private struct PluginBadge: View {
    enum Tone { case muted, accent, warning, error }

    let text: String
    let tone: Tone

    var body: some View {
        Text(text)
            .textStyle(.meta)
            .foregroundStyle(foreground)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(background, in: RoundedRectangle(cornerRadius: 4))
    }

    private var foreground: Color {
        switch tone {
        case .muted: XumColor.contentPrimary
        case .accent: XumColor.contentLink
        case .warning: XumColor.warning
        case .error: XumColor.destructive
        }
    }

    private var background: Color {
        switch tone {
        case .muted: XumColor.surfaceTertiary
        case .accent: XumColor.surfaceSky
        case .warning: XumColor.surfaceOrange
        case .error: XumColor.surfaceDestructive
        }
    }
}

private struct PluginNotice: View {
    enum Tone { case success, warning, error }

    let text: String
    let tone: Tone

    var body: some View {
        Label {
            Text(text).textStyle(.callout).foregroundStyle(color).textSelection(.enabled)
        } icon: {
            Image(systemName: icon).foregroundStyle(color)
        }
    }

    private var color: Color {
        switch tone {
        case .success: XumColor.success
        case .warning: XumColor.warning
        case .error: XumColor.destructive
        }
    }

    private var icon: String {
        switch tone {
        case .success: "checkmark.circle"
        case .warning: "exclamationmark.triangle"
        case .error: "xmark.circle"
        }
    }
}

private struct ProgressLabel: View {
    let title: String
    let systemImage: String
    let busy: Bool

    var body: some View {
        HStack {
            Label(title, systemImage: systemImage)
            Spacer()
            if busy { ProgressView() }
        }
    }
}

/// Inline text with monospace runs for names, so a name and its sentence wrap as one paragraph.
private enum PluginText {
    static func inline(_ runs: [(String, Bool)]) -> AttributedString {
        runs.reduce(into: AttributedString()) { out, run in
            var part = AttributedString(run.0)
            part.foregroundColor = run.1 ? XumColor.contentPrimary : XumColor.contentSecondary
            if run.1 { part.font = XumTextStyle.code.font(size: 13) }
            out += part
        }
    }
}

/// A full review text: monospace, untruncated, selectable, and scrollable past a few hundred
/// points. UITextView keeps a long definition cheap to lay out and lets the user read all of it.
struct ReviewTextBox: UIViewRepresentable {
    let text: String
    var maxHeight: CGFloat = 280

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = true
        view.dataDetectorTypes = []
        view.backgroundColor = UIColor(XumColor.surfacePrimary)
        view.textColor = UIColor(XumColor.contentPrimary)
        view.font = UIFont(name: XumFonts.Face.codeRegular.rawValue, size: 12) ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
        view.textContainerInset = UIEdgeInsets(top: 6, left: 4, bottom: 6, right: 4)
        view.layer.cornerRadius = 6
        view.layer.borderWidth = 1
        view.layer.borderColor = UIColor(XumColor.border).cgColor
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        if view.text != text { view.text = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 320
        let fit = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: min(fit.height, maxHeight))
    }
}

/// Lays its children out left to right and wraps them onto new lines, like the web's flex-wrap rows.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews)
        return CGSize(width: rows.map(\.width).max() ?? 0, height: rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, rows.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews) {
            var x = bounds.minX
            for index in row.items {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2), proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height))
                x += min(size.width, bounds.width) + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var items: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, _ subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            let itemWidth = min(size.width, width)
            if !rows[rows.count - 1].items.isEmpty, rows[rows.count - 1].width + spacing + itemWidth > width {
                rows.append(Row())
            }
            var row = rows[rows.count - 1]
            row.width += (row.items.isEmpty ? 0 : spacing) + itemWidth
            row.height = max(row.height, size.height)
            row.items.append(index)
            rows[rows.count - 1] = row
        }
        return rows.filter { !$0.items.isEmpty }
    }
}
