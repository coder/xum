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
    static let notOnPhone = "Create this kind in Xum on the computer for now."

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

    /// What `workspace.create` gets from the phone today (the requests are unchanged, R3 §4.4).
    var phoneRuntime: RuntimeKind? {
        switch (runOn, isolation) {
        case (.local, .none): .local
        case (.local, .worktree): .worktree
        default: nil
        }
    }

    /// Why this pair cannot be picked: unsupported, unavailable on this server for the project
    /// (`projects.runtimeAvailability`), or not yet creatable from the phone.
    func disabledReason(availability: JSONValue?) -> String? {
        if let r = unsupportedReason { return r }
        if let id = runtimeId, let status = availability?[id == "coder" ? "ssh" : id], status["available"]?.bool == false {
            return status["reason"]?.string ?? "Unavailable"
        }
        return phoneRuntime == nil ? Self.notOnPhone : nil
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

    /// The Settings default when the phone can create it, else Local with Worktree, else None.
    static func projectDefault(_ config: JSONValue?, global: JSONValue? = nil, availability: JSONValue? = nil) -> IsolationChoice {
        let c = settingsDefault(project: config, global: global)
        if c.disabledReason(availability: availability) == nil { return c }
        if Self.default.disabledReason(availability: availability) == nil { return .default }
        let none = IsolationChoice(runOn: .local, isolation: .none)
        return none.disabledReason(availability: availability) == nil ? none : .default
    }
}
