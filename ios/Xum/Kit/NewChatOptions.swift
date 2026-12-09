import Foundation

/// The two-axis runtime choice of the web creation panel (src/common/types/isolation.ts,
/// src/browser/utils/runtimeUi.ts).
enum RunOn: String, CaseIterable, Hashable {
    case local, ssh, coder

    var label: String {
        switch self {
        case .local: "Local"
        case .ssh: "SSH"
        case .coder: "Coder"
        }
    }

    var subtitle: String {
        switch self {
        case .local: "This machine"
        case .ssh: "A remote host"
        case .coder: "Coder workspace via the Coder CLI"
        }
    }
}

enum Isolation: String, CaseIterable, Hashable {
    case none, worktree, docker, devcontainer

    var label: String {
        switch self {
        case .none: "None"
        case .worktree: "Worktree"
        case .docker: "Docker"
        case .devcontainer: "Dev container"
        }
    }

    var subtitle: String {
        switch self {
        case .none: "Work in the project directory"
        case .worktree: "A git worktree per workspace"
        case .docker: "A container per workspace"
        case .devcontainer: "Built from devcontainer.json"
        }
    }
}

struct IsolationChoice: Hashable {
    var runOn: RunOn
    var isolation: Isolation

    static let `default` = IsolationChoice(runOn: .local, isolation: .worktree)
    /// runtime.ts CODER_RUNTIME_PLACEHOLDER: the SSH host of a Coder runtime.
    static let coderHost = "coder://"

    /// isolation.ts RUNTIME_ID_FOR_ISOLATION; nil for a pair no backend supports.
    var runtimeId: String? {
        switch (runOn, isolation) {
        case (.local, .none): "local"
        case (.local, .worktree): "worktree"
        case (.local, .docker): "docker"
        case (.local, .devcontainer): "devcontainer"
        case (.ssh, .none), (.ssh, .worktree): "ssh"
        case (.coder, .worktree): "coder"
        default: nil
        }
    }

    var unsupportedReason: String? {
        runtimeId == nil ? "Not yet supported on \(runOn.label) projects" : nil
    }

    /// runtime.ts: every runtime needs a trunk except the project directory, locally or over SSH.
    var needsTrunk: Bool { !(isolation == .none && (runOn == .local || runOn == .ssh)) }

    /// Why this pair cannot be picked: unsupported, unavailable on this server for the project
    /// (`projects.runtimeAvailability`), or for Coder, the server's Coder CLI state.
    func disabledReason(availability: JSONValue?, coderUnavailable: String? = nil) -> String? {
        if let r = unsupportedReason { return r }
        // SSH availability is about the local repository a worktree syncs from; SSH + None runs
        // in an existing directory on the host (CreationControls runtimeUnavailableReason).
        if let id = runtimeId, self != IsolationChoice(runOn: .ssh, isolation: .none),
           let status = availability?[id == "coder" ? "ssh" : id], status["available"]?.bool == false {
            return status["reason"]?.string ?? "Unavailable"
        }
        return runOn == .coder ? coderUnavailable : nil
    }

    /// runtime.ts buildRuntimeConfig; nil for a worktree, which takes the server's default.
    func runtimeConfig(_ o: RuntimeOptions, devcontainerPath: String?) -> JSONValue? {
        switch (runOn, isolation) {
        case (.local, .none): return ["type": "local"]
        case (.local, .docker): return ["type": "docker", "image": .string(o.dockerImage.trimmed), "shareCredentials": .bool(o.dockerShareCredentials)]
        case (.local, .devcontainer):
            return ["type": "devcontainer", "configPath": .string((devcontainerPath ?? "").trimmed), "shareCredentials": .bool(o.devcontainerShareCredentials)]
        case (.ssh, _):
            var c: [String: JSONValue] = ["type": "ssh", "host": .string(o.sshHost.trimmed), "srcBaseDir": "~/mux"]
            // Only SSH+None carries the isolation fields, so worktree configs match older builds.
            if isolation == .none {
                c["workspaceIsolation"] = "none"
                c["projectDir"] = .string(o.sshProjectDir.trimmed)
            }
            return .object(c)
        case (.coder, _): return ["type": "ssh", "host": .string(Self.coderHost), "srcBaseDir": "~/mux", "coder": .object(o.coderRequest.json)]
        default: return nil
        }
    }

