import Foundation

/// Settings > Sandbox & limits (SandboxSection.tsx: AgentSandboxSettings.tsx,
/// AgentResourceLimitsSettings.tsx, ArtifactsExperimentConfig.tsx) and Project trust
/// (SecuritySection.tsx).
enum SandboxSettings {
    /// DEFAULT_ALLOWED_HOSTS in src/common/constants/agentSandbox.ts.
    static let defaultAllowedHosts = [
        "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "crates.io", "index.crates.io",
        "static.crates.io", "proxy.golang.org", "sum.golang.org", "github.com", "api.github.com", "codeload.github.com",
        "objects.githubusercontent.com", "raw.githubusercontent.com", "gitlab.com", "bitbucket.org",
    ]

    static let networkOptions = [SettingOption(value: "allowlist", label: "Allowed hosts only"), SettingOption(value: "open", label: "Any host"),
                                 SettingOption(value: "loopback", label: "Loopback only")]
    static let projectModes = [SettingOption(value: "global", label: "Global"), SettingOption(value: "on", label: "On"),
                               SettingOption(value: "off", label: "Off")]

    /// A top-level project (getTopLevelProjectEntries): sub-projects follow their parent's
    /// sandbox and limits, like their checkout.
    struct Project: Equatable {
        let path: String
        let name: String
        let trusted: Bool
    }

    /// `projects/list` pairs; `topLevelOnly` drops sub-projects.
    static func projects(_ v: JSONValue?, topLevelOnly: Bool = true) -> [Project] {
        (v?.array ?? []).compactMap { pair in
            guard let path = pair[0]?.string else { return nil }
            let config = pair[1]
            if topLevelOnly, let parent = config?["parentProjectPath"]?.string, !parent.isEmpty { return nil }
            return Project(path: path, name: displayName(path, config), trusted: config?["trusted"]?.bool == true)
        }
    }

