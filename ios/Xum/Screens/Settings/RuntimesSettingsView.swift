import SwiftUI

/// Server > Runtimes (RuntimesSection.tsx with ArchiveBehaviorSettings and DefaultProjectDirSetting).
struct RuntimesSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var projects: JSONValue?
    @State private var scope = ""
    @State private var cleanupProject: String?
    @State private var availability: JSONValue?
    @State private var availabilityLoading = false
    @State private var coderInfo: JSONValue?
    @State private var defaultDir: String?
    @State private var defaultDirFailed = false
    @State private var actionError: String?
    /// Runtime writes not yet read back, per scope ("" is All), like the web's override cache.
    /// Every request sends the whole enablement map, so a toggle made while an earlier one saves
    /// must build on it, or it sends the old value back.
    @State private var pending: [String: (token: Int, body: [String: JSONValue])] = [:]
    @State private var pendingToken = 0

    private var s: ServerSettingsStore { model.serverSettings }

    var body: some View {
        ServerSettingsPage(title: "Runtimes", load: reloadAll) { s in
            let list = RuntimeSettings.projects(projects)
            let projectPath: String? = scope.isEmpty ? nil : scope
            let globalConfig = RuntimeSettings.withPending(s.config, pending[""]?.body)
            let global = RuntimeSettings.enablement(globalConfig?["runtimeEnablement"])
            let globalDefault = RuntimeSettings.Isolation(globalConfig?["defaultIsolation"])
            let project = projectPath.map { p in
                RuntimeSettings.projectState(RuntimeSettings.withPending(list.first { $0.path == p }?.config, pending[p]?.body),
                                             global: global, globalDefault: globalDefault)
            }
            let overrideOn = project?.overrideEnabled == true
            let effective = overrideOn ? project!.enablement : global
            let effectiveDefault = overrideOn ? project!.defaultIsolation : globalDefault
            let rowsDisabled = projectPath != nil && !overrideOn
            Section {
                Picker(selection: $scope) {
                    Text("All").tag("")
                    ForEach(list, id: \.path) { Text(($0.path as NSString).lastPathComponent).tag($0.path) }
                } label: { SettingTitle(title: "Scope", detail: "Manage runtimes globally or per project.") }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 64)
                    .settingsAnchor(.runtimeScope)
                if let projectPath {
                    SettingSwitch(title: "Override project settings", isOn: overrideOn) { on in
                        await write(RuntimeSettings.overrideToggle(on, projectPath: projectPath, global: global, globalDefault: globalDefault))
                    }
                    SettingTextField(title: "VS Code workspace file",
                                     detail: "Path of a .code-workspace file kept in sync with this project's active worktrees (absolute, ~, or relative to the project). Leave empty to disable.",
                                     placeholder: "e.g. ~/my-project.code-workspace",
                                     value: list.first { $0.path == projectPath }?.config["codeWorkspaceSyncPath"]?.string ?? "") { v in
                        await write(RuntimeCalls.codeWorkspaceSync(projectPath, v))
                    }
                }
            }
            if let actionError { Section { SettingsFooter(actionError).foregroundStyle(XumColor.destructive) } }
            defaultIsolationSection(projectPath: projectPath, effective: effective, current: effectiveDefault, disabled: rowsDisabled)
            rowsSection("Project isolation", "Where workspaces run. Local is always available.", RuntimeSettings.projectRows,
                        anchor: .projectIsolation,
                        projectPath: projectPath, global: global, globalDefault: globalDefault, project: project, effective: effective, disabled: rowsDisabled)
            rowsSection("Workspace isolation", "How each workspace is separated from the others.", RuntimeSettings.workspaceRows,
                        anchor: .workspaceIsolation,
                        projectPath: projectPath, global: global, globalDefault: globalDefault, project: project, effective: effective, disabled: rowsDisabled)
            if let projectPath, effective["coder"] != false, coderInfo?["state"]?.string == "available" {
                CoderDefaultsSection(projectPath: projectPath)
            }
            archiveSection(s)
            cleanupSection()
            Section {
                SettingTextField(title: "Default project directory", detail: "Parent folder for new projects and cloned repositories",
                                 placeholder: "~/.xum/projects", value: defaultDir ?? "") { v in
                    // After a failed read an empty value would clear the saved directory.
                    if defaultDirFailed, v.trimmed.isEmpty { return }
                    await write(RuntimeCalls.setDefaultProjectDir(v))
                    defaultDir = try? await s.perform(RuntimeCalls.getDefaultProjectDir).string
                }
                .disabled(defaultDir == nil && !defaultDirFailed)
                .settingsAnchor(.defaultProjectDir)
            } header: { SettingsHeader("Projects") }
        }
        .task(id: scope) { await loadScope() }
    }

    @ViewBuilder private func defaultIsolationSection(projectPath: String?, effective: [String: Bool], current: RuntimeSettings.Isolation?,
                                                      disabled: Bool) -> some View {
        let shown = RuntimeSettings.resolveEnabled(current ?? RuntimeSettings.defaultIsolation, effective) ?? RuntimeSettings.defaultIsolation
        Section {
            SettingPicker(title: "Project",
                          options: RuntimeSettings.projectIsolations.filter { RuntimeSettings.projectEnabled(effective, $0) }
                            .map { SettingOption(value: $0, label: RuntimeSettings.projectLabels[$0] ?? $0) },
                          selection: shown.project) { v in
                await write(RuntimeSettings.defaultIsolationChange(.init(project: v, workspace: shown.workspace), projectPath: projectPath, effective: effective))
            }
            SettingPicker(title: "Workspace",
                          options: RuntimeSettings.workspaceIsolations.filter { RuntimeSettings.workspaceEnabled(effective, $0) }.map { w in
                              let reason = RuntimeSettings.unsupportedReason(.init(project: shown.project, workspace: w))
                              return SettingOption(value: w, label: (RuntimeSettings.workspaceLabels[w] ?? w) + (reason == nil ? "" : " (not yet supported)"))
                          },
                          selection: shown.workspace) { v in
                await write(RuntimeSettings.defaultIsolationChange(.init(project: shown.project, workspace: v), projectPath: projectPath, effective: effective))
            }
        } header: { SettingsHeader("Default isolation").settingsAnchor(.defaultIsolation) } footer: {
            SettingsFooter(projectPath == nil ? "Where new workspaces run, and how they are isolated."
                : "Where new workspaces in this project run, and how they are isolated.")
        }
        .disabled(disabled)
    }

    @ViewBuilder private func rowsSection(_ title: String, _ description: String, _ rows: [RuntimeSettings.RowSpec], anchor: SettingsRowAnchor,
                                          projectPath: String?,
                                          global: [String: Bool], globalDefault: RuntimeSettings.Isolation?, project: RuntimeSettings.ProjectState?,
                                          effective: [String: Bool], disabled: Bool) -> some View {
        let enabledWorkspaces = RuntimeSettings.workspaceIsolations.filter { RuntimeSettings.workspaceEnabled(effective, $0) }.count
        Section {
            ForEach(rows, id: \.id) { row in
                let on = effective[row.id] != false
                let lastOn = RuntimeSettings.workspaceRows.contains(row) && on && enabledWorkspaces <= 1
                SettingSwitch(title: row.label, detail: detail(row, projectPath: projectPath, lastOn: lastOn && !disabled), isOn: on) { v in
                    guard let call = RuntimeSettings.toggle(row.id, v, projectPath: projectPath, global: global, globalDefault: globalDefault,
                                                            project: project) else { return }
                    await write(call)
                }
                .disabled(disabled || lastOn)
                if let option = row.option {
                    if let projectPath {
                        let mode = option.mode
                        SettingTextField(title: option.label, placeholder: option.placeholder,
                                         value: RuntimeSettings.lastRuntimeConfig(s.preferences, projectPath)?[mode]?[option.field]?.string ?? "") { v in
                            let patch = RuntimeSettings.optionPatch(s.preferences, projectPath: projectPath, mode: mode, field: option.field,
                                                                    value: v.trimmed.isEmpty ? .null : .string(v.trimmed))
                            await s.send(SettingsCalls.preferences(patch)) { c in c = c.mergePatched(with: ["userPreferences": patch]) }
                        }
                    }
                }
            }
        } header: { SettingsHeader(title).settingsAnchor(anchor) } footer: { SettingsFooter(description) }
    }

    private func detail(_ row: RuntimeSettings.RowSpec, projectPath: String?, lastOn: Bool) -> String {
        var parts = [row.description]
        if projectPath == nil {
            if let o = row.option { parts.append("Options: \(o.summary)") } else if row.id == "coder" { parts.append("Options: Coder workspace template") }
        } else if row.id == "coder" {
            if coderInfo == nil { parts.append("Checking...") } else if let r = RuntimeSettings.coderUnavailableReason(coderInfo) { parts.append("Unavailable: \(r)") }
        } else if availabilityLoading {
            parts.append("Checking...")
        } else if let a = availability?[row.id], a["available"]?.bool == false {
            parts.append("Unavailable: \(a["reason"]?.string ?? "")")
        }
        if lastOn { parts.append("At least one workspace isolation must be enabled.") }
        return parts.joined(separator: "\n")
    }

    @ViewBuilder private func archiveSection(_ s: ServerSettingsStore) -> some View {
        let coder = s.config?["coderWorkspaceArchiveBehavior"]?.string ?? "stop"
        let worktree = s.config?["worktreeArchiveBehavior"]?.string ?? "keep"
        Section {
            SettingPicker(title: "Coder workspace on archive",
                          detail: "Action to take on dedicated Coder workspaces when archiving a chat. Delete is permanent.",
                          options: RuntimeSettings.coderArchiveOptions, selection: coder) { v in
                await s.send(RuntimeCalls.archiveBehavior(coder: v, worktree: worktree)) { c in
                    c = c.mergePatched(with: ["coderWorkspaceArchiveBehavior": .string(v)])
                }
            }
            .settingsAnchor(.coderArchive)
            SettingPicker(title: "Worktree archive behavior",
                          detail: "Control whether archived xum-managed worktrees stay on disk, are deleted, or are snapshotted so they can be restored on unarchive.",
                          options: RuntimeSettings.worktreeArchiveOptions, selection: worktree) { v in
                await s.send(RuntimeCalls.archiveBehavior(coder: coder, worktree: v)) { c in
                    c = c.mergePatched(with: ["worktreeArchiveBehavior": .string(v)])
                }
            }
            .settingsAnchor(.worktreeArchive)
        } header: { SettingsHeader("Archiving") } footer: { SettingsFooter("Applies to every project.") }
    }

    @ViewBuilder private func cleanupSection() -> some View {
        let choices = model.list?.creatableProjects ?? []
        let selection = scope.isEmpty ? cleanupProject : scope
        if let project = choices.first(where: { $0.path == selection }) ?? (scope.isEmpty ? choices.first : nil) {
            Section {
                if scope.isEmpty {
                    Picker("Project", selection: Binding(get: { project.path }, set: { cleanupProject = $0 })) {
                        ForEach(choices) { Text($0.name).tag($0.path) }
                    }
                    .pickerStyle(.menu).tint(XumColor.contentSecondary).surfaceListRow(minHeight: 50)
                }
                CleanupPolicyRows(projectPath: project.path, store: s).id(project.path)
            } header: { SettingsHeader("Kept-checkout cleanup").settingsAnchor(.worktreeCleanup) } footer: {
                SettingsFooter("Runs .xum/cleanup in archived worktrees. The script runs with your permissions. Only enable it for projects you trust.")
            }
        }
    }

    private func reloadAll() async {
        async let p = try? s.perform(RuntimeCalls.listProjects)
        async let d = try? s.perform(RuntimeCalls.getDefaultProjectDir)
        let (projects, dir) = await (p, d)
        self.projects = projects
        defaultDir = dir?.string
        defaultDirFailed = dir?.string == nil
        await loadScope()
    }

    private func loadScope() async {
        availability = nil
        coderInfo = nil
        guard !scope.isEmpty else { return }
        availabilityLoading = true
        async let a = try? s.perform(RuntimeCalls.availability(scope))
        async let c = try? s.perform(RuntimeCalls.coderInfo)
        let (av, info) = await (a, c)
        availability = av
        availabilityLoading = false
        coderInfo = info ?? ["state": "unavailable", "reason": ["kind": "error", "message": "Could not check the Coder CLI"]]
    }

    /// A write that also changes the project list re-reads it, as the web's `syncProjects` does.
    private func write(_ call: SettingsCall) async {
        var held: (scope: String, token: Int)?
        if call.procedure == RuntimeCalls.updateEnablementProcedure, let body = call.body?.object {
            let scope = body["projectPath"]?.string ?? ""
            pendingToken += 1
            pending[scope] = (pendingToken, (pending[scope]?.body ?? [:]).merging(body) { $1 })
            held = (scope, pendingToken)
        }
        await s.send(call)
        actionError = nil
        if let p = try? await s.perform(RuntimeCalls.listProjects) { projects = p }
        // Only the last write of a scope clears it: an earlier one reads back before the rest saved.
        if let held, pending[held.scope]?.token == held.token { pending[held.scope] = nil }
        // New Chat reads the app's shared project configs (the web's syncProjects).
        await model.list?.syncProjects()
    }
}