    /// ChatInput/utils.ts validateCreationRuntime: what the user still has to fill in.
    /// `coderPresetCount` nil while the template's presets load (ChatInput coderPresetsLoading).
    func missingOption(_ o: RuntimeOptions, devcontainer: DevcontainerPick, coderPresetCount: Int?) -> String? {
        switch (runOn, isolation) {
        case (.local, .docker): return o.dockerImage.trimmed.isEmpty ? "Enter a Docker image." : nil
        case (.local, .devcontainer): return devcontainer.path == nil ? "Choose a dev container config." : nil
        case (.ssh, _):
            if o.sshHost.trimmed.isEmpty { return "Enter an SSH host." }
            return isolation == .none && o.sshProjectDir.trimmed.isEmpty ? "Enter the project directory on the host." : nil
        case (.coder, _):
            let c = o.coder
            if c.existingWorkspace { return (c.workspaceName ?? "").trimmed.isEmpty ? "Choose a Coder workspace." : nil }
            if (c.template ?? "").trimmed.isEmpty { return "Choose a Coder template." }
            guard let count = coderPresetCount else { return "Loading Coder presets..." }
            return count >= 2 && (c.preset ?? "").trimmed.isEmpty ? "Choose a Coder preset." : nil
        default: return nil
        }
    }

    /// creationDraftProject.ts projectDefaultIsolation: the project's Settings → Runtimes override
    /// (any override field set), else the global `defaultIsolation`, resolved against the
    /// isolations those Settings enable.
    static func settingsDefault(project: JSONValue?, global: JSONValue?) -> IsolationChoice {
        let overrides = project?["runtimeOverridesEnabled"]?.bool == true || project?["runtimeEnablement"]?.object != nil
            || project?["defaultIsolation"] != nil
        let configured = (overrides ? parse(project?["defaultIsolation"]) : nil) ?? parse(global?["defaultIsolation"]) ?? .default
        let enablement = overrides ? project?["runtimeEnablement"] : global?["runtimeEnablement"]
        return configured.resolvedEnabled(enablement) ?? configured.nearestSupported
    }

    private static func parse(_ v: JSONValue?) -> IsolationChoice? {
        guard let p = v?["project"]?.string.flatMap(RunOn.init(rawValue:)),
              let w = v?["workspace"]?.string.flatMap(Isolation.init(rawValue:)) else { return nil }
        return IsolationChoice(runOn: p, isolation: w)
    }

    /// isolation.ts resolveEnabledIsolation; a missing or non-boolean enablement key is on.
    private func resolvedEnabled(_ enablement: JSONValue?) -> IsolationChoice? {
        func on(_ key: String?) -> Bool { key.map { enablement?[$0]?.bool != false } ?? true }
        func usable(_ c: IsolationChoice) -> Bool {
            c.runtimeId != nil && on(c.runOn == .local ? nil : c.runOn.rawValue)
                && on(c.isolation == .none ? "local" : c.isolation.rawValue)
        }
        if usable(self) { return self }
        let workspaces = [isolation, Self.default.isolation] + Isolation.allCases
        for runOn in [runOn, .local] {
            if let w = workspaces.first(where: { usable(IsolationChoice(runOn: runOn, isolation: $0)) }) {
                return IsolationChoice(runOn: runOn, isolation: w)
            }
        }
        return nil
    }

    /// isolation.ts nearestSupportedIsolation.
    private var nearestSupported: IsolationChoice {
        if runtimeId != nil { return self }
        let w = ([Self.default.isolation] + Isolation.allCases).first { IsolationChoice(runOn: runOn, isolation: $0).runtimeId != nil }
        return IsolationChoice(runOn: runOn, isolation: w ?? Self.default.isolation)
    }

    /// The Settings default when the server can run it, else Local with Worktree, else None.
    static func projectDefault(_ config: JSONValue?, global: JSONValue? = nil, availability: JSONValue? = nil) -> IsolationChoice {
        let c = settingsDefault(project: config, global: global)
        if c.disabledReason(availability: availability) == nil { return c }
        if Self.default.disabledReason(availability: availability) == nil { return .default }
        let none = IsolationChoice(runOn: .local, isolation: .none)
        return none.disabledReason(availability: availability) == nil ? none : .default
    }
}

/// The options of the picked runtime (useDraftWorkspaceSettings.ts), seeded from the project's
/// remembered ones (runtimeOptionDefaults.ts).
struct RuntimeOptions: Equatable {
    var sshHost = ""
    var sshProjectDir = ""
    var coder = RuntimeSettings.CoderConfig()
    var dockerImage = ""
    var dockerShareCredentials = false
    var devcontainerConfigPath = ""
    var devcontainerShareCredentials = false

    init() {}

