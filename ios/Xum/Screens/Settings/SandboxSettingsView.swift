import SwiftUI

/// Server > Sandbox & limits (SandboxSection.tsx): the agent sandbox, resource limits and, while
/// the Artifacts experiment is on, CDN assets in artifacts.
struct SandboxSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var projects: [SandboxSettings.Project] = []
    @State private var sandbox: SandboxSettings.SandboxState?
    @State private var sandboxError: String?
    @State private var sandboxSaving = false
    @State private var sandboxProject: String?
    @State private var editingHosts = false

    @State private var limits: SandboxSettings.LimitsState?
    @State private var limitsError: String?
    @State private var limitsScope: String?
    @State private var drafts: [String: String] = [:]
    @State private var fieldErrors: [String] = []
    @FocusState private var focusedField: String?

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        ServerSettingsPage(title: "Sandbox & limits", load: reload) { s in
            sandboxSections
            limitsSection
            if s.experiment(Experiment.artifacts) {
                Section {
                    SettingSwitch(title: "Allow CDN assets in artifacts",
                                  detail: "HTML and SVG artifacts run in a sandbox whose content policy blocks network requests, except scripts, styles and fonts from a few public CDNs (cdnjs, unpkg, jsDelivr, jQuery, Tailwind) and Google Fonts. This is not a full network block: a hostile artifact could still leak data, for example through WebRTC or the paths of those CDN requests. Turn this off to block every CDN.",
                                  // Same default as SandboxedArtifactFrame and McpAppFrame.
                                  isOn: s.preference(SandboxSettings.artifactsCdnPath)?.bool ?? true) { on in
                        await s.setPreference(SandboxSettings.artifactsCdnPath, .bool(on))
                    }
                    .settingsAnchor(.artifactsCdn)
                } header: { SettingsHeader("Artifacts") } footer: { SettingsFooter("Shown while the Artifacts experiment is on.") }
            }
        }
        .sheet(isPresented: $editingHosts) {
            if let sandbox {
                AllowedHostsEditor(state: sandbox, disabled: sandboxSaving) { hosts in
                    await saveSandbox(SandboxCalls.allowedHosts(hosts))
                }
            }
        }
    }

    // MARK: Agent sandbox

    @ViewBuilder private var sandboxSections: some View {
        let state = sandbox
        let busy = state == nil || sandboxSaving
        let disabled = busy || state?.supported == false
        Section {
            SettingSwitch(title: "Run agent commands in a sandbox", detail: "Writes stay in the workspace. Credentials stay hidden.",
                          isOn: state?.enabled == true) { on in
                await saveSandbox(SandboxCalls.set(["enabled": .bool(on)]))
            }
            .disabled(busy || state?.switchDisabled == true)
            .settingsAnchor(.agentSandbox)
            SettingPicker(title: "Network", detail: state?.network == "allowlist" ? state?.allowedHostsSummary : nil,
                          options: SandboxSettings.networkOptions, selection: state?.network ?? "allowlist") { v in
                await saveSandbox(SandboxCalls.set(["network": .string(v)]))
            }
            .disabled(disabled)
            Button("Edit hosts") { editingHosts = true }
                .disabled(disabled)
                .surfaceListRow(minHeight: 50)
        } header: { SettingsHeader("Agent sandbox") } footer: {
            VStack(alignment: .leading, spacing: 4) {
                SettingsFooter("macOS only. Applies to Local and Worktree workspaces.")
                if let note = state?.unsupportedNote { Text(note).textStyle(.caption).foregroundStyle(XumColor.warning) }
                if let sandboxError { Text(sandboxError).textStyle(.caption).foregroundStyle(XumColor.destructive) }
            }
        }
        if let project = projects.first(where: { $0.path == sandboxProject }) ?? projects.first {
            let mode = state?.projectMode(project.path) ?? "global"
            Section {
                Picker(selection: Binding(get: { project.path }, set: { sandboxProject = $0 })) {
                    ForEach(projects, id: \.path) { Text($0.name).tag($0.path) }
                } label: { SettingTitle(title: "Project") }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 50)
                    .disabled(busy)
                // Where the sandbox cannot run, a project can only leave On, like the switch.
                SettingPicker(title: "Agent sandbox for \(project.name)", options: SandboxSettings.projectModes, selection: mode) { v in
                    await saveSandbox(SandboxCalls.setProject(project.path, SandboxSettings.projectModePatch(v)))
                }
                .disabled(busy || (state?.supported == false && mode != "on"))
            } footer: { SettingsFooter("Global follows the setting above. On or Off applies to this project only.") }
        }
    }

    /// One save at a time, so the controls show the answer to the latest save.
    private func saveSandbox(_ call: SettingsCall) async {
        guard !sandboxSaving else { return }
        sandboxSaving = true
        defer { sandboxSaving = false }
        do {
            sandbox = try SandboxSettings.SandboxState(await s.perform(call))
            sandboxError = nil
        } catch {
            sandboxError = "Failed to save the agent sandbox setting: \(error.localizedDescription)"
        }
    }

    // MARK: Resource limits

    @ViewBuilder private var limitsSection: some View {
        let state = limits
        let project = projects.first { $0.path == limitsScope }
        let locked = state?.enabled != true
        Section {
            SettingSwitch(title: "Resource limits",
                          detail: "CPU and memory that all local agent commands share, on Linux with cgroup v2. A project can also get its own limit inside it. Empty means no limit.",
                          isOn: state?.enabled == true) { on in
                // A separate request, so a save of the fields still on its way is not undone.
                await sendLimits(SandboxCalls.setLimitsEnabled(on))
            }
            .disabled(state == nil || state?.switchDisabled == true)
            .settingsAnchor(.resourceLimits)
            if !projects.isEmpty {
                Picker(selection: Binding(get: { project?.path ?? "" }, set: { setLimitsScope($0.isEmpty ? nil : $0) })) {
                    Text("All projects").tag("")
                    ForEach(projects, id: \.path) { Text($0.name).tag($0.path) }
                } label: { SettingTitle(title: "Project") }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 50)
                    .disabled(state == nil)
            }
            ForEach(SandboxSettings.limitFields, id: \.field) { f in
                HStack {
                    Text(f.label).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary)
                    Spacer()
                    TextField("None", text: Binding(get: { drafts[f.field] ?? "" }, set: { drafts[f.field] = $0 }))
                        .keyboardType(.decimalPad)
                        .multilineTextAlignment(.trailing)
                        .textStyle(.code, size: 14)
                        .frame(maxWidth: 96)
                        .focused($focusedField, equals: f.field)
                    Text(f.unit).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).frame(width: 40, alignment: .leading)
                }
                .surfaceListRow(minHeight: 50)
                .disabled(state == nil || locked)
            }
            if let state {
                ForEach(Array(SandboxSettings.statusLines(state, project: project).enumerated()), id: \.offset) { _, line in
                    switch line {
                    case let .note(text, warning):
                        Text(text).textStyle(.caption).foregroundStyle(warning ? XumColor.warning : XumColor.contentSecondary)
                    case let .notApplied(text):
                        VStack(alignment: .leading, spacing: 6) {
                            Text(text).textStyle(.caption).foregroundStyle(XumColor.destructive)
                            // Saving the shared limit again re-applies every limit, the project limits too.
                            Button("Try again") { Task { await sendLimits(SandboxCalls.setLimits(state.limits)) } }
                        }
                    }
                }
            }
            ForEach(fieldErrors, id: \.self) { Text($0).textStyle(.caption).foregroundStyle(XumColor.destructive) }
            if let limitsError { Text(limitsError).textStyle(.caption).foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("Resource limits") }
        .onChange(of: focusedField) { old, _ in if old != nil { commitLimits() } }
    }

    private func setLimitsScope(_ scope: String?) {
        limitsScope = scope
        drafts = limits?.drafts(scope) ?? [:]
        fieldErrors = []
    }

    /// handleBlur: show why a draft is not a valid limit, or save both fields of the scope.
    private func commitLimits() {
        guard let limits, let change = SandboxSettings.changedLimits(drafts, limits, projectPath: limitsScope) else {
            fieldErrors = []
            return
        }
        switch change {
        case let .failure(errors): fieldErrors = errors.messages
        case let .success(l):
            fieldErrors = []
            let call = limitsScope.map { SandboxCalls.setProjectLimits($0, l) } ?? SandboxCalls.setLimits(l)
            Task { await sendLimits(call) }
        }
    }

    private func sendLimits(_ call: SettingsCall) async {
        do {
            applyLimits(SandboxSettings.LimitsState(try await s.perform(call)))
            limitsError = nil
        } catch {
            limitsError = "Failed to save agent resource limits: \(error.localizedDescription)"
        }
    }

    private func applyLimits(_ next: SandboxSettings.LimitsState) {
        drafts = SandboxSettings.appliedDrafts(limits == nil ? nil : drafts, old: limits, new: next, projectPath: limitsScope)
        limits = next
    }

    // MARK: Loading

    private func fetch(_ call: SettingsCall) async -> Result<JSONValue, Error> {
        do { return .success(try await s.perform(call)) } catch { return .failure(error) }
    }

    private func reload() async {
        async let p = try? s.perform(RuntimeCalls.listProjects)
        async let sb = fetch(SandboxCalls.get)
        async let l = fetch(SandboxCalls.getLimits)
        let (list, sandboxResult, limitsResult) = await (p, sb, l)
        projects = SandboxSettings.projects(list)
        // A project removed while the page is open falls back to the limit of all projects.
        if let scope = limitsScope, !projects.contains(where: { $0.path == scope }) { limitsScope = nil }
        switch sandboxResult {
        case let .success(v): sandbox = SandboxSettings.SandboxState(v); sandboxError = nil
        case let .failure(e): sandboxError = "Failed to load the agent sandbox setting: \(e.localizedDescription)"
        }
        switch limitsResult {
        case let .success(v):
            // Each load starts from the saved limits: an edit kept from before would look saved.
            let next = SandboxSettings.LimitsState(v)
            limits = next
            drafts = next.drafts(limitsScope)
            fieldErrors = []
            limitsError = nil
        case let .failure(e): limitsError = "Failed to load agent resource limits: \(e.localizedDescription)"
        }
    }
}


