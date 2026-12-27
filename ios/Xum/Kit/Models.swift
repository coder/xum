import Foundation
import Synchronization

enum RuntimeKind: String, Sendable, CaseIterable {
    case worktree, local, ssh, docker, devcontainer, coder, unknown
    var label: String {
        switch self {
        case .worktree: "Worktree"
        case .local: "Local"
        case .ssh: "SSH"
        case .docker: "Docker"
        case .devcontainer: "Dev container"
        case .coder: "Coder"
        case .unknown: "Runtime"
        }
    }
}

struct Workspace: Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var title: String?
    var projectName: String
    var projectPath: String
    var runtime: RuntimeKind
    var isScratch: Bool
    var parentWorkspaceId: String?
    /// The workspace that created this one: a sub-agent's parent, or the owner of a
    /// task(kind: "workspace") target. An older server never sends it.
    var creatorWorkspaceId: String?
    /// Ephemeral side chat of another workspace: private to its owning flow, never listed.
    var isSideChat = false
    var createdAt: Date?
    /// The web's pin ordering key (`pinnedAt`, ISO 8601); see `isPinned`.
    var pinnedAt: String?
    var archivedAt: String?
    var unarchivedAt: String?
    var raw: JSONValue

    /// What rows and chat titles show: the branch-like name (`feature/docs`) for checkouts, the
    /// title for scratch chats.
    var displayName: String {
        if let t = title, !t.isEmpty { return t }
        return name
    }

    func chatSubtitle(branch: String?) -> String? {
        guard !isSideChat, !isScratch else { return nil }
        // Use the same fallback as Workspace Info. Probing Git just to draw the header would
        // wake stopped runtimes.
        let checkout = branch ?? name
        var parts: [String] = []
        if !projectName.isEmpty, projectName != displayName { parts.append(projectName) }
        if !checkout.isEmpty, checkout != displayName, checkout != projectName, checkout != id { parts.append(checkout) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        name = json["name"]?.string ?? id
        title = json["title"]?.string
        projectName = json["projectName"]?.string ?? ""
        projectPath = json["projectPath"]?.string ?? ""
        let rt = json["runtimeConfig"]?["type"]?.string ?? "local"
        runtime = RuntimeKind(rawValue: rt) ?? .unknown
        isScratch = json["kind"]?.string == "scratch"
        parentWorkspaceId = json["parentWorkspaceId"]?.string ?? json["sideChatParentWorkspaceId"]?.string
        isSideChat = json["sideChatParentWorkspaceId"]?.string != nil
        creatorWorkspaceId = json["creatorWorkspaceId"]?.string
        createdAt = json["createdAt"]?.string.flatMap(XumTimestamp.parseFractional)
        pinnedAt = json["pinnedAt"]?.string
        archivedAt = json["archivedAt"]?.string
        unarchivedAt = json["unarchivedAt"]?.string
        raw = json
    }

    /// The delegated creator. A sub-agent from an older server falls back to its parent.
    var treeParentId: String? { creatorWorkspaceId ?? parentWorkspaceId }

    /// CLI runs nest in the sidebar without becoming tasks owned by their source.
    var sidebarParentId: String? { treeParentId ?? raw["sourceWorkspaceId"]?.string }

    /// src/common/utils/archive.ts isWorkspaceArchived: archived unless unarchived later.
    var isArchived: Bool {
        guard let a = archivedAt else { return false }
        guard let u = unarchivedAt else { return true }
        return Workspace.ms(a) > Workspace.ms(u)
    }

    var hasKeptWorktree: Bool { isArchived && Self.ownsWorktree(raw) }

    nonisolated static func ownsWorktree(_ metadata: JSONValue) -> Bool {
        guard metadata["kind"]?.string != "scratch", metadata["taskIsolation"]?.string != "none",
              metadata["sideChatParentWorkspaceId"]?.string == nil, metadata["transcriptOnly"]?.bool != true,
              metadata["isRemoving"]?.bool != true, metadata["isInitializing"]?.bool != true,
              let runtime = metadata["runtimeConfig"] else { return false }
        if let projects = metadata["projects"]?.array,
           projects.count > 1 || projects.contains(where: { $0["projectPath"]?.string != metadata["projectPath"]?.string }) { return false }
        // isWorktreeRuntime also accepts a legacy local runtime with any string srcBaseDir.
        return runtime["type"]?.string == "worktree" || (runtime["type"]?.string == "local" && runtime["srcBaseDir"]?.string != nil)
    }

    var canRunCleanup: Bool {
        hasKeptWorktree && raw["namedWorkspacePath"]?.string != nil
    }

    /// src/common/utils/pin.ts isWorkspacePinnable: live root chats only.
    var isPinnable: Bool { parentWorkspaceId == nil && !isArchived }
    var isPinned: Bool { !(pinnedAt ?? "").isEmpty && isPinnable }

    /// workspaceFiltering.ts getHiddenRowParentId: the row that stands in for this one while
    /// `ui.sidebarHideSubAgents` is on. A chat the user pinned stays listed.
    var hiddenRowParentId: String? { parentWorkspaceId ?? (isPinned ? nil : sidebarParentId) }

    /// The workspace has its own scheduled heartbeat (`heartbeat.enabled` in its metadata).
    var heartbeatEnabled: Bool { raw["heartbeat"]?["enabled"]?.bool == true }
    /// The workspace is no one's child (the web's RightSidebar: parentWorkspaceId != null is a
    /// child workspace), so it owns its own settings rows. A side chat has no parentWorkspaceId
    /// and keeps the heartbeat row as on the web; its workspace menu is empty anyway.
    var isTopLevelWorkspace: Bool { raw["parentWorkspaceId"]?.string == nil }
    var canConfigureHeartbeat: Bool { isTopLevelWorkspace }
    /// A child workspace's Goal tab is the web's read-only "No goal is set" note (GoalTab.tsx),
    /// so there is nothing to configure: only a top-level workspace gets the goal menu item.
    var canConfigureGoal: Bool { isTopLevelWorkspace }

    /// Epoch ms of an ISO timestamp, 0 when it does not parse (the web's Date.parse fallback).
    static func ms(_ iso: String?) -> Double {
        iso.flatMap(XumTimestamp.parse).map { $0.timeIntervalSince1970 * 1000 } ?? 0
    }

    /// The pull requests the agent linked to this chat (`xum tool pull_request`).
    var pullRequestUrls: [String] { raw["pullRequestUrls"]?.array?.compactMap(\.string) ?? [] }

    /// The metadata fields the PR/stack badge's checkout depends on, the web's
    /// statusRefreshInputs.ts: the backend resolves the checkout (and its cwd) from name, paths
    /// and runtime, and the lifecycle states decide whether a probe can run at all. A change to
    /// any of them re-probes the badge immediately; a title, pin or model change must not.
    var statusRefreshInputs: [JSONValue?] {
        [
            raw["name"],
            raw["projectPath"],
            raw["projectName"],
            raw["namedWorkspacePath"],
            raw["subProjectPath"],
            raw["runtimeConfig"],
            raw["projects"],
            raw["isInitializing"],
            raw["isRemoving"],
            raw["incompatibleRuntime"],
            raw["transcriptOnly"],
            raw["archivedAt"],
            raw["unarchivedAt"],
            raw["pullRequestUrls"],
        ]
    }
}

