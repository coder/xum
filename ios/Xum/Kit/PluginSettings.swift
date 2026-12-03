import Foundation

// Settings > Plugins, parsed from the agentPlugins routes (src/common/orpc/schemas/agentPlugins.ts,
// src/common/config/schemas/agentPluginInstalls.ts). Request bodies are rebuilt from the parsed
// fields, as the web sends the zod-parsed objects back.

/// The skills and MCP servers a managed install imports (`AgentPluginImportedComponents`).
struct PluginImports: Equatable {
    var skills: [String]
    var mcpServers: [String]

    static let empty = PluginImports(skills: [], mcpServers: [])

    init(skills: [String], mcpServers: [String]) {
        self.skills = skills
        self.mcpServers = mcpServers
    }

    init?(json: JSONValue?) {
        guard let json, json.object != nil else { return nil }
        skills = json["skills"]?.array?.compactMap(\.string) ?? []
        mcpServers = json["mcpServers"]?.array?.compactMap(\.string) ?? []
    }

    var json: JSONValue {
        ["skills": .array(skills.map(JSONValue.string)), "mcpServers": .array(mcpServers.map(JSONValue.string))]
    }

    var count: Int { skills.count + mcpServers.count }

    subscript(group: PluginComponentGroup) -> [String] {
        get { group == .skills ? skills : mcpServers }
        set { if group == .skills { skills = newValue } else { mcpServers = newValue } }
    }
}

enum PluginComponentGroup: CaseIterable {
    case skills, mcpServers

    var label: String { self == .skills ? "Skills" : "MCP servers" }
}

/// `AgentPluginGitSourceSchema`.
struct PluginGitSource: Equatable {
    let type: String
    let url: String
    let ref: String
    let refType: String
    let subpath: String?

    init(type: String, url: String, ref: String, refType: String, subpath: String?) {
        self.type = type
        self.url = url
        self.ref = ref
        self.refType = refType
        self.subpath = subpath
    }

    init?(json: JSONValue?) {
        guard let url = json?["url"]?.string, let ref = json?["ref"]?.string else { return nil }
        type = json?["type"]?.string ?? "git"
        self.url = url
        self.ref = ref
        refType = json?["refType"]?.string ?? "branch"
        subpath = json?["subpath"]?.string
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["type": .string(type), "url": .string(url), "ref": .string(ref), "refType": .string(refType)]
        if let subpath { o["subpath"] = .string(subpath) }
        return .object(o)
    }
}

/// OpenAI `interface` metadata (`AgentPluginInterfaceSummarySchema`), shown as plain text.
struct PluginInterface: Equatable {
    struct Link: Equatable {
        let label: String
        let url: URL
    }

    let displayName: String
    let developerName: String
    let shortDescription: String
    let capabilities: [String]
    /// https links only, in the web's order.
    let links: [Link]
    let logo: String?
    let logoDark: String?

    init?(json: JSONValue?) {
        guard let json, let name = json["displayName"]?.string else { return nil }
        displayName = name
        developerName = json["developerName"]?.string ?? ""
        shortDescription = json["shortDescription"]?.string ?? ""
        capabilities = json["capabilities"]?.array?.compactMap(\.string) ?? []
        links = [("Website", "websiteURL"), ("Privacy", "privacyPolicyURL"), ("Terms", "termsOfServiceURL"), ("Support", "supportURL")]
            .compactMap { label, key in
                guard let s = json[key]?.string, s.hasPrefix("https://"), let url = URL(string: s) else { return nil }
                return Link(label: label, url: url)
            }
        logo = json["logoDataUrl"]?.string
        logoDark = json["logoDarkDataUrl"]?.string
    }

    /// A light logo can vanish on a dark background, so dark themes prefer the dark variant; each
    /// falls back to the other image (PluginLogo in PluginsSettingsSection.tsx).
    func logoDataURL(dark: Bool) -> String? {
        let logo = dark ? (logoDark ?? self.logo) : (self.logo ?? logoDark)
        return logo?.hasPrefix("data:image/") == true ? logo : nil
    }
}

struct PluginNotApplied: Equatable {
    let part: String
    let name: String
    let reason: String

    static func list(_ json: JSONValue?) -> [PluginNotApplied] {
        (json?.array ?? []).compactMap {
            guard let part = $0["part"]?.string, let name = $0["name"]?.string else { return nil }
            return PluginNotApplied(part: part, name: name, reason: $0["reason"]?.string ?? "")
        }
    }
}

/// One row of `listForSettings().list` (`AgentPluginListItemSchema`).
struct PluginListItem: Identifiable, Equatable {
    /// Managed and unmanaged plugins can share a name, so the row key adds the location.
    var id: String { "\(location):\(name)" }
    let name: String
    let managed: Bool
    let present: Bool
    let location: String
    let version: String?
    let description: String?
    let source: PluginGitSource?
    let lockedSha: String?
    let importedComponents: PluginImports?
    let importedSkillCount: Int?
    let importedMcpServerCount: Int?
    let reviewRequiredCount: Int
    let interface: PluginInterface?
    let skillCount: Int
    let mcpServerCount: Int
    let notApplied: [PluginNotApplied]

    init?(json: JSONValue) {
        guard let name = json["name"]?.string else { return nil }
        self.name = name
        managed = json["managed"]?.bool ?? false
        present = json["present"]?.bool ?? false
        location = json["location"]?.string ?? ""
        version = json["version"]?.string
        description = json["description"]?.string
        source = PluginGitSource(json: json["source"])
        lockedSha = json["lockedSha"]?.string
        importedComponents = PluginImports(json: json["importedComponents"])
        importedSkillCount = json["importedSkillCount"]?.int
        importedMcpServerCount = json["importedMcpServerCount"]?.int
        reviewRequiredCount = json["reviewRequiredCount"]?.int ?? 0
        interface = PluginInterface(json: json["interface"])
        skillCount = json["skillCount"]?.int ?? 0
        mcpServerCount = json["mcpServerCount"]?.int ?? 0
        notApplied = PluginNotApplied.list(json["notApplied"])
    }

    var needsReview: Bool { reviewRequiredCount > 0 }
}

/// The pending plugin sign-out record (`AgentPluginPendingSignOutsSchema`).
enum PluginPendingSignOuts: Equatable {
    case none
    case pending(servers: [String], lastError: String?)
    case broken(reason: String)

    init(json: JSONValue?) {
        switch json?["kind"]?.string {
        case "pending": self = .pending(servers: json?["servers"]?.array?.compactMap(\.string) ?? [], lastError: json?["lastError"]?.string)
        case "broken": self = .broken(reason: json?["reason"]?.string ?? "")
        default: self = .none
        }
    }