/// AllowedHostsEditor: one host per line, starting from the saved list on each open.
private struct AllowedHostsEditor: View {
    @Environment(\.dismiss) private var dismiss
    let state: SandboxSettings.SandboxState
    let disabled: Bool
    let save: ([String]?) async -> Void
    @State private var draft: String

    init(state: SandboxSettings.SandboxState, disabled: Bool, save: @escaping ([String]?) async -> Void) {
        self.state = state
        self.disabled = disabled
        self.save = save
        _draft = State(initialValue: (state.allowedHosts ?? SandboxSettings.defaultAllowedHosts).joined(separator: "\n"))
    }

    var body: some View {
        NavigationStack {
            TextEditor(text: $draft)
                .textStyle(.code, size: 14)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal)
                .accessibilityLabel("Allowed hosts, one per line")
                .disabled(disabled)
                .navigationTitle("Allowed hosts")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save hosts") {
                            let hosts = SandboxSettings.parseHosts(draft)
                            dismiss()
                            Task { await save(hosts) }
                        }
                        .disabled(disabled)
                    }
                    ToolbarItem(placement: .bottomBar) {
                        // Removing the field follows the default list, also when a later version changes it.
                        Button("Use defaults") {
                            dismiss()
                            Task { await save(nil) }
                        }
                        .disabled(disabled || state.allowedHosts == nil)
                    }
                }
        }
    }
}

