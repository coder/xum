import SwiftUI

/// Server > Backup (BackupSection.tsx): back up portable settings to a git repository, preview
/// both directions and restore, with every approval the web asks for in the web's order.
struct BackupSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var draft = BackupSettings.Draft()
    @State private var saved = BackupSettings.Draft()
    @State private var loaded = false
    /// The last settings read succeeded. iOS has no config stream, so each repository action
    /// re-reads the settings first instead of trusting a snapshot another window may have changed.
    @State private var fresh = false
    @State private var reading = false
    @State private var readVersion = 0
    @State private var action: Action?
    @State private var saveError: String?
    @State private var flow = BackupFlow()
    @State private var confirmRestore = false
    @State private var pluginReview: PluginReviewHandoff?

    /// The missing plugins handed to Settings > Plugins, where each one gets its install review.
    private struct PluginReviewHandoff: Hashable {
        let id = UUID()
        let entries: [JSONValue]

        static func == (a: Self, b: Self) -> Bool { a.id == b.id }
        func hash(into h: inout Hasher) { h.combine(id) }
    }

    enum Action { case save, validate, preview, push, restore }

    private var s: ServerSettingsStore { model.serverSettings }
    private var dirty: Bool { draft != saved }
    private var busy: Bool { action != nil || reading }
    private var actionsDisabled: Bool { busy || dirty || !fresh || !saved.configured }

    var body: some View {
        ServerSettingsPage(title: "Backup", load: { _ = await refresh() }) { s in
            if loaded {
                content(artifactsEnabled: s.experiment(Experiment.artifacts))
            } else {
                Section { Text("Loading backup settings...").textStyle(.callout).foregroundStyle(XumColor.contentSecondary) }
            }
        }
        .navigationDestination(item: $pluginReview) { PluginsSettingsView(backup: $0.entries) }
        .alert("Restore settings backup?", isPresented: $confirmRestore) {
            Button("Cancel", role: .cancel) {}
            Button("Restore settings", role: .destructive) { Task { await restore() } }
        } message: {
            Text("This overwrites local files and portable preferences that are present in the backup. Local-only files are kept.\n\nXum will create a safety snapshot first, but restoring can immediately change settings in open windows.")
        }
    }

    // MARK: Sections

    @ViewBuilder private func content(artifactsEnabled: Bool) -> some View {
        Section {
            Label {
                Text("Settings backup is experimental. It may change or be removed in a future release; use it carefully.")
            } icon: { Image(systemName: "exclamationmark.triangle") }
                .textStyle(.caption)
                .foregroundStyle(XumColor.warning)
        }
        repositorySections(artifactsEnabled: artifactsEnabled)
        accessSection
        previewSection
        if flow.secretScanBlocked {
            Section {
                Toggle(isOn: $flow.overrideSecretScan) {
                    SettingTitle(title: "Override secret scan",
                                 detail: "Publish the exact files listed in the error above. If they change before you back up, this resets so you can read the new list.")
                }
                .toggleStyle(.xumSwitch)
                .disabled(busy)
                .keyboardShortcut("o", modifiers: [.control, .option])
            } footer: { SettingsFooter("Leave this off unless you have read the listed files and intend to publish them.") }
        }
        if flow.actionError != nil || flow.statusMessage != nil {
            Section {
                if let e = flow.actionError { Text(e).textStyle(.caption).foregroundStyle(XumColor.destructive).textSelection(.enabled) }
                if let m = flow.statusMessage { Text(m).textStyle(.caption).foregroundStyle(XumColor.success).textSelection(.enabled) }
            }
        }
        if let removal = flow.pluginRemoval { removalSection(removal) }
        Section {
            Button { Task { await push() } } label: {
                Label(action == .push ? "Backing up..." : "Back up now", systemImage: "icloud.and.arrow.up")
            }
            .disabled(actionsDisabled)
            .keyboardShortcut("b", modifiers: [.control, .option])
            Button(role: .destructive) { Task { await openRestore() } } label: {
                Label(action == .restore ? "Restoring..." : "Restore", systemImage: "archivebox")
            }
            .disabled(actionsDisabled)
            .keyboardShortcut("r", modifiers: [.control, .option])
        }
        if !flow.commandApprovals.isEmpty { commandApprovalSection }
        if flow.projectBundleSkipped {
            Section {
                note("This backup carries a project bundle, but project backup is disabled here, so it was skipped. Enable “Include project list & project memories” and save to restore it.")
            }
        }
        skipped("Some pinned artifacts were left out:", flow.shelfSkipped)
        skipped("These backed-up files are skipped because their local path is a symlink:", flow.symlinkSkipped)
        pluginsSection(BackupSettings.shownPlugins(flow.plugins, dirty: dirty))
        if !flow.projectImports.isEmpty { importsSection }
        if !flow.importResults.isEmpty { importResultsSection }
    }

    @ViewBuilder private func repositorySections(artifactsEnabled: Bool) -> some View {
        Section {
            note("Back up portable Xum settings to a git repository using credentials already available on this machine.")
            field("Repository URL", "git@github.com:you/dotfiles.git", $draft.repoUrl)
                .settingsAnchor(.backupRepository)
            field("Branch", "main", $draft.branch)
            field("Subdirectory", "xum/", $draft.path)
        } header: { SettingsHeader("Settings backup") }
        Section {
            ForEach(BackupSettings.contentOptions(artifactsEnabled: artifactsEnabled), id: \.flag) { option in
                let parentOff = option.parent.map { !draft[$0] } ?? false
                Toggle(isOn: Binding(get: { draft[option.flag] && !parentOff }, set: { draft[option.flag] = $0 })) {
                    SettingTitle(title: option.label, detail: option.detail)
                }
                .toggleStyle(.xumSwitch)
                .disabled(busy || parentOff)
                .padding(.leading, option.parent == nil ? 0 : 24)
                .surfaceListRow(minHeight: option.detail == nil ? 50 : 64)
            }
        } header: { SettingsHeader("What to back up and restore").settingsAnchor(.backupContents) } footer: {
            SettingsFooter("Provider key files and dedicated secret files are never backed up. Anything selected here is copied as written; deselecting it later does not remove earlier copies from the repository's git history. Inside skills and memory, only documentation is published automatically; any other file waits for you to review it.")
        }
        Section {
            HStack {
                Button(action == .save ? "Saving..." : "Save settings") { Task { await save() } }
                    .primaryActionStyle(controlSize: .regular)
                    .disabled(busy || !dirty)
                    .keyboardShortcut("s", modifiers: [.control, .option])
                Spacer()
                if dirty { Text("Unsaved changes").textStyle(.caption).foregroundStyle(XumColor.warning) }
            }
            if let saveError { Text(saveError).textStyle(.caption).foregroundStyle(XumColor.destructive) }
        }
    }

    private var accessSection: some View {
        Section {
            HStack {
                note("Xum tries SSH, GitHub CLI credentials, then system git credentials.")
                Spacer()
                Button { Task { await validate() } } label: {
                    if action == .validate { ProgressView() } else { Label("Validate", systemImage: "arrow.clockwise") }
                }
                .buttonStyle(.bordered)
                .disabled(actionsDisabled)
                .keyboardShortcut("v", modifiers: [.control, .option])
                .settingsAnchor(.backupAccess)
            }
            if let v = flow.validation {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Credential used: \(BackupSettings.credentialLabel(v.credential))").textStyle(.caption).foregroundStyle(XumColor.contentPrimary)
                    note(v.empty ? "Empty repository, ready for the first backup." : "Repository is reachable.")
                }
            }
        } header: { SettingsHeader("Repository access") }
    }

    @ViewBuilder private var previewSection: some View {
        Section {
            HStack {
                note("Review what a backup would write and what a restore would change locally.")
                Spacer()
                Button("Preview changes") { Task { await preview() } }
                    .buttonStyle(.bordered)
                    .disabled(actionsDisabled)
                    .keyboardShortcut("e", modifiers: [.control, .option])
                    .settingsAnchor(.backupPreview)
            }
            if flow.preview == nil {
                note("Run a preview to compare both directions and see which MCP values stay local.")
            }
        } header: { SettingsHeader("Preview") }
        if let p = flow.preview {
            changeList("Backup to repository", empty: "No repository changes.", p.pushChanges, error: p.pushError)
            changeList("Restore to this device", empty: "No local changes.", p.restoreChanges)
            if !p.localOnlyFiles.isEmpty {
                Section {
                    ForEach(p.localOnlyFiles, id: \.self) { code($0) }
                } header: { SettingsHeader("Kept local-only files") }
            }
            Section {
                if !saved[.includeMcp] {
                    note("MCP server configuration is not in the backup, so all of it stays here.")
                } else if p.pushError != nil {
                    note("Not computed because the export preview failed.")
                } else if p.redactions.isEmpty {
                    note("Every MCP value is in the backup.")
                } else {
                    ForEach(p.redactions, id: \.self) { code($0) }
                }
            } header: { SettingsHeader("Kept on this device") }
        }
    }

    private func changeList(_ title: String, empty: String, _ changes: [BackupSettings.FileChange], error: String? = nil) -> some View {
        Section {
            if let error {
                Text(error).textStyle(.caption).foregroundStyle(XumColor.destructive)
            } else if changes.isEmpty {
                note(empty)
            } else {
                ForEach(Array(changes.enumerated()), id: \.offset) { _, c in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(c.status).textStyle(.code, size: 12).foregroundStyle(XumColor.contentLink).frame(width: 20, alignment: .leading)
                        Text(c.path).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    }
                }
            }
        } header: { SettingsHeader(title) }
    }

    private func removalSection(_ removal: BackupSettings.PluginRemoval) -> some View {
        Section {
            if let intro = removal.intro { note(intro) }
            ForEach(removal.names, id: \.self) { Text("• \($0)").textStyle(.caption).foregroundStyle(XumColor.contentPrimary) }
            if let n = removal.unreadableNote { note(n) }
            Button("Back up and remove", role: .destructive) { Task { await confirmRemoval() } }
                .disabled(busy)
                .keyboardShortcut("z", modifiers: [.control, .option])
        } header: { SettingsHeader("Remove plugins from the backup?") }
    }

    private var commandApprovalSection: some View {
        Section {
            Toggle(isOn: $flow.approveCommands) {
                SettingTitle(title: "Approve the listed executable MCP command changes",
                             detail: "Restoring writes these commands, and Xum runs them when the server starts. Restore is blocked until you approve them.")
            }
            .toggleStyle(.xumSwitch)
            .disabled(busy)
            .keyboardShortcut("a", modifiers: [.control, .option])
            ForEach(flow.commandApprovals, id: \.token) { a in
                VStack(alignment: .leading, spacing: 2) {
                    Text(a.path).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    Text(a.command).textStyle(.code, size: 13).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                }
            }
        }
    }

    @ViewBuilder private func skipped(_ intro: String, _ items: [String]?) -> some View {
        if let items, !items.isEmpty {
            Section {
                note(intro)
                ForEach(items, id: \.self) { note("• \($0)") }
            }
        }
    }

    @ViewBuilder private func pluginsSection(_ report: BackupSettings.PluginReport) -> some View {
        if report.skipped {
            Section {
                note("This backup carries a plugin list, but plugin backup is disabled here, so it was skipped. Enable “Agent plugins” and save to see it.")
            }
        } else if !report.rows.isEmpty || !report.warnings.isEmpty {
            Section {
                note("A restore never installs a plugin. Reviewing opens each missing plugin's install preview at the commit the backup pinned, and nothing installs until you confirm it.")
                if !report.warnings.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Part of the plugin list could not be read and was left out:")
                        ForEach(report.warnings, id: \.self) { Text("• \($0)") }
                    }
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.warning)
                }
                ForEach(report.rows, id: \.name) { pluginRow($0) }
                if report.rows.contains(where: { $0.status == .conflict }) {
                    note("A plugin marked “Name in use” is not offered: this machine already has another commit, another repository or folder, or a folder Xum does not manage, under that name.")
                }
                if report.rows.contains(where: \.previewedOverHttps) {
                    note("A review previews only https addresses. A plugin from an ssh source is previewed at the https address of the same host and path, so git never signs in with your SSH keys to a host this backup names.")
                }
                if report.rows.contains(where: \.addedByHand) {
                    note("A plugin marked “Add it yourself” has a source that a review does not preview: a non-https source with no https address, such as http or git, or an https URL that is not plain (one with a user, a query, an escape, or a host on this machine). To reinstall it, add its repository yourself in Settings → Plugins.")
                }
                let missing = BackupSettings.pluginsToReview(report)
                if !missing.isEmpty {
                    // Nothing installs here: the Plugins page previews each plugin and the user
                    // confirms each install (a backup never carries consent).
                    Button("Review and install (\(missing.count))") { reviewPlugins(missing) }
                        .disabled(busy)
                        .keyboardShortcut("y", modifiers: [.control, .option])
                }
            } header: { SettingsHeader("Plugins in this backup") }
        }
    }

    /// Not while a backup action runs, so a shortcut cannot leave the page mid-restore.
    private func reviewPlugins(_ missing: [JSONValue]) {
        guard !busy, !missing.isEmpty else { return }
        pluginReview = PluginReviewHandoff(entries: missing)
    }

    private func pluginRow(_ plugin: BackupSettings.PluginRow) -> some View {
        let badge = plugin.badge
        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text(plugin.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                Spacer()
                Text(badge.label)
                    .textStyle(.caption, size: 11)
                    .foregroundStyle(color(badge.tone))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .overlay(RoundedRectangle(cornerRadius: 4).stroke(color(badge.tone).opacity(0.4)))
            }
            note(plugin.location)
            Text(plugin.pin).textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary)
        }
    }

    private var importsSection: some View {
        Section {
            note("These backed-up projects are not registered here at their recorded paths. Nothing is written for them unless you approve an import: clone or locate the project directory yourself, enter its local path, and check the project. Approving registers the project and adds its memories without overwriting existing files.")
            ForEach(flow.projectImports, id: \.token) { candidate in
                let token = candidate.token
                VStack(alignment: .leading, spacing: 8) {
                    Toggle(isOn: Binding(get: { flow.selection(token).approved }, set: { flow.selections[token, default: .init()].approved = $0 })) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text(candidate.name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                                note(candidate.memoryFilesLabel)
                            }
                            note("Backed up from: \(candidate.sourcePath)")
                            if let remote = candidate.gitRemote { note("Remote: \(remote)") }
                        }
                    }
                    .toggleStyle(.xumSwitch)
                    .accessibilityLabel("Import project \(candidate.name)")
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Local project directory").textStyle(.caption).foregroundStyle(XumColor.contentPrimary)
                        // Never prefilled from the backup: the recorded path is repository-controlled.
                        TextField("Absolute path of the local checkout",
                                  text: Binding(get: { flow.selection(token).targetPath }, set: { flow.selections[token, default: .init()].targetPath = $0 }))
                            .textStyle(.code, size: 14)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .inputFieldChrome()
                    }
                }
                .disabled(busy)
                .padding(.vertical, 4)
            }
        } header: { SettingsHeader("Projects to reimport") }
    }

    private var importResultsSection: some View {
        Section {
            ForEach(Array(flow.importResults.enumerated()), id: \.offset) { _, r in
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(r.label): \(r.name) → \(r.targetPath)").textStyle(.caption).foregroundStyle(color(r.tone))
                    if let m = r.message { note(m) }
                    if !r.writtenFiles.isEmpty {
                        note("Added memory \(r.writtenFiles.count == 1 ? "file" : "files"): \(r.writtenFiles.joined(separator: ", "))")
                    }
                    if r.registered { note("Newly registered project") }
                    if !r.skippedFiles.isEmpty {
                        Text("Kept existing files with different content: \(r.skippedFiles.joined(separator: ", "))").textStyle(.caption).foregroundStyle(XumColor.warning)
                    }
                }
            }
        } header: { SettingsHeader("Project import results") } footer: {
            SettingsFooter("The safety snapshot does not cover imported memory files or project registrations. To undo an import, delete the added files\(flow.importResults.contains(where: \.registered) ? " and remove the projects marked as newly registered" : "").")
        }
    }

    // MARK: Pieces

    private func note(_ text: String) -> some View {
        Text(text).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
    }

    private func code(_ text: String) -> some View {
        Text(text).textStyle(.code, size: 12).foregroundStyle(XumColor.contentSecondary)
    }

    private func field(_ title: String, _ placeholder: String, _ text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
            TextField(placeholder, text: text)
                .textStyle(.code, size: 14)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .disabled(busy)
                .inputFieldChrome()
        }
        .padding(.vertical, 6)
    }

    private func color(_ tone: BackupSettings.Tone?) -> Color {
        switch tone {
        case .success: XumColor.success
        case .warning: XumColor.warning
        case .error: XumColor.destructive
        case nil: XumColor.contentLink
        }
    }

    // MARK: Calls

    /// Reads the saved settings: nil when the read failed, else whether they changed.
    private func refresh() async -> Bool? {
        readVersion += 1
        let version = readVersion
        reading = true
        defer { if version == readVersion { reading = false } }
        do {
            let v = try await s.perform(BackupCalls.getSettings)
            guard version == readVersion else { return nil }
            let next = v.object == nil ? BackupSettings.Draft() : BackupSettings.Draft(json: v)
            let r = BackupSettings.refreshed(draft: draft, saved: saved, next: next)
            draft = r.draft
            saved = next
            loaded = true
            fresh = true
            saveError = nil
            if r.changed {
                flow.settingsChanged()
                confirmRestore = false
            }
            return r.changed
        } catch {
            guard version == readVersion else { return nil }
            loaded = true
            fresh = false
            if !APIClient.isCancellation(error) { saveError = error.localizedDescription }
            return nil
        }
    }

    /// requireSavedSettings, after a fresh read of the saved settings.
    private func ensureReady() async -> Bool {
        guard let changed = await refresh(), !changed else {
            flow.actionError = "Backup settings changed; wait for them to refresh."
            return false
        }
        if !saved.configured {
            flow.actionError = "Save a repository before using backup actions."
            return false
        }
        if dirty {
            flow.actionError = "Save your changes before using backup actions."
            return false
        }
        return true
    }

    private func save() async {
        guard !busy else { return }
        if let missing = BackupSettings.missingFieldError(draft) {
            saveError = missing
            return
        }
        action = .save
        defer { action = nil }
        saveError = nil
        flow.begin()
        do {
            switch BackupSettings.result(try await s.performResult(BackupCalls.save(draft))) {
            case let .failure(e):
                saveError = e.text
            case let .success(data):
                let next = BackupSettings.Draft(json: data)
                draft = next
                saved = next
                flow.saved()
                // The save response may already be stale: re-read before acting on it.
                _ = await refresh()
            }
        } catch {
            saveError = error.localizedDescription
        }
    }

    /// One repository action at a time, on the saved settings as just re-read.
    private func run(_ kind: Action, _ body: (BackupSettings.Draft) async throws -> Void) async {
        guard action == nil, !reading else { return }
        action = kind
        defer { action = nil }
        guard await ensureReady() else { return }
        do {
            try await body(saved.request(artifactsEnabled: s.experiment(Experiment.artifacts)))
        } catch {
            flow.actionError = error.localizedDescription
        }
    }

    private func validate() async {
        await run(.validate) { request in
            flow.beginValidate()
            switch BackupSettings.result(try await s.performResult(BackupCalls.validate(request))) {
            case let .failure(e): flow.actionError = e.text
            case let .success(data): flow.validated(data)
            }
        }
    }

    private func preview() async {
        await run(.preview) { request in
            flow.beginPreview()
            switch BackupSettings.result(try await s.performResult(BackupCalls.preview(request))) {
            case let .failure(e): flow.actionError = e.text
            case let .success(data): flow.previewed(BackupSettings.Preview(data))
            }
        }
    }

    private func push() async {
        await run(.push) { request in
            flow.begin()
            switch BackupSettings.result(try await s.performResult(flow.pushCall(request))) {
            case let .failure(e): flow.pushFailed(e)
            case let .success(data): flow.pushed(BackupSettings.PushResult(data))
            }
        }
    }

    private func confirmRemoval() async {
        guard !busy, flow.confirmPluginRemoval() else { return }
        await push()
    }

    private func openRestore() async {
        guard !busy else { return }
        guard await ensureReady() else { return }
        confirmRestore = true
    }

    private func restore() async {
        await run(.restore) { request in
            flow.begin()
            switch BackupSettings.result(try await s.performResult(flow.restoreCall(request))) {
            case let .failure(e): flow.restoreFailed(e)
            case let .success(data): flow.restored(BackupSettings.RestoreResult(data))
            }
        }
    }
}