private struct CleanupPolicyRows: View {
    let projectPath: String
    let store: ServerSettingsStore
    @State private var mode: WorktreeCleanupMode?
    @State private var hours: Int?
    @State private var loadError: String?
    @State private var saving = false

    var body: some View {
        Group {
            if let mode {
                SettingPicker(title: "Run cleanup", options: WorktreeCleanupMode.allCases.map { SettingOption(value: $0.rawValue, label: $0.label) },
                              selection: mode.rawValue) { value in
                    if let next = WorktreeCleanupMode(rawValue: value) { await save(next, hours) }
                }
                if mode == .idle {
                    SettingTextField(title: "Idle hours", detail: "Leave empty to keep the idle trigger off.",
                                     placeholder: "Off", value: hours.map(String.init) ?? "", keyboard: .numbersAndPunctuation) { text in
                        let next = WorktreeCleanupMode.hours(text.trimmed)
                        guard text.trimmed.isEmpty || next != nil else { store.saveError = WorktreeCleanupMode.hoursError; return }
                        await save(mode, next)
                    }
                }
            } else if let loadError {
                SettingsFooter(loadError).foregroundStyle(XumColor.destructive)
                Button("Try Again") { self.loadError = nil }
            } else {
                ProgressView().task { await load() }
            }
        }
        .disabled(saving)
    }