    var shown: Bool { self != .none }
}

struct PluginUpdateCheck: Equatable {
    enum Status: String { case upToDate = "up-to-date", updateAvailable = "update-available", tagMoved = "tag-moved", pinned, error }

    let name: String
    let status: Status
    let message: String?

    init?(json: JSONValue) {
        guard let name = json["name"]?.string, let status = json["status"]?.string.flatMap(Status.init(rawValue:)) else { return nil }
        self.name = name
        self.status = status
        message = json["message"]?.string
    }

    init(name: String, status: Status, message: String? = nil) {
        self.name = name
        self.status = status
        self.message = message
    }

    var updateAvailable: Bool { status == .updateAvailable || status == .tagMoved }
}

/// One component at the fingerprint a review showed (`AgentPluginComponentRefSchema`).
struct PluginComponentRef: Equatable {
    let kind: String
    let name: String
    let fingerprint: String

    init?(json: JSONValue?) {
        guard let kind = json?["kind"]?.string, let name = json?["name"]?.string, let fingerprint = json?["fingerprint"]?.string else { return nil }
        self.kind = kind
        self.name = name
        self.fingerprint = fingerprint
    }

    var json: JSONValue { ["kind": .string(kind), "name": .string(name), "fingerprint": .string(fingerprint)] }
}

struct PluginCapabilityChange: Equatable {
    let summary: String
    let before: String?
    let after: String?
    let component: PluginComponentRef?

    static func list(_ json: JSONValue?) -> [PluginCapabilityChange] {
        (json?.array ?? []).compactMap {
            guard let summary = $0["summary"]?.string else { return nil }
            return PluginCapabilityChange(summary: summary, before: $0["before"]?.string, after: $0["after"]?.string,
                                          component: PluginComponentRef(json: $0["component"]))
        }
    }
}

/// An update review, or a component review of the installed tree (`AgentPluginUpdateReviewSchema`).
/// Each parse gets its own `id`: the review queue matches reviews by identity, as the web does.
struct PluginUpdateReview: Identifiable, Equatable {
    let id = UUID()
    let name: String
    let fromSha: String
    let toSha: String
    let version: String?
    let changes: [PluginCapabilityChange]
    let warnings: [String]
    let notApplied: [PluginNotApplied]

    init?(json: JSONValue?) {
        guard let name = json?["name"]?.string, let from = json?["fromSha"]?.string, let to = json?["toSha"]?.string else { return nil }
        self.name = name
        fromSha = from
        toSha = to
        version = json?["version"]?.string
        changes = PluginCapabilityChange.list(json?["changes"])
        warnings = json?["warnings"]?.array?.compactMap(\.string) ?? []
        notApplied = PluginNotApplied.list(json?["notApplied"])
    }

    /// The component references the review showed; confirming sends exactly these (#6498).
    var reviewed: [PluginComponentRef] { changes.compactMap(\.component) }
}

/// Ties an update confirmation to the exact trees the user reviewed (`AgentPluginUpdateConsentSchema`).
struct PluginUpdateConsent: Equatable {
    let fromSha: String
    let toSha: String
    let reviewed: [PluginComponentRef]

    init(review: PluginUpdateReview) {
        fromSha = review.fromSha
        toSha = review.toSha
        reviewed = review.reviewed
    }

    var json: JSONValue {
        ["fromSha": .string(fromSha), "toSha": .string(toSha), "reviewed": .array(reviewed.map(\.json))]
    }
}

struct PluginPreviewSkill: Equatable {
    let name: String
    let description: String?
    let directives: [String]
    let ruleType: String?

    static func list(_ json: JSONValue?) -> [PluginPreviewSkill] {
        (json?.array ?? []).compactMap {
            guard let name = $0["name"]?.string else { return nil }
            return PluginPreviewSkill(name: name, description: $0["description"]?.string,
                                      directives: $0["directives"]?.array?.compactMap(\.string) ?? [], ruleType: $0["ruleType"]?.string)
        }
    }
}

struct PluginPreviewMcpServer: Equatable {
    let serverName: String
    let transport: String
    let summary: String

    static func list(_ json: JSONValue?) -> [PluginPreviewMcpServer] {
        (json?.array ?? []).compactMap {
            guard let name = $0["serverName"]?.string else { return nil }
            return PluginPreviewMcpServer(serverName: name, transport: $0["transport"]?.string ?? "", summary: $0["summary"]?.string ?? "")
        }
    }
}

/// The offline inventory of an installed tree (`AgentPluginComponentsSchema`).
struct PluginInventory: Equatable {
    let lockedSha: String
    let contentHash: String
    let skills: [PluginPreviewSkill]
    let mcpServers: [PluginPreviewMcpServer]
    /// Absent on legacy installs, which import everything.
    let importedComponents: PluginImports?

    init?(json: JSONValue?) {
        guard let sha = json?["lockedSha"]?.string, let hash = json?["contentHash"]?.string else { return nil }
        lockedSha = sha
        contentHash = hash
        skills = PluginPreviewSkill.list(json?["skills"])
        mcpServers = PluginPreviewMcpServer.list(json?["mcpServers"])
        importedComponents = PluginImports(json: json?["importedComponents"])
    }
}

/// One plugin hook handler (`PluginHookHandlerSchema`).
enum PluginHookHandler: Equatable {
    case mcpTool(server: String, tool: String, input: JSONValue, timeoutSeconds: Double?, statusMessage: String?)
    /// A Codex `command`, `prompt` or `agent` handler: shown, never run.
    case other(type: String, summary: String)
    case cursorCommand(command: String, timeoutSeconds: Double?, declared: String)
    case cursorPrompt(declared: String)

    init?(json: JSONValue?) {
        switch json?["type"]?.string {
        case "mcp_tool":
            self = .mcpTool(server: json?["server"]?.string ?? "", tool: json?["tool"]?.string ?? "", input: json?["input"] ?? .object([:]),
                            timeoutSeconds: json?["timeoutSeconds"]?.double, statusMessage: json?["statusMessage"]?.string)
        case "cursor-command":
            self = .cursorCommand(command: json?["command"]?.string ?? "", timeoutSeconds: json?["timeoutSeconds"]?.double,
                                  declared: json?["declared"]?.string ?? "")
        case "cursor-prompt":
            self = .cursorPrompt(declared: json?["declared"]?.string ?? "")
        case let type?:
            self = .other(type: type, summary: json?["summary"]?.string ?? "")
        case nil:
            return nil
        }
    }

