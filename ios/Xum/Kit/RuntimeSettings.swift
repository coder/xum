import Foundation

/// Settings > Runtimes (RuntimesSection.tsx, types/isolation.ts, useRuntimeEnablement.ts,
/// ArchiveBehaviorSettings.tsx, DefaultProjectDirSetting.tsx).
enum RuntimeSettings {
    struct Isolation: Equatable {
        var project: String
        var workspace: String

        var json: JSONValue { ["project": .string(project), "workspace": .string(workspace)] }

        init(project: String, workspace: String) {
            self.project = project
            self.workspace = workspace
        }

        /// normalizeIsolationChoice.
        init?(_ v: JSONValue?) {
            guard let p = v?["project"]?.string, let w = v?["workspace"]?.string,
                  RuntimeSettings.projectIsolations.contains(p), RuntimeSettings.workspaceIsolations.contains(w) else { return nil }
            self.init(project: p, workspace: w)
        }
    }

    static let projectIsolations = ["local", "ssh", "coder"]
    static let workspaceIsolations = ["none", "worktree", "docker", "devcontainer"]
    static let defaultIsolation = Isolation(project: "local", workspace: "worktree")
    static let enablementIds = ["local", "worktree", "ssh", "coder", "docker", "devcontainer"]

    struct RowSpec: Equatable {
        let id: String
        let label: String
        let description: String
        /// The option a project remembers for this row (RUNTIME_OPTION_FIELDS), and its mode.
        var option: (field: String, label: String, placeholder: String, summary: String, mode: String)?

        static func == (a: RowSpec, b: RowSpec) -> Bool { a.id == b.id }
    }

    static let projectRows = [
        RowSpec(id: "ssh", label: "SSH", description: "A remote host",
                option: ("host", "Host", "user@host", "Host (user@host)", "ssh")),
        RowSpec(id: "coder", label: "Coder", description: "Coder workspace via the Coder CLI"),
    ]

    static let workspaceRows = [
        RowSpec(id: "local", label: "None", description: "Work in the project directory"),
        RowSpec(id: "worktree", label: "Worktree", description: "A git worktree per workspace"),
        RowSpec(id: "docker", label: "Docker", description: "A container per workspace",
                option: ("image", "Image", "node:20", "Image name (e.g. node:20)", "docker")),
        RowSpec(id: "devcontainer", label: "Dev container", description: "Built from devcontainer.json",
                option: ("configPath", "Config", ".devcontainer/devcontainer.json", "Config path (devcontainer.json)", "devcontainer")),
    ]

    static let projectLabels = ["local": "Local", "ssh": "SSH", "coder": "Coder"]
    static let workspaceLabels = ["none": "None", "worktree": "Worktree", "docker": "Docker", "devcontainer": "Dev container"]

    /// WORKSPACE_ISOLATION_ENABLEMENT_ID: workspace "none" is stored under the legacy "local".
    static func workspaceEnablementId(_ workspace: String) -> String { workspace == "none" ? "local" : workspace }

    /// normalizeRuntimeEnablement: every runtime on except an explicit false.
    static func enablement(_ v: JSONValue?) -> [String: Bool] {
        Dictionary(uniqueKeysWithValues: enablementIds.map { ($0, v?[$0]?.bool ?? true) })
    }

    static func enablementJSON(_ e: [String: Bool]) -> JSONValue { .object(e.mapValues { .bool($0) }) }

    static func projectEnabled(_ e: [String: Bool], _ project: String) -> Bool { project == "local" || e[project] != false }

    static func workspaceEnabled(_ e: [String: Bool], _ workspace: String) -> Bool { e[workspaceEnablementId(workspace)] != false }

    /// RUNTIME_ID_FOR_ISOLATION: SSH has no container isolation and Coder needs a worktree.
    static func isSupported(_ c: Isolation) -> Bool {
        switch c.project {
        case "local": true
        case "ssh": c.workspace == "none" || c.workspace == "worktree"
        default: c.workspace == "worktree"
        }
    }