    init(remembered r: JSONValue?) {
        let host = r?["ssh"]?["host"]?.string ?? ""
        sshHost = host == IsolationChoice.coderHost ? "" : host
        sshProjectDir = r?["ssh"]?["projectDir"]?.string ?? ""
        coder = RuntimeSettings.CoderConfig(r?["ssh"]?["coderConfig"])
        dockerImage = r?["docker"]?["image"]?.string ?? ""
        dockerShareCredentials = r?["docker"]?["shareCredentials"]?.bool == true
        devcontainerConfigPath = r?["devcontainer"]?["configPath"]?.string ?? ""
        devcontainerShareCredentials = r?["devcontainer"]?["shareCredentials"]?.bool == true
    }

    /// CoderControls: an existing workspace is named; a new one comes from a template and preset.
    var coderRequest: RuntimeSettings.CoderConfig {
        coder.existingWorkspace
            ? RuntimeSettings.CoderConfig(existingWorkspace: true, workspaceName: coder.workspaceName)
            : RuntimeSettings.CoderConfig(template: coder.template, templateOrg: coder.templateOrg, preset: coder.preset)
    }

    /// useDraftWorkspaceSettings setSelectedRuntime: the remembered options after `choice`. Empty
    /// fields never wipe a remembered value, and the Coder host is never remembered as the SSH host.
    func remembered(_ prev: JSONValue?, choice: IsolationChoice, devcontainerPath: String?) -> [String: JSONValue] {
        var next = prev?.object ?? [:]
        func set(_ mode: String, _ field: String, _ value: JSONValue) {
            var m = next[mode]?.object ?? [:]
            m[field] = value
            next[mode] = .object(m)
        }
        switch (choice.runOn, choice.isolation) {
        case (.local, .docker):
            if !dockerImage.trimmed.isEmpty { set("docker", "image", .string(dockerImage)) }
            set("docker", "shareCredentials", .bool(dockerShareCredentials))
        case (.local, .devcontainer):
            if let path = devcontainerPath, !path.trimmed.isEmpty { set("devcontainer", "configPath", .string(path)) }
            set("devcontainer", "shareCredentials", .bool(devcontainerShareCredentials))
        case (.ssh, _):
            set("ssh", "coderEnabled", false)
            if !sshHost.trimmed.isEmpty { set("ssh", "host", .string(sshHost)) }
            if choice.isolation == .none, !sshProjectDir.trimmed.isEmpty { set("ssh", "projectDir", .string(sshProjectDir)) }
        case (.coder, _):
            set("ssh", "coderEnabled", true)
            set("ssh", "coderConfig", .object(coderRequest.json))
        default: break
        }
        return next
    }

    /// The preference patch that remembers these options for `projectPath`; nil when nothing changed.
    func rememberPatch(_ preferences: JSONValue?, projectPath: String, choice: IsolationChoice, devcontainerPath: String?) -> JSONValue? {
        let prev = preferences.flatMap { RuntimeSettings.lastRuntimeConfig($0, projectPath) }
        let leaves = RuntimeSettings.changedLeaves(prev, remembered(prev, choice: choice, devcontainerPath: devcontainerPath))
        guard !leaves.isEmpty else { return nil }
        return ["workspaceCreation": ["byProject": [projectPath: ["lastRuntimeConfig": .object(leaves)]]]]
    }
}

/// devcontainerSelection.ts resolveDevcontainerSelection: the config path a dev container
/// workspace is created with, nil while it cannot be created.
struct DevcontainerPick {
    var path: String?
    /// The configs the server found, for a picker; empty when the path is typed instead.
    var configs: [(path: String, label: String)]
    /// The server's list could not be loaded: the path is typed.
    var failed = false
    var loading = false

    static let defaultPath = ".devcontainer/devcontainer.json"

    /// `availability` nil while it loads; `failed` when it could not be read.
    static func resolve(selected: String, availability: JSONValue?, failed: Bool) -> DevcontainerPick {
        let selected = selected.trimmed
        if failed { return DevcontainerPick(path: selected.isEmpty ? defaultPath : selected, configs: [], failed: true) }
        guard let availability else { return DevcontainerPick(path: nil, configs: [], loading: true) }
        let status = availability["devcontainer"]
        let configs = status?["available"]?.bool == true
            ? (status?["configs"]?.array ?? []).compactMap { c in c["path"]?.string.map { (path: $0, label: c["label"]?.string ?? $0) } }
            : []
        guard let first = configs.first else { return DevcontainerPick(path: nil, configs: []) }
        return DevcontainerPick(path: configs.contains { $0.path == selected } ? selected : first.path, configs: configs)
    }
}