    var isCursor: Bool {
        switch self {
        case .cursorCommand, .cursorPrompt: true
        default: false
        }
    }

    var isCursorCommand: Bool { if case .cursorCommand = self { true } else { false } }
}

/// One hooks.json hook (`AgentPluginHookSchema`); `review` is absent in an install preview.
struct PluginHook: Equatable, Identifiable {
    enum Review: String { case trusted, disabled, new, changed }

    var id: String { key }
    let key: String
    let hash: String
    let event: String
    let matcher: String?
    let handler: PluginHookHandler
    let status: String
    let source: String
    let review: Review?

    init?(json: JSONValue) {
        guard let key = json["key"]?.string, let hash = json["hash"]?.string, let handler = PluginHookHandler(json: json["handler"]) else { return nil }
        self.key = key
        self.hash = hash
        event = json["event"]?.string ?? ""
        matcher = json["matcher"]?.string
        self.handler = handler
        status = json["status"]?.string ?? "runnable"
        source = json["source"]?.string ?? ""
        review = json["review"]?.string.flatMap(Review.init(rawValue:))
    }

    static func list(_ json: JSONValue?) -> [PluginHook] { (json?.array ?? []).compactMap(PluginHook.init(json:)) }

    var runnable: Bool { status == "runnable" }
}

/// `getHooks()` (`AgentPluginHooksSchema`).
struct PluginHooks: Equatable {
    /// The first trust's file review (D30): trusting then sends its digest.
    struct FileReview: Equatable {
        let changes: [PluginCapabilityChange]
        let digest: String
    }

    let hooks: [PluginHook]
    let warnings: [String]
    let fileReview: FileReview?

    init?(json: JSONValue?) {
        guard let json, json.object != nil else { return nil }
        hooks = PluginHook.list(json["hooks"])
        warnings = json["warnings"]?.array?.compactMap(\.string) ?? []
        fileReview = json["fileReview"]?["digest"]?.string.map {
            FileReview(changes: PluginCapabilityChange.list(json["fileReview"]?["changes"]), digest: $0)
        }
    }
}

/// How Xum reads a repository as a managed plugin (`AgentPluginInstallMethodSchema`).
struct PluginInstallMethod: Equatable, Hashable {
    let kind: String
    /// Set for the marketplace entry selectors.
    let entry: String?

    init(kind: String, entry: String? = nil) {
        self.kind = kind
        self.entry = entry
    }

    init?(json: JSONValue?) {
        guard let kind = json?["kind"]?.string else { return nil }
        self.kind = kind
        entry = json?["entry"]?.string
    }

    static func list(_ json: JSONValue?) -> [PluginInstallMethod] { (json?.array ?? []).compactMap(PluginInstallMethod.init(json:)) }

    var json: JSONValue {
        var o: [String: JSONValue] = ["kind": .string(kind)]
        if let entry { o["entry"] = .string(entry) }
        return .object(o)
    }

    /// `AGENT_PLUGIN_INSTALL_METHOD_LABELS` (src/common/constants/agentPluginInstallMethods.ts).
    var label: String {
        switch kind {
        case "agent-plugin": "Agent Plugin"
        case "claude-plugin": "Claude Code plugin"
        case "cursor-plugin": "Cursor plugin"
        case "skills": "Skills"
        case "claude-marketplace": "Claude Code marketplace entry"
        case "cursor-marketplace": "Cursor marketplace entry"
        case "agents-marketplace": "Agent Plugins marketplace entry"
        default: kind
        }
    }

    /// `methodKey` (PluginInstallMethods.tsx).
    var key: String { entry.map { "\(kind):\($0)" } ?? kind }
}

/// The consent preview of a managed install (`AgentPluginInstallPreviewSchema`).
struct PluginInstallPreview: Equatable {
    struct Manifest: Equatable {
        let name: String
        let version: String?
        let description: String?
        let authorName: String?
        let license: String?
        let interface: PluginInterface?
    }

    struct ReviewedComponent: Equatable {
        let kind: String
        let name: String
        let detail: String
    }

    struct SlashCommand: Equatable {
        let name: String
        let description: String?
    }

    struct Hook: Equatable {
        let path: String
        let toolGrants: [String]
    }

    let source: PluginGitSource
    let method: PluginInstallMethod
    let methods: [PluginInstallMethod]
    let skillsCliSkills: [String]
    let installBlockedReason: String?
    let lockedSha: String
    let manifest: Manifest
    let skills: [PluginPreviewSkill]
    let mcpServers: [PluginPreviewMcpServer]
    let hook: Hook?
    let codexHooks: [PluginHook]
    let fileChanges: [PluginCapabilityChange]
    let agents: [String]
    let readonlyAgents: [String]
    let shellRemovedAgents: [String]
    let workflows: [String]
    let slashCommands: [SlashCommand]
    let reviewedComponents: [ReviewedComponent]
    let warnings: [String]
    let notApplied: [PluginNotApplied]
    let targetPath: String
    let consentDigest: String

    init?(json: JSONValue?) {
        guard let json, let source = PluginGitSource(json: json["source"]), let method = PluginInstallMethod(json: json["method"]),
              let sha = json["lockedSha"]?.string, let digest = json["consentDigest"]?.string,
              let name = json["manifest"]?["name"]?.string else { return nil }
        let strings = { (key: String) in json[key]?.array?.compactMap(\.string) ?? [] }
        let m = json["manifest"]
        self.source = source
        self.method = method
        methods = PluginInstallMethod.list(json["methods"])
        skillsCliSkills = strings("skillsCliSkills")
        installBlockedReason = json["installBlockedReason"]?.string
        lockedSha = sha
        manifest = Manifest(name: name, version: m?["version"]?.string, description: m?["description"]?.string, authorName: m?["authorName"]?.string,
                            license: m?["license"]?.string, interface: PluginInterface(json: m?["interface"]))
        skills = PluginPreviewSkill.list(json["skills"])
        mcpServers = PluginPreviewMcpServer.list(json["mcpServers"])
        hook = json["hook"]?["path"]?.string.map { Hook(path: $0, toolGrants: json["hook"]?["toolGrants"]?.array?.compactMap(\.string) ?? []) }
        codexHooks = PluginHook.list(json["codexHooks"])
        fileChanges = PluginCapabilityChange.list(json["fileChanges"])
        agents = strings("agents")
        readonlyAgents = strings("readonlyAgents")
        shellRemovedAgents = strings("shellRemovedAgents")
        workflows = strings("workflows")
        slashCommands = (json["slashCommands"]?.array ?? []).compactMap { c in c["name"]?.string.map { SlashCommand(name: $0, description: c["description"]?.string) } }
        reviewedComponents = (json["reviewedComponents"]?.array ?? []).compactMap { c in
            guard let kind = c["kind"]?.string, let name = c["name"]?.string else { return nil }
            return ReviewedComponent(kind: kind, name: name, detail: c["detail"]?.string ?? "")
        }
        warnings = strings("warnings")
        notApplied = PluginNotApplied.list(json["notApplied"])
        targetPath = json["targetPath"]?.string ?? ""
        consentDigest = digest
    }