/// Server > Project trust (SecuritySection.tsx).
struct ProjectTrustSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var projects: [SandboxSettings.Project] = []
    @State private var pendingPath: String?

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        ServerSettingsPage(title: "Project trust", load: reload) { _ in
            Section {
                if projects.isEmpty {
                    Text("No projects added yet.").textStyle(.callout).foregroundStyle(XumColor.contentSecondary)
                }
                ForEach(projects, id: \.path) { p in
                    // The web names each project by its last path component here, not its display name.
                    let name = (p.path as NSString).lastPathComponent
                    HStack(spacing: 12) {
                        Image(systemName: p.trusted ? "checkmark.shield" : "shield.slash")
                            .foregroundStyle(p.trusted ? XumColor.success : XumColor.contentSecondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name).textStyle(.rowTitle).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                            Text(p.path).textStyle(.caption).foregroundStyle(XumColor.contentSecondary).lineLimit(1).truncationMode(.middle)
                        }
                        Spacer()
                        Button(pendingPath == p.path ? "Saving..." : p.trusted ? "Revoke trust" : "Trust") {
                            Task { await toggle(p) }
                        }
                        .buttonStyle(.bordered)
                        .disabled(pendingPath != nil)
                        .accessibilityLabel("\(p.trusted ? "Revoke trust for" : "Trust") \(name)")
                    }
                    .surfaceListRow(minHeight: 56)
                }
            } header: { SettingsHeader("Trusted projects").settingsAnchor(.trustedProjects) } footer: {
                SettingsFooter("Trusted projects can run hooks and scripts from the repository. Untrusted projects have all hook and script execution disabled for security.")
            }
        }
    }

    private func reload() async {
        if let list = try? await s.perform(RuntimeCalls.listProjects) { projects = SandboxSettings.projects(list, topLevelOnly: false) }
    }

    /// Best effort, as on the web: the re-read list shows the saved state.
    private func toggle(_ p: SandboxSettings.Project) async {
        guard pendingPath == nil else { return }
        pendingPath = p.path
        _ = try? await s.perform(SandboxCalls.setTrust(p.path, !p.trusted))
        await reload()
        // New Chat's trust prompt reads the app's shared project configs.
        await model.list?.syncProjects()
        pendingPath = nil
    }
}