    private func load() async {
        do {
            let result = try await store.perform(CompactionSettings.getIdleCleanup(projectPath))
            guard let value = result["mode"]?.string, let mode = WorktreeCleanupMode(rawValue: value),
                  let hours = result["hours"] else { throw APIError.decoding }
            guard !Task.isCancelled else { return }
            self.mode = mode
            self.hours = WorktreeCleanupMode.hours(hours)
        } catch {
            if !Task.isCancelled { loadError = error.localizedDescription }
        }
    }

    private func save(_ mode: WorktreeCleanupMode, _ hours: Int?) async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let call = try CompactionSettings.setIdleCleanup(projectPath, hours: hours, mode: mode)
            if await store.send(call) {
                self.mode = mode
                self.hours = hours
            }
        } catch {
            store.saveError = error.localizedDescription
        }
    }
}

/// The Coder row's remembered workspace (CoderControls in project scope): new from a template and
/// preset, or an existing workspace. Mode memory stays with the creation flow.
struct CoderDefaultsSection: View {
    @Environment(AppModel.self) private var model
    let projectPath: String
    @State private var templates: [JSONValue]?
    @State private var workspaces: [JSONValue]?
    @State private var presets: [JSONValue]?
    @State private var listError: String?

    private var s: ServerSettingsStore { model.serverSettings }
    private var saved: RuntimeSettings.CoderConfig {
        RuntimeSettings.CoderConfig(RuntimeSettings.lastRuntimeConfig(s.preferences, projectPath)?["ssh"]?["coderConfig"])
    }