    static func unsupportedReason(_ c: Isolation) -> String? {
        isSupported(c) ? nil : "Not yet supported on \(projectLabels[c.project] ?? c.project) projects"
    }

    static func nearestSupported(_ c: Isolation) -> Isolation {
        if isSupported(c) { return c }
        let w = ([defaultIsolation.workspace] + workspaceIsolations).first { isSupported(Isolation(project: c.project, workspace: $0)) }
        return Isolation(project: c.project, workspace: w ?? defaultIsolation.workspace)
    }

    /// resolveEnabledIsolation: the choice, else the nearest usable pair on its project, then on Local.
    static func resolveEnabled(_ c: Isolation, _ e: [String: Bool]) -> Isolation? {
        func usable(_ x: Isolation) -> Bool { isSupported(x) && projectEnabled(e, x.project) && workspaceEnabled(e, x.workspace) }
        if usable(c) { return c }
        let workspaces = [c.workspace, defaultIsolation.workspace] + workspaceIsolations
        for project in [c.project, "local"] {
            if let w = workspaces.first(where: { usable(Isolation(project: project, workspace: $0)) }) {
                return Isolation(project: project, workspace: w)
            }
        }
        return nil
    }

    // MARK: Project scope

    struct ProjectState: Equatable {
        let overrideEnabled: Bool
        let enablement: [String: Bool]
        let defaultIsolation: Isolation?
    }

    /// deriveProjectOverrideState over the project's config from `projects/list`.
    static func projectState(_ project: JSONValue?, global: [String: Bool], globalDefault: Isolation?) -> ProjectState {
        let hasOverrides = project?["runtimeOverridesEnabled"]?.bool == true
            || (project?["runtimeEnablement"].map { !$0.isNull } ?? false)
            || project?.object?.keys.contains("defaultIsolation") == true
        guard hasOverrides else { return ProjectState(overrideEnabled: false, enablement: global, defaultIsolation: globalDefault) }
        return ProjectState(overrideEnabled: true, enablement: enablement(project?["runtimeEnablement"]),
                            defaultIsolation: Isolation(project?["defaultIsolation"]) ?? globalDefault)
    }

    /// A saved config with unsaved `updateRuntimeEnablement` bodies on top. A field replaces the
    /// saved one, as the server replaces the whole map, and null removes it.
    static func withPending(_ config: JSONValue?, _ body: [String: JSONValue]?) -> JSONValue? {
        guard let body else { return config }
        var c = config?.object ?? [:]
        for (k, v) in body where k != "projectPath" {
            if v.isNull { c.removeValue(forKey: k) } else { c[k] = v }
        }
        return .object(c)
    }

    /// `projects/list`: `[path, config]` pairs.
    static func projects(_ v: JSONValue?) -> [(path: String, config: JSONValue)] {
        (v?.array ?? []).compactMap { pair in
            guard let path = pair[0]?.string else { return nil }
            return (path, pair[1] ?? .object([:]))
        }
    }

    /// handleRuntimeToggle: the request, or nil when the last workspace isolation would go off
    /// or the project row is not overridden.
    static func toggle(_ id: String, _ enabled: Bool, projectPath: String?, global: [String: Bool], globalDefault: Isolation?,
                       project: ProjectState?) -> SettingsCall? {
        let isWorkspaceRow = workspaceRows.contains { $0.id == id }
        let effective = projectPath != nil && project?.overrideEnabled == true ? project!.enablement : global
        let enabledWorkspaces = workspaceIsolations.filter { workspaceEnabled(effective, $0) }.count
        if !enabled, isWorkspaceRow, enabledWorkspaces <= 1 { return nil }
        var next = effective
        next[id] = enabled
        guard let projectPath else {
            let implicit = globalDefault ?? defaultIsolation
            let nextDefault = resolveEnabled(implicit, next)
            var body: [String: JSONValue] = ["runtimeEnablement": enablementJSON(next)]
            if nextDefault != implicit { body["defaultIsolation"] = nextDefault?.json ?? .null }
            return RuntimeCalls.updateEnablement(body)
        }
        guard let project, project.overrideEnabled else { return nil }
        let inherited = project.defaultIsolation ?? globalDefault
        let nextDefault = inherited.flatMap { resolveEnabled($0, next) }
        var body: [String: JSONValue] = ["projectPath": .string(projectPath), "runtimeEnablement": enablementJSON(next), "runtimeOverridesEnabled": true]
        if nextDefault != project.defaultIsolation { body["defaultIsolation"] = nextDefault?.json ?? .null }
        return RuntimeCalls.updateEnablement(body)
    }