    /// A new preview starts with every offered component selected (`selectedComponents` without a backup seed).
    var allComponents: PluginImports {
        PluginImports(skills: skills.map(\.name), mcpServers: mcpServers.map(\.serverName))
    }
}

/// The marketplace files a listing can read, in build order (`AgentPluginMarketplaceBuildSchema.file`).
enum PluginMarketplaceFile: String, CaseIterable {
    case cursor, claude, agents

    var selector: String {
        switch self {
        case .cursor: "cursor-marketplace"
        case .claude: "claude-marketplace"
        case .agents: "agents-marketplace"
        }
    }

    var build: String {
        switch self {
        case .cursor: "Cursor build"
        case .claude: "Claude build"
        case .agents: "Agent Plugins build"
        }
    }

    var name: String {
        switch self {
        case .cursor: "Cursor"
        case .claude: "Claude Code"
        case .agents: "Agent Plugins"
        }
    }
}

struct PluginMarketplaceBuild: Equatable {
    let file: PluginMarketplaceFile
    let source: String
    let skillCount: Int?
    let installable: Bool
    let reason: String?
}

struct PluginMarketplaceEntry: Equatable {
    let name: String
    let description: String?
    let builds: [PluginMarketplaceBuild]

    var pickable: Bool { builds.contains(where: \.installable) }
}

/// A repository whose only package is a marketplace (`AgentPluginMarketplaceListingSchema`).
struct PluginMarketplaceListing: Equatable {
    let name: String
    let description: String?
    let owner: String?
    let source: PluginGitSource
    let lockedSha: String
    let entries: [PluginMarketplaceEntry]
    let methods: [PluginInstallMethod]
    let warnings: [String]

    init?(json: JSONValue?) {
        guard let json, let source = PluginGitSource(json: json["source"]), let sha = json["lockedSha"]?.string else { return nil }
        name = json["name"]?.string ?? ""
        description = json["description"]?.string
        owner = json["owner"]?.string
        self.source = source
        lockedSha = sha
        entries = (json["entries"]?.array ?? []).compactMap { e in
            guard let name = e["name"]?.string else { return nil }
            let builds: [PluginMarketplaceBuild] = (e["builds"]?.array ?? []).compactMap { b in
                guard let file = b["file"]?.string.flatMap(PluginMarketplaceFile.init(rawValue:)) else { return nil }
                return PluginMarketplaceBuild(file: file, source: b["source"]?.string ?? "", skillCount: b["skillCount"]?.int,
                                              installable: b["installable"]?.bool ?? false, reason: b["reason"]?.string)
            }
            return builds.isEmpty ? nil : PluginMarketplaceEntry(name: name, description: e["description"]?.string, builds: builds)
        }
        methods = PluginInstallMethod.list(json["methods"])
        warnings = json["warnings"]?.array?.compactMap(\.string) ?? []
    }
}

/// What a preview found (`AgentPluginSourcePreviewSchema`).
enum PluginSourcePreview: Equatable {
    case plugin(PluginInstallPreview)
    case marketplace(PluginMarketplaceListing)

    init?(json: JSONValue?) {
        switch json?["kind"]?.string {
        case "plugin": guard let p = PluginInstallPreview(json: json?["preview"]) else { return nil }; self = .plugin(p)
        case "marketplace": guard let m = PluginMarketplaceListing(json: json?["marketplace"]) else { return nil }; self = .marketplace(m)
        default: return nil
        }
    }
}

enum PluginHookTrust: String { case trusted, disabled }

/// The Plugins page's calls, one for one with the web's (PluginsSettingsSection.tsx and friends).
enum PluginCalls {
    static let listForSettings = SettingsCall("agentPlugins/listForSettings")
    static let checkUpdates = SettingsCall("agentPlugins/checkUpdates")
    static let containerLocation = SettingsCall("agentPlugins/containerLocation")
    static let signOutPluginServers = SettingsCall("agentPlugins/signOutPluginServers")

    /// Optional fields are trimmed and sent as null when empty (`optionalField`).
    static func preview(input: String, ref: String, subpath: String, method: PluginInstallMethod?) -> SettingsCall {
        SettingsCall("agentPlugins/preview", [
            "input": .string(input.trimmingCharacters(in: .whitespacesAndNewlines)),
            "ref": .optional(PluginSettings.optionalField(ref)),
            "subpath": .optional(PluginSettings.optionalField(subpath)),
            "method": method?.json ?? .null,
        ])
    }

    static func skillsCliCommand(source: String, skills: [String]) -> SettingsCall {
        SettingsCall("agentPlugins/skillsCliCommand", ["source": .string(source), "skills": .array(skills.map(JSONValue.string))])
    }

    /// `source` differs from the preview's only for a backed-up plugin (`installSource`).
    static func install(_ preview: PluginInstallPreview, selected: PluginImports, source: PluginGitSource? = nil) -> SettingsCall {
        SettingsCall("agentPlugins/install", [
            "source": (source ?? preview.source).json,
            "method": preview.method.json,
            "expectedSha": .string(preview.lockedSha),
            "expectedConsentDigest": .string(preview.consentDigest),
            "importedComponents": selected.json,
        ])
    }

    static func getComponents(_ name: String) -> SettingsCall { SettingsCall("agentPlugins/getComponents", ["name": .string(name)]) }

    static func setComponents(_ name: String, inventory: PluginInventory, selected: PluginImports) -> SettingsCall {
        SettingsCall("agentPlugins/setComponents", [
            "name": .string(name),
            "expectedLockedSha": .string(inventory.lockedSha),
            "expectedContentHash": .string(inventory.contentHash),
            "expectedImportedComponents": inventory.importedComponents?.json ?? .null,
            "importedComponents": selected.json,
        ])
    }

    static func getHooks(_ name: String) -> SettingsCall { SettingsCall("agentPlugins/getHooks", ["name": .string(name)]) }