struct StatusLine: Hashable, Sendable {
    var emoji: String
    var message: String
}

struct WorkspaceActivity: Hashable, Sendable {
    /// AgentListItem getVisualState: the row is active (its spinner, the Running tab and filter).
    static func isRowActive(_ a: WorkspaceActivity?, delegated: DelegatedActivity) -> Bool {
        a?.streaming == true || a?.activeWorkflowRunIds.isEmpty == false || delegated.activeCount > 0
    }

    var recency: Date?
    var streaming: Bool
    var lastModel: String?
    var lastThinkingLevel: String?
    var displayStatus: StatusLine?
    var todoStatus: StatusLine?
    var hasTodos: Bool
    /// The streaming turn is a compaction (the web does not notify for those).
    var isCompaction: Bool
    /// Pending, running or backgrounded top-level workflow runs of this workspace.
    var activeWorkflowRunIds: [String] = []
    /// Background bash processes with an armed wake-on-match monitor.
    var activeBashMonitorCount = 0
    /// Bash-only background processes whose exit wakes the agent: the waiting mark only.
    var activeBashExitWakeCount = 0
    /// The workspace's current goal (GoalSnapshotSchema), live while a goal turn runs.
    var goal: GoalSnapshot?

    init(json: JSONValue) {
        recency = json["recency"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) }
        streaming = json["streaming"]?.bool ?? false
        lastModel = json["lastModel"]?.string
        lastThinkingLevel = json["lastThinkingLevel"]?.string
        func status(_ v: JSONValue?) -> StatusLine? {
            guard let v, let m = v["message"]?.string else { return nil }
            return StatusLine(emoji: v["emoji"]?.string ?? "", message: m)
        }
        displayStatus = status(json["displayStatus"])
        todoStatus = status(json["todoStatus"])
        hasTodos = json["hasTodos"]?.bool ?? false
        isCompaction = json["isCompaction"]?.bool ?? false
        activeWorkflowRunIds = json["activeWorkflowRunIds"]?.array?.compactMap(\.string) ?? []
        activeBashMonitorCount = Int(json["activeBashMonitorCount"]?.double ?? 0)
        activeBashExitWakeCount = Int(json["activeBashExitWakeCount"]?.double ?? 0)
        goal = GoalSnapshot(json: json["goal"])
    }

    /// src/browser/utils/ui/workspaceFiltering.ts isWorkspaceSidebarStateWorking, from what the
    /// activity stream carries: a stream, a workflow run or an armed bash monitor.
    var isLiveActive: Bool { streaming || !activeWorkflowRunIds.isEmpty || activeBashMonitorCount > 0 }

    var statusLine: StatusLine? { displayStatus ?? todoStatus }
}