    /// handleOverrideToggle: on copies the global rows; off clears the project's fields.
    static func overrideToggle(_ on: Bool, projectPath: String, global: [String: Bool], globalDefault: Isolation?) -> SettingsCall {
        on ? RuntimeCalls.updateEnablement(["projectPath": .string(projectPath), "runtimeEnablement": enablementJSON(global),
                                            "defaultIsolation": globalDefault?.json ?? .null, "runtimeOverridesEnabled": true])
            : RuntimeCalls.updateEnablement(["projectPath": .string(projectPath), "runtimeEnablement": .null,
                                             "defaultIsolation": .null, "runtimeOverridesEnabled": .null])
    }

    /// handleDefaultIsolationChange: snaps to a usable, supported pair.
    static func defaultIsolationChange(_ choice: Isolation, projectPath: String?, effective: [String: Bool]) -> SettingsCall {
        let next = resolveEnabled(choice, effective) ?? nearestSupported(choice)
        guard let projectPath else { return RuntimeCalls.updateEnablement(["defaultIsolation": next.json]) }
        return RuntimeCalls.updateEnablement(["projectPath": .string(projectPath), "defaultIsolation": next.json, "runtimeOverridesEnabled": true])
    }

    // MARK: Remembered runtime options (runtimeOptionDefaults.ts)

    static func lastRuntimeConfig(_ preferences: JSONValue, _ projectPath: String) -> JSONValue? {
        preferences.at(["workspaceCreation", "byProject", projectPath, "lastRuntimeConfig"])
    }

    /// changedLeaves: only what differs, removed keys as null, so resent fields cannot undo
    /// another client's edit.
    static func changedLeaves(_ prev: JSONValue?, _ next: [String: JSONValue]) -> [String: JSONValue] {
        let before = prev?.object ?? [:]
        var patch: [String: JSONValue] = [:]
        for key in Set(before.keys).union(next.keys) {
            let value = next[key]
            guard value != before[key] else { continue }
            if let obj = value?.object { patch[key] = .object(changedLeaves(before[key], obj)) } else { patch[key] = value ?? .null }
        }
        return patch
    }

    /// The Coder form's saved config, without the mode memory the creation flow owns.
    struct CoderConfig: Equatable {
        var existingWorkspace = false
        var workspaceName: String?
        var template: String?
        var templateOrg: String?
        var preset: String?

        init(existingWorkspace: Bool = false, workspaceName: String? = nil, template: String? = nil, templateOrg: String? = nil, preset: String? = nil) {
            self.existingWorkspace = existingWorkspace
            self.workspaceName = workspaceName
            self.template = template
            self.templateOrg = templateOrg
            self.preset = preset
        }

        init(_ v: JSONValue?) {
            existingWorkspace = v?["existingWorkspace"]?.bool == true
            workspaceName = v?["workspaceName"]?.string
            template = v?["template"]?.string
            templateOrg = v?["templateOrg"]?.string
            preset = v?["preset"]?.string
        }

        var json: [String: JSONValue] {
            var o: [String: JSONValue] = ["existingWorkspace": .bool(existingWorkspace)]
            if let workspaceName { o["workspaceName"] = .string(workspaceName) }
            if let template { o["template"] = .string(template) }
            if let templateOrg { o["templateOrg"] = .string(templateOrg) }
            if let preset { o["preset"] = .string(preset) }
            return o
        }
    }