    var body: some View {
        let config = saved
        Section {
            SettingPicker(title: "Mode", options: [SettingOption(value: "new", label: "Create a new Coder workspace from a template"),
                                                    SettingOption(value: "existing", label: "Connect to an existing Coder workspace")],
                          selection: config.existingWorkspace ? "existing" : "new") { v in
                var next = config
                next.existingWorkspace = v == "existing"
                await save(next)
            }
            if config.existingWorkspace {
                SettingPicker(title: "Workspace",
                              options: [SettingOption(value: "", label: workspaces == nil ? "Loading..." : "Select a workspace")]
                                + (workspaces ?? []).compactMap { w in w["name"]?.string.map { SettingOption(value: $0, label: "\($0) (\(w["templateDisplayName"]?.string ?? w["templateName"]?.string ?? ""))") } },
                              selection: config.workspaceName ?? "") { v in
                    var next = config
                    next.workspaceName = v.isEmpty ? nil : v
                    await save(next)
                }
            } else {
                SettingPicker(title: "Template",
                              options: [SettingOption(value: "", label: templates == nil ? "Loading..." : "Select a template")]
                                + (templates ?? []).compactMap(Self.templateOption),
                              selection: config.template.map { Self.templateKey($0, config.templateOrg) } ?? "") { v in
                    var next = config
                    let t = (templates ?? []).first { Self.templateOption($0)?.value == v }
                    next.template = t?["name"]?.string
                    next.templateOrg = t?["organizationName"]?.string
                    next.preset = nil
                    await save(next)
                }
                if let presets, !presets.isEmpty {
                    SettingPicker(title: "Preset",
                                  options: presets.compactMap { p in p["name"]?.string.map { SettingOption(value: $0, label: $0) } },
                                  selection: config.preset ?? presets.first { $0["isDefault"]?.bool == true }?["name"]?.string ?? "") { v in
                        var next = config
                        next.preset = v
                        await save(next)
                    }
                }
            }
            if let listError { SettingsFooter(listError).foregroundStyle(XumColor.destructive) }
        } header: { SettingsHeader("Coder workspace") }
        .task(id: projectPath) { await loadLists() }
        .task(id: "\(config.template ?? "")|\(config.templateOrg ?? "")") { await loadPresets(config) }
    }