/// Why a workspace needs you (derived client side; the server has no inbox).
enum Attention: Hashable, Sendable {
    case question(String)
    case planReady(String)
    /// A sandboxed command waits for the user's approval (its script's first line).
    case approval(String)
    case error(String)

    var line: String {
        switch self {
        case .question: "Waiting on you · question"
        case .planReady: "Waiting on you · plan ready"
        case .approval: "Waiting on you · approval"
        case .error(let m): m
        }
    }
}

struct Project: Identifiable, Hashable, Sendable {
    var id: String { path }
    var path: String
    var name: String
}

// ISO8601FormatStyle truncates some exact millisecond pin times to the previous millisecond.
nonisolated enum XumTimestamp {
    private static let fractional = Mutex({
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }())
    private static let whole = Mutex(ISO8601DateFormatter())

    static func string(_ date: Date) -> String { fractional.withLock { $0.string(from: date) } }
    static func parseFractional(_ text: String) -> Date? { fractional.withLock { $0.date(from: text) } }

    static func parse(_ text: String) -> Date? {
        parseFractional(text) ?? whole.withLock { $0.date(from: text) }
    }
}

enum RelativeTime {
    /// `now`, `4m`, `1h`, `Tue`, `Nov 3`.
    static func short(_ date: Date?, now: Date = Date()) -> String {
        guard let date else { return "" }
        let s = now.timeIntervalSince(date)
        if s < 60 { return "now" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h" }
        return (s < 6 * 86400 ? weekday : monthDay).string(from: date)
    }

    // Every Workspaces row formats its time on each render; a new DateFormatter per call was
    // most of the list's own main-thread time at launch.
    private static let weekday = formatter("EEE")
    private static let monthDay = formatter("MMM d")

    private static func formatter(_ format: String) -> DateFormatter {
        let f = DateFormatter()
        f.dateFormat = format
        return f
    }
}

/// Model ids come as `provider:model`. Short display names for the composer chip,
/// ported from the web: `formatModelStringForDisplay` and
/// `formatCompactModelStringForDisplay` (src/common/utils/ai/models.ts) wrap
/// `formatModelDisplayName` / `formatCompactModelDisplayName`
/// (src/common/utils/ai/modelDisplay.ts).
nonisolated enum ModelName {
    private static let tier = try! NSRegularExpression(pattern: #"^gpt-\d+(?:\.\d+)?-(sol|terra|luna|astra)(?:-\d{8}|-\d{4}-\d{2}-\d{2})?$"#)
    private static let version = try! NSRegularExpression(pattern: #"^\d+(?:\.\d+)?$"#)
    private static let letterVersion = try! NSRegularExpression(pattern: #"^[a-z]\d+(?:\.\d+)?$"#)
    private static let year = try! NSRegularExpression(pattern: #"^\d{4,}$"#)
    private static let digits = try! NSRegularExpression(pattern: #"^\d+$"#)
    private static let digitRun = try! NSRegularExpression(pattern: #"\d+\.?\d*"#)
    private static let dateSuffix = try! NSRegularExpression(pattern: #"-\d{8}$"#)
    private static let datedVersionSuffix = try! NSRegularExpression(pattern: #"-\d{8}-v\d+$"#)
    private static let versionSuffix = try! NSRegularExpression(pattern: #"-v\d+$"#)

    static func display(_ id: String?) -> String {
        guard let id, !id.isEmpty else { return "Model" }
        return formatName(modelPart(id))
    }

    /// The composer chip's compact form: keep the distinguishing GPT tier when the
    /// shared family prefix would truncate it, otherwise the full display name.
    static func compact(_ id: String?) -> String {
        guard let id, !id.isEmpty else { return "Model" }
        let model = modelPart(id)
        let lower = model.lowercased()
        if let m = match(tier, in: lower), let r = Range(m.range(at: 1), in: lower) {
            return String(lower[r]).capitalizingFirst
        }
        return formatName(model)
    }

    /// The model name after the provider prefix ("anthropic:claude-opus-5-5" ->
    /// "claude-opus-5-5"); the first colon ends the provider ("ollama:gpt-oss:20b"
    /// keeps "gpt-oss:20b").
    static func modelPart(_ id: String) -> String {
        guard let idx = id.firstIndex(of: ":") else { return id }
        return String(id[id.index(after: idx)...])
    }

    /// src/common/utils/ai/modelDisplay.ts formatModelDisplayName, for a bare
    /// model name (no provider prefix).
    static func formatName(_ modelName: String) -> String {
        if let bedrock = parseBedrockModelName(modelName) {
            return formatName(bedrock)
        }
        if let bare = withoutGatewayPrefix(modelName) {
            return formatName(bare)
        }
        let lower = modelName.lowercased()

        if lower.hasPrefix("claude-") {
            let stripped = removing(dateSuffix, from: String(lower.dropFirst("claude-".count)))
            let parts = splitParts(stripped)
            let tiers = ["sonnet", "opus", "haiku", "fable", "mythos"]
            // claude-{tier}-{major}-{minor}, e.g. "claude-sonnet-4-5" -> "Sonnet 4.5"
            if parts.count >= 2, let tier = parts.first, tiers.contains(tier) {
                return "\(tier.capitalizingFirst) \(parts[1...].joined(separator: "."))"
            }
            // claude-{major}[-{minor}]-{tier}, e.g. "claude-3-5-sonnet" -> "Sonnet 3.5"
            if parts.count >= 2, let idx = parts.firstIndex(where: { tiers.contains($0) }), idx > 0 {
                return "\(parts[idx].capitalizingFirst) \(parts[..<idx].joined(separator: "."))"
            }
        }

        if lower.hasPrefix("glm-") {
            let parts = splitParts(String(lower.dropFirst("glm-".count))).map(\.capitalizingFirst)
            return "GLM \(parts.joined(separator: " "))"
        }

        if lower.hasPrefix("gpt-") {
            let parts = splitParts(lower)
            if parts.count >= 2 {
                if let codexIdx = parts.firstIndex(of: "codex") {
                    let before = codexIdx > 0 ? parts[codexIdx - 1] : nil
                    let after = codexIdx + 1 < parts.count ? parts[codexIdx + 1] : nil
                    let version = [before, after].compactMap { $0 }.first(where: isVersion) ?? parts[1]
                    if parts.contains("spark") { return "Spark \(version)" }
                    var qualifierSource = Array(parts[(codexIdx + 1)...])
                    if qualifierSource.first == version { qualifierSource.removeFirst() }
                    // A trailing date stamp starts at a 4+ digit year segment.
                    let qualifierParts = qualifierSource.prefix { match(year, in: $0) == nil }
                    let qualifiers = qualifierParts.map(\.capitalizingFirst).joined(separator: " ")
                    return qualifiers.isEmpty ? "Codex \(version)" : "Codex \(qualifiers) \(version)"
                }
                let base = "GPT-\(parts[1])"
                let rest = parts[2...].map(\.capitalizingFirst).joined(separator: " ")
                return rest.isEmpty ? base : "\(base) \(rest)"
            }
        }

        if lower.hasPrefix("gemini-") {
            var versionParts: [String] = []
            var nameParts: [String] = []
            for part in splitParts(String(lower.dropFirst("gemini-".count))) {
                if versionParts.count < 2, match(digits, in: part) != nil {
                    versionParts.append(part)
                } else {
                    nameParts.append(part.capitalizingFirst)
                }
            }
            let version = versionParts.joined(separator: ".")
            let name = nameParts.joined(separator: " ")
            if !version.isEmpty && !name.isEmpty { return "Gemini \(version) \(name)" }
            if !version.isEmpty { return "Gemini \(version)" }
            if !name.isEmpty { return "Gemini \(name)" }
        }

        if lower.hasPrefix("deepseek-"), !modelName.contains(":") {
            let formatted = splitParts(String(lower.dropFirst("deepseek-".count))).map { part in
                match(letterVersion, in: part) != nil ? part.uppercased() : part.capitalizingFirst
            }.joined(separator: " ")
            return formatted.isEmpty ? "DeepSeek" : "DeepSeek \(formatted)"
        }

        // Ollama-style size tags: "llama3.2:7b" -> "Llama 3.2 (7B)".
        let colonParts = splitParts(modelName, separator: ":")
        if colonParts.count > 1, !colonParts[1].isEmpty {
            let size = colonParts[1].uppercased()
            if colonParts[0].lowercased().hasPrefix("deepseek-") {
                return "\(formatName(colonParts[0])) (\(size))"
            }
            return "\(digitSplitLabel(colonParts[0])) (\(size))"
        }

        return splitParts(modelName).map(\.capitalizingFirst).joined(separator: " ")
    }

    static func provider(_ id: String) -> String { id.split(separator: ":").first.map(String.init) ?? "" }

    /// The built-in choices of this app build, used until the server's own arrive: every model in
    /// src/common/constants/knownModels.ts (knownModels.test.ts keeps the two in sync).
    static let builtIn = [
        "anthropic:claude-opus-5-6", "anthropic:claude-sonnet-5-6", "anthropic:claude-haiku-5-5",
        "anthropic:claude-fable-5-2", "anthropic:claude-mythos-5-2",
        "openai:gpt-6.2-sol", "openai:gpt-6-luna", "openai:gpt-6.3-astra",
        "google:gemini-3.1-pro-preview", "google:gemini-3.8-flash", "google:gemini-4-argon", "google:gemini-4-carbon",
        "google:gemini-4-neon", "google:gemini-4-hydrogen",
        "xai:grok-4.7", "deepseek:deepseek-v4-pro", "deepseek:deepseek-v4-flash", "moonshotai:kimi-k3",
        "meta:muse-wonder-1.0", "zai:glm-5.3-flash",
    ]

    /// The server's built-ins in this app's order. A model newer than the app leads its provider.
    static func ordered(serverBuiltIns: [String]) -> [String] {
        var out = builtIn.filter(serverBuiltIns.contains)
        for id in serverBuiltIns.reversed() where !builtIn.contains(id) {
            out.insert(id, at: out.firstIndex { provider($0) == provider(id) } ?? out.endIndex)
        }
        return out
    }

    /// The models a server can run, from `providers.getConfig`: the built-ins of each configured,
    /// enabled provider, then each provider's own model list (custom and local providers).
    static func catalog(providers: JSONValue, builtIn: [String] = builtIn) -> [String] {
        let usable = (providers.object ?? [:]).filter { $0.value["isConfigured"]?.bool == true && $0.value["isEnabled"]?.bool != false }
        // A gateway routes built-ins of providers that are not configured themselves; which ones
        // depends on the server's routing rules, so offer them all (src/common/constants/providers.ts).
        let gateway = usable.keys.contains { ["openrouter", "trustedrouter", "github-copilot", "coder", "bedrock"].contains($0) }
        var out = gateway ? builtIn : builtIn.filter { usable[provider($0)] != nil }
        for (name, info) in usable.sorted(by: { $0.key < $1.key }) {
            for entry in info["models"]?.array ?? [] {
                guard let id = entry.string ?? entry["id"]?.string else { continue }
                let full = "\(name):\(id)"
                if !out.contains(full) { out.append(full) }
            }
        }
        return out
    }

    /// Input token limit for the context ring; unknown models fall back to 200K.
    static func contextWindow(_ id: String?) -> Int { knownContextWindow(id) ?? 200_000 }

    /// The window of a built-in or retired built-in model, from the server or else a copy of
    /// `max_input_tokens` in src/common/utils/tokens/models-extra.ts; nil for an unknown one.
    static func knownContextWindow(_ id: String?) -> Int? {
        if let id, let window = ModelInfo.shared.facts.contextWindows[ModelIdentity.normalizeToCanonical(id)] { return window }
        let model = id?.split(separator: ":", maxSplits: 1).last.map(String.init) ?? ""
        // Every built-in, plus retired ones (knownModels.test.ts checks these against models-extra.ts).
        let known: [String: Int] = [
            "claude-opus-5-6": 1_000_000, "claude-sonnet-5-6": 1_000_000, "claude-haiku-5-5": 1_000_000,
            "claude-fable-5-2": 1_000_000, "claude-mythos-5-2": 1_000_000,
            "gpt-6.2-sol": 922_000, "gpt-6-luna": 922_000, "gpt-6.3-astra": 922_000,
            "gemini-3.1-pro-preview": 1_048_576, "gemini-3.8-flash": 1_048_576, "gemini-4-argon": 1_048_576,
            "gemini-4-carbon": 1_048_576, "gemini-4-neon": 1_048_576, "gemini-4-hydrogen": 1_048_576, "grok-4.7": 500_000, "deepseek-v4-pro": 1_000_000,
            "deepseek-v4-flash": 1_000_000, "kimi-k3": 1_048_576, "muse-wonder-1.0": 1_048_576,
            "glm-5.3-flash": 1_048_576,
            // Retired from the built-ins but still in models-extra.ts: chats already on it keep
            // their context ring and compaction threshold instead of falling back to 200K.
            "claude-opus-5-5": 1_000_000, "claude-sonnet-5-5": 1_000_000,
            "gpt-6.2-astra": 922_000,
        ]
        return known[model]
    }

    private static func splitParts(_ s: String, separator: Character = "-") -> [String] {
        s.split(separator: separator, omittingEmptySubsequences: false).map(String.init)
    }

    private static func match(_ pattern: NSRegularExpression, in s: String) -> NSTextCheckingResult? {
        pattern.firstMatch(in: s, range: NSRange(s.startIndex..., in: s))
    }

    private static func isVersion(_ s: String) -> Bool { match(version, in: s) != nil }

    private static func removing(_ suffix: NSRegularExpression, from s: String) -> String {
        suffix.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: "")
    }

    /// The model name after a gateway-scoped "vendor/" prefix
    /// ("meta-llama/llama-3.1-405b" -> "llama-3.1-405b"); Ollama "name:tag" ids
    /// keep their slash so the size-tag branch formats them whole.
    private static func withoutGatewayPrefix(_ modelName: String) -> String? {
        guard let idx = modelName.firstIndex(of: "/") else { return nil }
        if idx == modelName.index(before: modelName.endIndex) || modelName.contains(":") { return nil }
        return String(modelName[modelName.index(after: idx)...])
    }

    /// Bedrock format "[region.]vendor.model-name[-date]-vN:0" -> the core model
    /// name, nil when the id is not Bedrock shaped.
    private static func parseBedrockModelName(_ modelId: String) -> String? {
        guard modelId.contains(".") else { return nil }
        let dotParts = splitParts(modelId, separator: ".")
        guard dotParts.count >= 2 else { return nil }
        let knownVendors = ["anthropic", "amazon", "meta", "cohere", "mistral", "ai21"]
        let knownRegionPrefixes = ["global", "us", "eu", "ap", "sa"]
        let first = dotParts[0].lowercased()
        let second = dotParts[1].lowercased()
        let isVendor = knownVendors.contains(first)
        let isRegionPrefix = knownRegionPrefixes.contains { first == $0 || first.hasPrefix("\($0)-") }
        guard isVendor || (isRegionPrefix && knownVendors.contains(second)) else { return nil }
        let raw = dotParts[dotParts.count - 1]
        let withoutVersion = splitParts(raw, separator: ":").first ?? raw
        let undated = removing(datedVersionSuffix, from: withoutVersion)
        return removing(versionSuffix, from: undated)
    }

    /// Space each digit run as on the web ("llama3.2" -> "Llama 3.2").
    private static func digitSplitLabel(_ baseName: String) -> String {
        digitRun.stringByReplacingMatches(in: baseName, range: NSRange(baseName.startIndex..., in: baseName), withTemplate: " $0")
            .capitalizingFirst.trimmingCharacters(in: .whitespaces)
    }
}

enum ThinkingLevel: String, CaseIterable, Sendable {
    case off, low, medium, high, xhigh, max
    var chip: String {
        switch self {
        case .off: "OFF"
        case .low: "LOW"
        case .medium: "MED"
        case .high: "HIGH"
        case .xhigh: "XHIGH"
        case .max: "MAX"
        }
    }
    /// One line under the picker's Effort control.
    var explanation: String {
        switch self {
        case .off: "Answers at once. Fastest and cheapest."
        case .low: "Light reasoning for quick answers."
        case .medium: "Balanced reasoning for most work."
        case .high: "Deeper reasoning. Slower, costs more."
        case .xhigh: "Very deep reasoning for hard problems."
        case .max: "All the reasoning it allows. Slowest."
        }
    }
    /// The composer chip and the model sheet's segments (docs/02 §5.2).
    var shortLabel: String {
        switch self {
        case .off: "Off"
        case .low: "Low"
        case .medium: "Med"
        case .high: "High"
        case .xhigh: "XHigh"
        case .max: "Max"
        }
    }
    var label: String {
        switch self {
        case .off: "Off"
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .xhigh: "XHigh"
        case .max: "Max"
        }
    }
}