    /// The preference patch for one project's remembered option.
    static func optionPatch(_ preferences: JSONValue, projectPath: String, mode: String, field: String, value: JSONValue) -> JSONValue {
        let prev = lastRuntimeConfig(preferences, projectPath)
        var modeConfig = prev?[mode]?.object ?? [:]
        modeConfig[field] = value.isNull ? nil : value
        var next = prev?.object ?? [:]
        next[mode] = .object(modeConfig)
        return ["workspaceCreation": ["byProject": [projectPath: ["lastRuntimeConfig": .object(changedLeaves(prev, next))]]]]
    }

    /// CoderControls getCoderOutdatedReason and getCoderUnavailableReason; nil when available.
    static func coderUnavailableReason(_ info: JSONValue?) -> String? {
        guard let info else { return nil }
        switch info["state"]?.string {
        case "outdated":
            return "\(info["binaryPath"]?.string ?? "Coder CLI") \(info["version"]?.string ?? "") is below minimum v\(info["minVersion"]?.string ?? "")."
        case "unavailable":
            let reason = info["reason"]
            if reason?.string == "missing" { return "Coder CLI not found. Install to enable." }
            if reason?["kind"]?.string == "not-logged-in" {
                let m = reason?["message"]?.string ?? ""
                return m.isEmpty ? "CLI not logged in. Run `coder login <url>` first." : m
            }
            return "Coder CLI error: \(reason?["message"]?.string ?? "")"
        default:
            return nil
        }
    }

    // MARK: Archiving

    static let coderArchiveOptions = [SettingOption(value: "keep", label: "Keep running"), SettingOption(value: "stop", label: "Stop workspace"),
                                      SettingOption(value: "delete", label: "Delete workspace")]
    static let worktreeArchiveOptions = [SettingOption(value: "keep", label: "Keep checkout"), SettingOption(value: "delete", label: "Delete checkout"),
                                         SettingOption(value: "snapshot", label: "Snapshot and delete")]
}

enum RuntimeCalls {
    static let updateEnablementProcedure = "config/updateRuntimeEnablement"
    static func updateEnablement(_ body: [String: JSONValue]) -> SettingsCall { SettingsCall(updateEnablementProcedure, .object(body)) }
    static let listProjects = SettingsCall("projects/list")
    static func availability(_ projectPath: String) -> SettingsCall { SettingsCall("projects/runtimeAvailability", ["projectPath": .string(projectPath)]) }
    static func codeWorkspaceSync(_ projectPath: String, _ path: String) -> SettingsCall {
        let t = path.trimmingCharacters(in: .whitespacesAndNewlines)
        return SettingsCall("projects/setCodeWorkspaceSyncPath", ["projectPath": .string(projectPath), "codeWorkspaceSyncPath": t.isEmpty ? .null : .string(t)])
    }
    /// Both values always go together, so a quick change cannot persist a stale pair.
    static func archiveBehavior(coder: String, worktree: String) -> SettingsCall {
        SettingsCall("config/updateCoderPrefs", ["coderWorkspaceArchiveBehavior": .string(coder), "worktreeArchiveBehavior": .string(worktree)])
    }
    static let getDefaultProjectDir = SettingsCall("projects/getDefaultProjectDir")
    static func setDefaultProjectDir(_ path: String) -> SettingsCall { SettingsCall("projects/setDefaultProjectDir", ["path": .string(path)]) }
    static let coderInfo = SettingsCall("coder/getInfo")
    static let coderTemplates = SettingsCall("coder/listTemplates")
    static let coderWorkspaces = SettingsCall("coder/listWorkspaces")
    static func coderPresets(template: String, org: String?) -> SettingsCall {
        var body: [String: JSONValue] = ["template": .string(template)]
        if let org { body["org"] = .string(org) }
        return SettingsCall("coder/listPresets", .object(body))
    }
}