    static func templateKey(_ name: String, _ org: String?) -> String { "\(org ?? "")/\(name)" }

    static func templateOption(_ t: JSONValue) -> SettingOption? {
        guard let name = t["name"]?.string else { return nil }
        let org = t["organizationName"]?.string
        // The CLI lists an unset display name as "".
        let display = t["displayName"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? name
        let label = display + (org.map { " (\($0))" } ?? "")
        return SettingOption(value: templateKey(name, org), label: label)
    }

    private func loadLists() async {
        async let t = try? s.perform(RuntimeCalls.coderTemplates)
        async let w = try? s.perform(RuntimeCalls.coderWorkspaces)
        let (tr, wr) = await (t, w)
        templates = tr?["templates"]?.array ?? []
        workspaces = wr?["workspaces"]?.array ?? []
        listError = tr?["ok"]?.bool == false ? tr?["error"]?.string : wr?["ok"]?.bool == false ? wr?["error"]?.string : nil
    }

    private func loadPresets(_ config: RuntimeSettings.CoderConfig) async {
        presets = nil
        guard let template = config.template, let r = try? await s.perform(RuntimeCalls.coderPresets(template: template, org: config.templateOrg)) else { return }
        presets = r["presets"]?.array ?? []
    }

    private func save(_ next: RuntimeSettings.CoderConfig) async {
        let patch = RuntimeSettings.optionPatch(s.preferences, projectPath: projectPath, mode: "ssh", field: "coderConfig", value: .object(next.json))
        await s.send(SettingsCalls.preferences(patch)) { c in c = c.mergePatched(with: ["userPreferences": patch]) }
    }
}