    /// getProjectDisplayName.
    static func displayName(_ path: String, _ config: JSONValue?) -> String {
        let name = config?["displayName"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? (path as NSString).lastPathComponent : name
    }

    // MARK: Agent sandbox

    struct SandboxState: Equatable {
        var global: JSONValue
        var projects: [String: JSONValue]
        var supported: Bool
        var unsupportedReason: String?
        var failsClosed: Bool

        init(_ v: JSONValue) {
            global = v["global"] ?? .object([:])
            projects = v["projects"]?.object ?? [:]
            let support = v["support"]
            supported = support?["state"]?.string != "unsupported"
            unsupportedReason = supported ? nil : support?["reason"]?.string ?? ""
            failsClosed = support?["failsClosed"]?.bool == true
        }

        var enabled: Bool { global["enabled"]?.bool == true }
        var network: String { global["network"]?.string ?? "allowlist" }
        var allowedHosts: [String]? { global["allowedHosts"]?.array?.compactMap(\.string) }

        /// isOnAnywhere: on globally or for any project.
        var onAnywhere: Bool { enabled || projects.values.contains { $0["enabled"]?.bool == true } }

        /// A switch that is on stays usable where the sandbox cannot run, so it can be turned off.
        var switchDisabled: Bool { !supported && !enabled }

        func projectMode(_ path: String) -> String {
            guard let on = projects[path]?["enabled"]?.bool else { return "global" }
            return on ? "on" : "off"
        }

        /// The header's warning where the sandbox cannot run.
        var unsupportedNote: String? {
            guard let unsupportedReason else { return nil }
            guard onAnywhere else { return unsupportedReason }
            return unsupportedReason + (failsClosed ? " The sandbox is on, so the agent commands it covers fail until you turn it off."
                : " The sandbox is on, but commands here run without it.")
        }

        /// describeAllowedHosts.
        var allowedHostsSummary: String {
            let count = (allowedHosts ?? SandboxSettings.defaultAllowedHosts).count
            let hosts = "\(count) \(count == 1 ? "host" : "hosts")"
            return allowedHosts == nil ? "npm, PyPI, crates.io, Go modules, GitHub · \(hosts)" : "Edited list · \(hosts)"
        }
    }

    /// parseHosts: one host per line; blank lines and repeats are dropped, first one kept.
    static func parseHosts(_ text: String) -> [String] {
        var seen = Set<String>()
        return text.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// projectModePatch: Global removes the project's `enabled`, so it follows the global one.
    static func projectModePatch(_ mode: String) -> JSONValue {
        ["enabled": mode == "global" ? .null : .bool(mode == "on")]
    }

    // MARK: Resource limits

    struct LimitField: Equatable {
        let field: String
        let label: String
        let unit: String
        let range: ClosedRange<Double>
    }

    /// FIELDS with AGENT_RESOURCE_LIMITS_RANGE (src/common/config/schemas/agentResourceLimits.ts).
    static let limitFields = [LimitField(field: "cpuCores", label: "CPU limit", unit: "cores", range: 0.1...1024),
                              LimitField(field: "memoryGiB", label: "Memory limit", unit: "GiB", range: 0.25...16384)]

    typealias Limits = [String: Double]

    static func limits(_ v: JSONValue?) -> Limits {
        var out: Limits = [:]
        for f in limitFields { if let n = v?[f.field]?.double { out[f.field] = n } }
        return out
    }

    static func limitsJSON(_ l: Limits) -> JSONValue { .object(l.mapValues { .number($0) }) }

    /// JavaScript's String(number) for the values the web shows.
    static func format(_ n: Double) -> String {
        n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
    }

    enum ParsedLimit: Equatable {
        case empty
        case value(Double)
        case invalid
    }

    /// parseLimit.
    static func parse(_ f: LimitField, _ draft: String) -> ParsedLimit {
        let t = draft.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return .empty }
        guard let n = Double(t), n.isFinite, f.range.contains(n) else { return .invalid }
        return .value(n)
    }

    /// parseDrafts: the limits, or why each invalid draft is not a valid limit.
    static func parseDrafts(_ drafts: [String: String]) -> Result<Limits, LimitErrors> {
        var limits: Limits = [:]
        var errors: [String] = []
        for f in limitFields {
            switch parse(f, drafts[f.field] ?? "") {
            case .invalid:
                errors.append("\(f.label) must be from \(format(f.range.lowerBound)) to \(format(f.range.upperBound)) \(f.unit), or empty for no limit.")
            case let .value(n): limits[f.field] = n
            case .empty: break
            }
        }
        return errors.isEmpty ? .success(limits) : .failure(LimitErrors(messages: errors))
    }

    struct LimitErrors: Error, Equatable { let messages: [String] }

    struct LimitsState {
        let enabled: Bool
        let limits: Limits
        /// Each project's own limits and, while active, its cgroup.
        let projects: [String: (limits: Limits, cgroup: String?)]
        /// "off", "active" or "unavailable".
        let status: String
        let statusDetail: String
        /// "unsupported", "unavailable", "ready" or "sudo".
        let support: String
        let supportDetail: String

        init(_ v: JSONValue) {
            enabled = v["enabled"]?.bool == true
            limits = SandboxSettings.limits(v["limits"])
            projects = (v["projects"]?.object ?? [:]).mapValues { (SandboxSettings.limits($0["limits"]), $0["cgroup"]?.string) }
            status = v["status"]?["state"]?.string ?? "off"
            statusDetail = v["status"]?["cgroup"]?.string ?? v["status"]?["reason"]?.string ?? ""
            support = v["support"]?["state"]?.string ?? "ready"
            supportDetail = v["support"]?["cgroup"]?.string ?? v["support"]?["reason"]?.string ?? ""
        }

        /// scopedLimits: nil scope is the limit of all projects.
        func scoped(_ projectPath: String?) -> Limits {
            guard let projectPath else { return limits }
            return projects[projectPath]?.limits ?? [:]
        }

        func drafts(_ projectPath: String?) -> [String: String] {
            let l = scoped(projectPath)
            return Dictionary(uniqueKeysWithValues: limitFields.map { ($0.field, l[$0.field].map(SandboxSettings.format) ?? "") })
        }

        /// The switch stays usable while on, so limits turned on elsewhere can be turned off.
        var switchDisabled: Bool { support == "unsupported" && !enabled }
    }

    /// describeActiveLimits.
    static func describeActive(_ l: Limits) -> String {
        var parts: [String] = []
        if let c = l["cpuCores"] { parts.append("\(format(c)) CPU \(c == 1 ? "core" : "cores")") }
        if let m = l["memoryGiB"] { parts.append("\(format(m)) GiB of memory") }
        return parts.joined(separator: " and ")
    }

    /// SupportNote: nothing when the limits just apply.
    static func supportNote(_ s: LimitsState) -> String? {
        switch s.support {
        case "ready": nil
        case "sudo": "To apply limits, Xum gives cgroup \(s.supportDetail) to its user with sudo, then moves every process in that cgroup into \(s.supportDetail)/xum-app."
        default: "Not available: \(s.supportDetail)"
        }
    }

    enum StatusLine: Equatable {
        case note(String, warning: Bool = false)
        case notApplied(String)
    }

    /// StatusLine with ProjectStatusLine and AboveSharedNote.
    static func statusLines(_ s: LimitsState, project: Project?) -> [StatusLine] {
        let support = supportNote(s).map { [StatusLine.note($0)] } ?? []
        // While off, the fields still show the saved limits, so "No limit is set." would be wrong.
        if !s.enabled, s.status != "unavailable" { return support }
        switch s.status {
        case "off":
            return [.note("No limit is set.")] + support
        case "active":
            if let project {
                var lines: [StatusLine]
                if let own = s.projects[project.path], let cgroup = own.cgroup {
                    lines = [.note("Active: agents of \(project.name) share \(describeActive(own.limits)) (cgroup \(cgroup)), inside the limit of all projects.")]
                } else {
                    lines = [.note("\(project.name) has no limit of its own. Its agents share the limit of all projects.")]
                }
                let own = s.projects[project.path]?.limits ?? [:]
                let notes = limitFields.compactMap { f -> String? in
                    guard let shared = s.limits[f.field], let mine = own[f.field], mine > shared else { return nil }
                    return "The limit for all projects is \(format(shared)) \(f.unit)."
                }
                if !notes.isEmpty { lines.append(.note(notes.joined(separator: " ") + " The lower limit applies.", warning: true)) }
                return lines
            }
            let head = s.limits.isEmpty ? "Active: only project limits apply" : "Active: agents share \(describeActive(s.limits))"
            return [.note("\(head) (cgroup \(s.statusDetail)).")]
        default:
            return [.notApplied("Not applied: \(s.statusDetail)")]
        }
    }

    /// changedLimits: the errors, the new limits, or nil when nothing changed.
    static func changedLimits(_ drafts: [String: String], _ s: LimitsState, projectPath: String?) -> Result<Limits, LimitErrors>? {
        let parsed = parseDrafts(drafts)
        if case let .success(l) = parsed, l == s.scoped(projectPath) { return nil }
        return parsed
    }

    /// withAppliedLimits: a field takes the new saved value unless its draft differs from the value
    /// saved before, so a change made elsewhere never replaces an edit in progress.
    static func appliedDrafts(_ drafts: [String: String]?, old: LimitsState?, new: LimitsState, projectPath: String?) -> [String: String] {
        var next = new.drafts(projectPath)
        guard let drafts, let old else { return next }
        let before = old.scoped(projectPath)
        for f in limitFields {
            let draft = drafts[f.field] ?? ""
            let parsed: Double? = if case let .value(n) = parse(f, draft) { n } else { nil }
            // An invalid draft is never the saved value, so it stays too.
            if parsed != before[f.field] || parse(f, draft) == .invalid { next[f.field] = draft }
        }
        return next
    }

    // MARK: Artifacts

    static let artifactsCdnPath = ["ui", "artifactsAllowCdnScripts"]
}

enum SandboxCalls {
    static let get = SettingsCall("agentSandbox/get")
    static func set(_ patch: JSONValue) -> SettingsCall { SettingsCall("agentSandbox/set", patch) }
    static func setProject(_ projectPath: String, _ patch: JSONValue) -> SettingsCall {
        SettingsCall("agentSandbox/setProject", ["projectPath": .string(projectPath), "sandbox": patch])
    }
    /// nil restores the default list.
    static func allowedHosts(_ hosts: [String]?) -> SettingsCall {
        set(["allowedHosts": hosts.map { .array($0.map(JSONValue.string)) } ?? .null])
    }

    static let getLimits = SettingsCall("agentResourceLimits/get")
    /// Replaces both limits: an omitted field removes that limit.
    static func setLimits(_ l: SandboxSettings.Limits) -> SettingsCall { SettingsCall("agentResourceLimits/set", SandboxSettings.limitsJSON(l)) }
    static func setProjectLimits(_ projectPath: String, _ l: SandboxSettings.Limits) -> SettingsCall {
        SettingsCall("agentResourceLimits/setProject", ["projectPath": .string(projectPath), "limits": SandboxSettings.limitsJSON(l)])
    }
    static func setLimitsEnabled(_ on: Bool) -> SettingsCall { SettingsCall("agentResourceLimits/setEnabled", ["enabled": .bool(on)]) }

    static func setTrust(_ projectPath: String, _ trusted: Bool) -> SettingsCall {
        SettingsCall("projects/setTrust", ["projectPath": .string(projectPath), "trusted": .bool(trusted)])
    }
}