    /// The hash is the one on screen, and the file digest the one of the files on screen: the
    /// backend refuses either if it changed since (PluginHooksPanel.tsx `decide`).
    static func setHookTrust(_ name: String, hook: PluginHook, state: PluginHookTrust, fileReviewDigest: String?) -> SettingsCall {
        var o: [String: JSONValue] = ["name": .string(name), "key": .string(hook.key), "hash": .string(hook.hash), "state": .string(state.rawValue)]
        if let fileReviewDigest { o["fileReviewDigest"] = .string(fileReviewDigest) }
        return SettingsCall("agentPlugins/setHookTrust", .object(o))
    }

    static func uninstall(_ name: String, deletePluginData: Bool) -> SettingsCall {
        SettingsCall("agentPlugins/uninstall", ["name": .string(name), "deletePluginData": .bool(deletePluginData)])
    }

    static func previewUpdate(_ name: String) -> SettingsCall { SettingsCall("agentPlugins/previewUpdate", ["name": .string(name)]) }

    /// The per-plugin Update: `consent` is null for an update without capability changes.
    static func update(_ name: String, consent: PluginUpdateConsent?) -> SettingsCall {
        SettingsCall("agentPlugins/update", ["name": .string(name), "consent": consent?.json ?? .null])
    }

    /// Update all sends no consent at all: it applies only updates whose review has no changes.
    static func updateWithoutConsent(_ name: String) -> SettingsCall { SettingsCall("agentPlugins/update", ["name": .string(name)]) }

    static func previewComponentReview(_ name: String) -> SettingsCall {
        SettingsCall("agentPlugins/previewComponentReview", ["name": .string(name)])
    }

    static func confirmComponentReview(_ review: PluginUpdateReview) -> SettingsCall {
        SettingsCall("agentPlugins/confirmComponentReview", [
            "name": .string(review.name), "expectedLockedSha": .string(review.fromSha), "reviewed": .array(review.reviewed.map(\.json)),
        ])
    }
}

/// A Result route's answer: its value, or the error of a `{success: false}` refusal.
enum PluginOutcome {
    case ok(JSONValue)
    case refused(String)

    /// APIClient throws a refusal as `.rejected`; a transport failure still throws.
    static func of(_ perform: (SettingsCall) async throws -> JSONValue, _ call: SettingsCall) async throws -> PluginOutcome {
        do {
            return .ok(try await perform(call))
        } catch APIError.rejected(let message) {
            return .refused(message)
        }
    }
}

/// The outcome of Update all (updateAllPlugins.ts).
struct PluginUpdateAllResult: Equatable {
    struct Failure: Equatable {
        let name: String
        let error: String
    }

    var updated: [String] = []
    var reviews: [PluginUpdateReview] = []
    var failures: [Failure] = []
    /// Moved tags are not bulk-applied: each needs a per-plugin review.
    var tagMoved: [String] = []
    /// An unreachable remote is an unknown state, never "up to date".
    var checkFailures: [String] = []
}

struct PluginStatusMessage: Equatable {
    let message: String
    let warning: Bool
}

/// The update reviews that wait for the user (`useUpdateReviewQueue`). The open one is the first
/// whose plugin has a managed row, so a review of a plugin that is gone does not hide the others.
struct PluginUpdateReviewQueue {
    private(set) var reviews: [PluginUpdateReview] = []

    func open(_ items: [PluginListItem]?) -> PluginUpdateReview? {
        reviews.first { review in items?.contains { $0.managed && $0.name == review.name } == true }
    }

    mutating func show(_ shown: [PluginUpdateReview]) { reviews = shown }

    /// By identity: `nil` settles nothing.
    mutating func settle(_ settled: PluginUpdateReview?) {
        guard let settled else { return }
        reviews.removeAll { $0.id == settled.id }
    }

    mutating func clear() { reviews = [] }

    /// A plugin that is gone has no row to hold its review, so nothing could settle it.
    mutating func drop(_ name: String) { reviews.removeAll { $0.name == name } }
}

/// Pure helpers of the Plugins page, ported from the web section and its utilities.
enum PluginSettings {
    /// `optionalField`: trimmed text, or nil when empty.
    static func optionalField(_ value: String) -> String? {
        let t = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    /// `displayRepoUrl` (src/common/utils/agentPluginSource.ts).
    static func displayRepoUrl(_ url: String) -> String {
        var s = url
        if s.hasPrefix("https://") { s.removeFirst("https://".count) }
        if let r = s.range(of: "^git@([^:]+):", options: .regularExpression) {
            let host = s[r].dropFirst("git@".count).dropLast()
            s.replaceSubrange(r, with: host + "/")
        }
        if s.hasSuffix(".git") { s.removeLast(4) }
        return s
    }

    static func subpathSuffix(_ subpath: String?) -> String { subpath.map { "/\($0)" } ?? "" }

    /// `formatSource`: "github.com/foo/grill @ main"; a commit ref shows its first 12 characters.
    static func formatSource(_ source: PluginGitSource) -> String {
        let ref = source.refType == "commit" ? String(source.ref.prefix(12)) : source.ref
        return "\(displayRepoUrl(source.url))\(subpathSuffix(source.subpath)) @ \(ref)"
    }

    static func counts(_ item: PluginListItem) -> String {
        "\(item.importedSkillCount ?? item.skillCount) of \(item.skillCount) skills imported · "
            + "\(item.importedMcpServerCount ?? item.mcpServerCount) of \(item.mcpServerCount) MCP servers imported · \(item.location)"
    }

    static func sourceLine(_ item: PluginListItem) -> String? {
        item.source.map { formatSource($0) + (item.lockedSha.map { " · \($0.prefix(12))" } ?? "") }
    }

    /// The label of a skill that Xum made from a Cursor rule (`RULE_TYPE_LABEL`).
    static func ruleTypeLabel(_ ruleType: String?) -> String? {
        switch ruleType {
        case "always-apply": "always-apply rule, loaded on request in Xum"
        case "description": "rule"
        case "glob": "glob rule, not attached by file in Xum"
        case "manual": "manual rule"
        default: nil
        }
    }

    /// What a save replaces: the inventory's names that are imported, so Clear can empty a legacy
    /// (import everything) selection too (`effectiveImports`).
    static func effectiveImports(_ inventory: PluginInventory) -> PluginImports {
        let imported = inventory.importedComponents
        return PluginImports(skills: inventory.skills.map(\.name).filter { imported?.skills.contains($0) ?? true },
                             mcpServers: inventory.mcpServers.map(\.serverName).filter { imported?.mcpServers.contains($0) ?? true })
    }

    /// `sameImports`: the same names per group, in any order; nil equals only nil.
    static func sameImports(_ a: PluginImports?, _ b: PluginImports?) -> Bool {
        guard let a, let b else { return a == nil && b == nil }
        return PluginComponentGroup.allCases.allSatisfy { Set(a[$0]) == Set(b[$0]) }
    }

    static func changeCounts(selected: PluginImports, imported: PluginImports) -> (added: Int, removed: Int) {
        PluginComponentGroup.allCases.reduce((0, 0)) { total, group in
            (total.0 + selected[group].filter { !imported[group].contains($0) }.count,
             total.1 + imported[group].filter { !selected[group].contains($0) }.count)
        }
    }

    static func installMethodChoicesShown(methods: [PluginInstallMethod], cliOffered: Bool) -> Bool {
        methods.count + (cliOffered ? 1 : 0) >= 2
    }

    // MARK: Hooks

    static let hookDefaultTimeoutSeconds = 10.0
    static let hookMaxTimeoutSeconds = 30.0
    static let cursorRunnableHookEvents: Set<String> = ["afterFileEdit", "afterAgentResponse", "stop"]
    static let cursorHookRemoteNote = "Does not run in remote workspaces (SSH, Docker and devcontainer)."

    /// `describePluginHookHandler`: the one-line summary of the consent preview and the review.
    static func describeHandler(_ handler: PluginHookHandler) -> String {
        switch handler {
        case .cursorCommand(let command, let timeout, _): "command \(showOneLineControls(command)), \(describeTimeout(timeout))"
        case .cursorPrompt: "prompt hook"
        case .other(let type, let summary): "\(type): \(summary)"
        case .mcpTool(let server, let tool, _, let timeout, let statusMessage):
            "MCP tool \(server) / \(tool), \(describeTimeout(timeout))" + (statusMessage.map { ", status \"\($0)\"" } ?? "")
        }
    }

    /// The timeout the call runs with (the runner caps it); a capped one also names what it declares.
    static func describeTimeout(_ declared: Double?) -> String {
        let seconds = min(declared ?? hookDefaultTimeoutSeconds, hookMaxTimeoutSeconds)
        guard let declared else { return "default timeout \(jsNumber(seconds))s" }
        if declared == seconds { return "timeout \(jsNumber(seconds))s" }
        return "timeout \(jsNumber(seconds))s (declares \(declared > 1e9 ? "over 10^9" : jsNumber(declared))s, capped)"
    }

    /// `hookStatusNote`: why a hook never runs, or nil for a hook that can.
    static func hookStatusNote(_ hook: PluginHook) -> String? {
        if !hook.handler.isCursor {
            switch hook.status {
            case "unsupported-handler": return "Never runs: Xum runs only mcp_tool hooks."
            case "ignored-event": return "Never runs: Xum does not use this event."
            case "claude-plugin": return "Never runs: Xum does not run Claude Code plugin hooks."
            default: return nil
            }
        }
        let reason: String? = if case .cursorPrompt = hook.handler {
            "prompt hooks are not applied in Xum"
        } else if !cursorRunnableHookEvents.contains(hook.event) {
            "event not applied in Xum"
        } else if hook.matcher != nil {
            "matcher not applied in Xum"
        } else {
            nil
        }
        return reason.map { "Never runs: \($0)." }
    }

    /// `hooksRunNote`: the note above an install preview's hooks must be true for every hook listed.
    static func hooksRunNote(_ hooks: [PluginHook]) -> String {
        let neverRun = hooks.filter { !$0.runnable }.count
        if neverRun == hooks.count { return "Xum never runs these hooks." }
        let untilTrusted = "None of these run until you trust each one in Settings → Plugins."
        return neverRun == 0 ? untilTrusted : "\(untilTrusted) Hooks marked \"Never runs\" do not run at all."
    }

    /// `hooksIntro`: a Claude Code plugin's hooks never run, so the trust promise would be false.
    static func hooksIntro(_ data: PluginHooks?) -> String {
        if let data, !data.hooks.isEmpty, data.hooks.allSatisfy({ !$0.runnable }) {
            return "Hooks from hooks.json. Xum never runs these hooks."
        }
        return "Hooks from hooks.json. A hook runs only after you trust it, and only while it stays unchanged."
    }

    static func reviewLabel(_ review: PluginHook.Review) -> String {
        switch review {
        case .trusted: "trusted"
        case .disabled: "turned off"
        case .new: "needs review"
        case .changed: "changed, needs review"
        }
    }

    /// The hashed part of a hook that its summary leaves out, in full: an mcp_tool input as the
    /// web formats it, or a Cursor entry exactly as declared with its invisible controls marked
    /// (`hookReviewDetail`). The web cuts long texts and makes Trust wait for "Show full"; this
    /// page always shows the whole text instead.
    static func hookDetail(_ handler: PluginHookHandler) -> (noun: String, text: String)? {
        switch handler {
        case .mcpTool(_, _, let input, _, _):
            guard let object = input.object, !object.isEmpty else { return nil }
            return ("input", formatHookInput(input))
        case .cursorCommand(_, _, let declared), .cursorPrompt(let declared):
            return ("entry", showInvisibleControls(declared))
        case .other:
            return nil
        }
    }

    /// `formatPluginHookInput`: pretty-printed while small, compact JSON otherwise.
    static func formatHookInput(_ input: JSONValue) -> String {
        let compact = jsonStringify(input, indent: nil)
        return compact.utf16.count <= 2048 ? jsonStringify(input, indent: "  ") : compact
    }

    /// `JSON.stringify` for a parsed value. Object keys come out sorted: the parsed tree does not
    /// keep the server's key order.
    static func jsonStringify(_ value: JSONValue, indent: String?, depth: Int = 0) -> String {
        switch value {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .number(let n): return jsNumber(n)
        case .string(let s): return jsQuote(s)
        case .array(let a):
            if a.isEmpty { return "[]" }
            let items = a.map { jsonStringify($0, indent: indent, depth: depth + 1) }
            guard let indent else { return "[" + items.joined(separator: ",") + "]" }
            let inner = String(repeating: indent, count: depth + 1)
            return "[\n" + items.map { inner + $0 }.joined(separator: ",\n") + "\n" + String(repeating: indent, count: depth) + "]"
        case .object(let o):
            if o.isEmpty { return "{}" }
            let keys = o.keys.sorted()
            guard let indent else {
                return "{" + keys.map { jsQuote($0) + ":" + jsonStringify(o[$0]!, indent: nil, depth: depth + 1) }.joined(separator: ",") + "}"
            }
            let inner = String(repeating: indent, count: depth + 1)
            let fields = keys.map { inner + jsQuote($0) + ": " + jsonStringify(o[$0]!, indent: indent, depth: depth + 1) }
            return "{\n" + fields.joined(separator: ",\n") + "\n" + String(repeating: indent, count: depth) + "}"
        }
    }

    /// JavaScript's Number to String, from Swift's shortest round-trip digits.
    static func jsNumber(_ d: Double) -> String {
        guard d.isFinite else { return "null" }
        if d == 0 { return "0" }
        let parts = "\(abs(d))".lowercased().split(separator: "e", maxSplits: 1)
        let mantissa = String(parts[0])
        let exponent = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
        let dot = mantissa.firstIndex(of: ".")
        let whole = dot.map { String(mantissa[..<$0]) } ?? mantissa
        let fraction = dot.map { String(mantissa[mantissa.index(after: $0)...]) } ?? ""
        var digits = whole + fraction
        var point = whole.count + exponent
        while digits.count > 1, digits.hasPrefix("0") {
            digits.removeFirst()
            point -= 1
        }
        while digits.count > 1, digits.hasSuffix("0") { digits.removeLast() }
        let k = digits.count
        let s: String
        if k <= point, point <= 21 {
            s = digits + String(repeating: "0", count: point - k)
        } else if point > 0, point <= 21 {
            s = String(digits.prefix(point)) + "." + String(digits.dropFirst(point))
        } else if point > -6, point <= 0 {
            s = "0." + String(repeating: "0", count: -point) + digits
        } else {
            let e = point - 1
            let rest = digits.dropFirst()
            s = String(digits.prefix(1)) + (rest.isEmpty ? "" : "." + rest) + "e" + (e < 0 ? "-" : "+") + String(abs(e))
        }
        return d < 0 ? "-" + s : s
    }

    static func jsQuote(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        return out + "\""
    }

    // MARK: Review text (src/common/utils/agentPluginReviewText.ts)

    /// Review text as the user reads it: characters that render invisibly, reorder text or break
    /// lines unseen become a visible `<U+XXXX>` mark. Tab and LF stay; a CR stays before LF.
    static func showInvisibleControls(_ text: String) -> String { markControls(text, oneLine: false) }

    /// The same, plus tab, LF and CR: a one-line value never holds them legitimately.
    static func showOneLineControls(_ text: String) -> String { markControls(text, oneLine: true) }

    private static func markControls(_ text: String, oneLine: Bool) -> String {
        let scalars = Array(text.unicodeScalars)
        var out = String.UnicodeScalarView()
        for (i, s) in scalars.enumerated() {
            let next = i + 1 < scalars.count ? scalars[i + 1] : nil
            if isMarked(s, next: next, oneLine: oneLine) {
                out.append(contentsOf: mark(s).unicodeScalars)
            } else {
                out.append(s)
            }
        }
        return String(out)
    }

    private static func isMarked(_ s: Unicode.Scalar, next: Unicode.Scalar?, oneLine: Bool) -> Bool {
        let v = s.value
        if s.properties.isDefaultIgnorableCodePoint || v == 0x061C || (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v)
            || v == 0x2028 || v == 0x2029 {
            return true
        }
        guard s.properties.generalCategory == .control else { return false }
        if oneLine { return true }
        switch v {
        case 0x09, 0x0A: return false
        case 0x0D: return next?.value != 0x0A
        default: return true
        }
    }

    private static func mark(_ s: Unicode.Scalar) -> String {
        let hex = String(s.value, radix: 16, uppercase: true)
        return "<U+" + String(repeating: "0", count: max(0, 4 - hex.count)) + hex + ">"
    }

    // MARK: Skills CLI (src/common/utils/skillsCliSource.ts)

    static let skillsCliRefOrSubpathProblem =
        "The Skills CLI method installs from the default branch of the whole repository. Remove the @ref or the subpath."
    static let skillsCliNotRemoteProblem = "The Skills CLI method needs an https:// or ssh:// repository URL or owner/repo shorthand."
    static let skillsCliUnsafeCharacterProblem =
        "The Skills CLI method takes only letters, digits and @ _ + = : , . / - in the source, so its command is safe to paste into any shell. Remove the other characters (also a ? query or a # fragment)."
    static let skillsCliNotGitHttpsProblem =
        "The Skills CLI reads this https:// URL as a download, not a git repository. Use the clone URL that ends in .git."

    private static func matches(_ s: String, _ pattern: String) -> Bool { s.range(of: pattern, options: .regularExpression) != nil }

    /// The https URLs that the pinned skills CLI clones with git.
    static func isSkillsCliGitHttpsUrl(_ url: String) -> Bool {
        guard let parsed = URLComponents(string: url), let host = parsed.host?.lowercased() else { return false }
        if host == "github.com" || host == "gitlab.com" { return true }
        if url.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)[0]
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)[0].hasSuffix(".git") {
            return true
        }
        let segments = parsed.percentEncodedPath.split(separator: "/").map(String.init)
        guard let gitIndex = segments.firstIndex(of: "_git") else { return false }
        return gitIndex < segments.count - 1
    }

    static func isSkillsCliRemoteUrl(_ url: String) -> Bool {
        if url.hasPrefix("https://") { return true }
        if url.hasPrefix("ssh://") { return matches(url, "^ssh://(?:[A-Za-z0-9._][^@/]*@)?[A-Za-z0-9\\[]") }
        return matches(url, "^[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:")
    }

    /// Why the Skills CLI cannot install `input`, or nil when it can.
    static func skillsCliSourceProblem(_ input: String) -> String? {
        let source = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = sourceShapeProblem(source) { return problem }
        return matches(source, "^[A-Za-z0-9@_+=:,./-]+$") ? nil : skillsCliUnsafeCharacterProblem
    }

    private static func sourceShapeProblem(_ source: String) -> String? {
        if isSkillsCliRemoteUrl(source) {
            return source.hasPrefix("https://") && !isSkillsCliGitHttpsUrl(source) ? skillsCliNotGitHttpsProblem : nil
        }
        if matches(source, "[:\\\\]") || matches(source, "^[/~.]") { return skillsCliNotRemoteProblem }
        let trimmed = source.hasSuffix("/") ? String(source.dropLast()) : source
        if source.contains("@") || trimmed.components(separatedBy: "/").count > 2 { return skillsCliRefOrSubpathProblem }
        return nil
    }

    /// `offersSkillsCli`: the CLI gets only the source text, so a branch or folder in the other
    /// fields would install other skills than the preview showed.
    static func offersSkillsCli(input: String, ref: String, subpath: String, skills: [String]) -> Bool {
        !skills.isEmpty && ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && subpath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && skillsCliSourceProblem(input) == nil
    }

    // MARK: Marketplace (PluginMarketplaceListing.tsx)

    /// "Cursor marketplace", "Cursor and Claude Code marketplaces", ...
    static func marketplaceFilesLabel(_ listing: PluginMarketplaceListing) -> String {
        let files = Set(listing.entries.flatMap { $0.builds.map(\.file) })
        let names = PluginMarketplaceFile.allCases.filter(files.contains).map(\.name)
        guard let last = names.last else { return "Marketplace" }
        if names.count == 1 { return "\(last) marketplace" }
        return "\(names.dropLast().joined(separator: ", ")) and \(last) marketplaces"
    }

    /// The entry picked first: the one previewed before Back, else the first one that installs.
    /// By row index, since a marketplace can list one name twice.
    static func initialPick(_ entries: [PluginMarketplaceEntry], again: String?) -> Int? {
        entries.firstIndex { $0.pickable && $0.name == again } ?? entries.firstIndex(where: \.pickable)
    }

    static func previewLabel(_ entry: PluginMarketplaceEntry, _ build: PluginMarketplaceBuild) -> String {
        entry.builds.count == 1 ? "Preview \(entry.name)" : "Preview \(build.file.build)"
    }

    static func entrySelector(_ entry: PluginMarketplaceEntry, _ build: PluginMarketplaceBuild) -> PluginInstallMethod {
        PluginInstallMethod(kind: build.file.selector, entry: entry.name)
    }

    // MARK: Update all (updateAllPlugins.ts, PluginsUpdateAll.tsx)

    /// Managed rows only, like the per-plugin Update: an unmanaged plugin can share a managed one's name.
    static func updateAllChecks(_ items: [PluginListItem]?, _ checks: [String: PluginUpdateCheck]) -> [PluginUpdateCheck] {
        (items ?? []).compactMap { $0.managed ? checks[$0.name] : nil }
    }

    /// Each pending update is previewed first, one plugin at a time. A capability-changing update
    /// is never applied here: it comes back as a review for the user to confirm.
    static func updateAll(_ checks: [PluginUpdateCheck], perform: (SettingsCall) async throws -> JSONValue,
                          onProgress: (String) -> Void) async -> PluginUpdateAllResult {
        let names = { (status: PluginUpdateCheck.Status) in checks.filter { $0.status == status }.map(\.name) }
        var result = PluginUpdateAllResult(tagMoved: names(.tagMoved), checkFailures: names(.error))
        for name in names(.updateAvailable) {
            onProgress(name)
            do {
                switch try await PluginOutcome.of(perform, PluginCalls.previewUpdate(name)) {
                case .refused(let error):
                    result.failures.append(.init(name: name, error: error))
                case .ok(let json):
                    guard let review = PluginUpdateReview(json: json["data"]) else { throw APIError.decoding }
                    if !review.changes.isEmpty {
                        result.reviews.append(review)
                    } else if case .refused(let error) = try await PluginOutcome.of(perform, PluginCalls.updateWithoutConsent(name)) {
                        result.failures.append(.init(name: name, error: error))
                    } else {
                        result.updated.append(name)
                    }
                }
            } catch {
                result.failures.append(.init(name: name, error: error.localizedDescription))
            }
        }
        return result
    }

    /// The run's summary once only the `waiting` reviews still need the user (`summarizeRemaining`);
    /// nil when nothing is left to say.
    static func updateAllStatus(_ result: PluginUpdateAllResult, waiting: [PluginUpdateReview]) -> PluginStatusMessage? {
        let reviews = result.reviews.filter { r in waiting.contains { $0.id == r.id } }
        var parts: [String] = []
        if !result.updated.isEmpty { parts.append("Updated \(result.updated.joined(separator: ", "))") }
        if !result.failures.isEmpty {
            parts.append("Update failed: \(result.failures.map { "\($0.name): \($0.error)" }.joined(separator: "; "))")
        }
        if !reviews.isEmpty { parts.append("Review needed for \(reviews.map(\.name).joined(separator: ", "))") }
        if !result.tagMoved.isEmpty { parts.append("Tag moved for \(result.tagMoved.joined(separator: ", "))") }
        if !result.checkFailures.isEmpty { parts.append("Update check failed for \(result.checkFailures.joined(separator: ", "))") }
        guard !parts.isEmpty else { return nil }
        let unexpected = !result.failures.isEmpty || !result.checkFailures.isEmpty || !result.tagMoved.isEmpty
        return PluginStatusMessage(message: parts.joined(separator: ". "), warning: unexpected)
    }

    // MARK: Review panels

    enum ReviewMode { case update, components }

    static func reviewIntro(_ review: PluginUpdateReview, mode: ReviewMode) -> String {
        switch mode {
        case .update: "This update\(review.version.map { " (v\($0))" } ?? "") changes what the plugin can do. Review the changes before applying it:"
        case .components: "These plugin components have not been reviewed on this install. Review them before you approve them:"
        }
    }

    static func reviewCommits(_ review: PluginUpdateReview, mode: ReviewMode) -> String {
        switch mode {
        case .update: "\(review.fromSha.prefix(12)) → \(review.toSha.prefix(12))"
        case .components: String(review.fromSha.prefix(12))
        }
    }

    static func reviewedKindLabel(_ kind: String) -> String {
        switch kind {
        case "skills": "Skill"
        case "mcpServers": "MCP server"
        case "workflows": "Workflow"
        case "agents": "Agent"
        case "slashCommands": "Slash command"
        default: kind
        }
    }

    static func readonlyAgentNote(_ preview: PluginInstallPreview, _ agent: String) -> String? {
        guard preview.readonlyAgents.contains(agent) else { return nil }
        return "(edit tools removed, \(preview.shellRemovedAgents.contains(agent) ? "shell removed" : "shell still available"))"
    }

    static func pendingSignOutText(servers: [String]) -> String {
        "Managed plugins are unavailable to agents until Xum finishes signing out of a plugin MCP server whose sign-in changed in an update"
            + (servers.isEmpty ? "" : ": \(servers.joined(separator: ", "))") + ". Xum retries on its own and each time you open this section."
    }
}
