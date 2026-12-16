import Foundation
import Observation
import UniformTypeIdentifiers

/// Token and cost totals of one model (`workspace.getSessionUsage` byModel entry).
struct ModelUsage: Identifiable, Hashable, Sendable {
    struct Bucket: Hashable, Sendable { var tokens: Int; var cost: Double? }
    var id: String { model }
    var model: String
    var input: Bucket
    var cached: Bucket
    var cacheCreate: Bucket
    var output: Bucket
    var reasoning: Bucket
    var hasUnknownCosts: Bool

    var buckets: [(String, Bucket)] {
        [("Input", input), ("Cached", cached), ("Cache write", cacheCreate), ("Output", output), ("Reasoning", reasoning)]
    }
    var totalTokens: Int { buckets.reduce(0) { $0 + $1.1.tokens } }
    var cost: Double { buckets.reduce(0) { $0 + ($1.1.cost ?? 0) } }

    mutating func add(_ o: ModelUsage) {
        func sum(_ a: Bucket, _ b: Bucket) -> Bucket {
            Bucket(tokens: a.tokens + b.tokens, cost: a.cost == nil && b.cost == nil ? nil : (a.cost ?? 0) + (b.cost ?? 0))
        }
        input = sum(input, o.input)
        cached = sum(cached, o.cached)
        cacheCreate = sum(cacheCreate, o.cacheCreate)
        output = sum(output, o.output)
        reasoning = sum(reasoning, o.reasoning)
        hasUnknownCosts = hasUnknownCosts || o.hasUnknownCosts
    }

    init(model: String, json j: JSONValue) {
        func bucket(_ k: String) -> Bucket { Bucket(tokens: j[k]?["tokens"]?.int ?? 0, cost: j[k]?["cost_usd"]?.double) }
        self.model = model
        input = bucket("input")
        cached = bucket("cached")
        cacheCreate = bucket("cacheCreate")
        output = bucket("output")
        reasoning = bucket("reasoning")
        hasUnknownCosts = j["hasUnknownCosts"]?.bool ?? false
    }

    /// A running turn's usage (a `usage-delta`'s cumulative usage, split as readUsageTokens
    /// splits it), unpriced: iOS has no price table.
    init(model: String, streamUsage u: JSONValue, providerMetadata meta: JSONValue?) {
        let cached = u["cachedInputTokens"]?.int ?? u["inputTokenDetails"]?["cacheReadTokens"]?.int ?? 0
        let write = meta?["anthropic"]?["cacheCreationInputTokens"]?.int ?? u["inputTokenDetails"]?["cacheWriteTokens"]?.int ?? 0
        let reasoning = u["reasoningTokens"]?.int ?? u["outputTokenDetails"]?["reasoningTokens"]?.int
            ?? meta?["openai"]?["reasoningTokens"]?.int ?? 0
        let output = u["outputTokens"]?.int ?? 0
        self.model = model
        input = Bucket(tokens: max(0, (u["inputTokens"]?.int ?? 0) - cached - write), cost: nil)
        self.cached = Bucket(tokens: cached, cost: nil)
        cacheCreate = Bucket(tokens: write, cost: nil)
        self.output = Bucket(tokens: output >= reasoning ? output - reasoning : output, cost: nil)
        self.reasoning = Bucket(tokens: reasoning, cost: nil)
        hasUnknownCosts = true
    }
}

/// What fills the context (`tokenizer.calculateStats`): token consumers and the files the file
/// tools read, each a share of `totalTokens`.
struct ContextBreakdown: Hashable, Sendable {
    struct Consumer: Hashable, Sendable {
        var name: String
        var tokens: Int
        var percentage: Double
        /// Tool definitions versus the calls themselves, when the server splits them.
        var fixedTokens: Int?
        var variableTokens: Int?
    }
    struct File: Hashable, Sendable { var path: String; var tokens: Int }

    var consumers: [Consumer]
    var files: [File]
    var totalTokens: Int

    init(json j: JSONValue) {
        consumers = (j["consumers"]?.array ?? []).compactMap { c in
            guard let name = c["name"]?.string else { return nil }
            return Consumer(name: name, tokens: c["tokens"]?.int ?? 0, percentage: c["percentage"]?.double ?? 0,
                            fixedTokens: c["fixedTokens"]?.int, variableTokens: c["variableTokens"]?.int)
        }
        files = (j["topFilePaths"]?.array ?? []).compactMap { f in
            f["path"]?.string.map { File(path: $0, tokens: f["tokens"]?.int ?? 0) }
        }
        totalTokens = j["totalTokens"]?.int ?? 0
    }

    var isEmpty: Bool { totalTokens == 0 }
}

/// What compaction attaches to the next message (`workspace.getPostCompactionState`): the plan
/// and the tracked file diffs, minus the items the user excluded (`plan`, `file:<path>`).
struct PostCompactionState: Hashable, Sendable {
    static let planItem = "plan"
    static func fileItem(_ path: String) -> String { "file:" + path }

    var planPath: String?
    var trackedFilePaths: [String]
    var excluded: Set<String>

    init(json j: JSONValue) {
        planPath = j["planPath"]?.string
        trackedFilePaths = (j["trackedFilePaths"]?.array ?? []).compactMap(\.string)
        excluded = Set((j["excludedItems"]?.array ?? []).compactMap(\.string))
    }

    var isEmpty: Bool { planPath == nil && trackedFilePaths.isEmpty }
}

/// Prompt-cache health of the session (cacheHealth.ts getCacheHealth over the session buckets).
struct CacheHealth: Hashable, Sendable {
    /// Cache reads over all prompt tokens; nil without prompt tokens.
    var readRatio: Double?
    var writeTokens: Int
    /// What the cache writes cost; nil when a bucket that wrote to the cache is unpriced.
    var rewriteCost: Double?

    /// nil when no bucket touched a prompt cache: most providers report none, and a 0% read
    /// share would be noise (getSessionCacheHealth).
    init?(parts: [ModelUsage]) {
        guard parts.contains(where: { $0.cached.tokens + $0.cacheCreate.tokens > 0 }) else { return nil }
        var uncached = 0, read = 0, write = 0
        var cost: Double? = 0
        for p in parts {
            uncached += p.input.tokens
            read += p.cached.tokens
            write += p.cacheCreate.tokens
            guard p.cacheCreate.tokens > 0 else { continue }
            let c = p.hasUnknownCosts ? nil : p.cacheCreate.cost
            cost = cost.flatMap { total in c.map { total + $0 } }
        }
        let prompt = uncached + read + write
        readRatio = prompt > 0 ? Double(read) / Double(prompt) : nil
        writeTokens = write
        rewriteCost = cost
    }
}

/// A file the Artifacts tab lists: a workspace artifact, a pinned checkout file, or a read-only
/// shelf copy (the web's selection scopes "artifact", "pinned" and "shelf").
struct ArtifactEntry: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case workspace
        case pinned
        case shelf(scope: String, name: String, pinnedAtMs: Double, pinnedByAgent: Bool)
    }

    var id: String {
        switch source {
        case .workspace: "a\u{0}" + path
        case .pinned: "p\u{0}" + path
        case .shelf(let scope, let name, _, _): "s\u{0}\(scope)\u{0}\(name)"
        }
    }
    var path: String
    var kind: String
    /// nil for a pinned file that is missing right now.
    var size: Int?
    var modified: Date?
    var source: Source = .workspace
}

enum ArtifactContent: Sendable {
    case text(String)
    case image(Data)
    case tooLarge(Int)
    case binary
}

struct ChangedFile: Identifiable, Hashable, Sendable {
    var id: String { path }
    var path: String
    var added: Int
    var removed: Int
    var untracked: Bool
    /// A rename's old path.
    var oldPath: String? = nil
    /// numstat counts no lines of a binary file (`-\t-`).
    var binary = false

    /// The name and folder as the list and the file's title show them: a bidi control in a path
    /// would reorder what the reviewer reads.
    var shownName: String { ReviewNote.oneLine((path as NSString).lastPathComponent) }
    var shownFolder: String { ReviewNote.oneLine((path as NSString).deletingLastPathComponent) }
}

/// The right-sidebar data of one workspace (desktop's Costs, Stats, Artifacts and Review tabs),
/// loaded on demand while the info panel is visible.
@Observable
final class WorkspaceInfoStore {
    let workspaceId: String
    private let client: APIClient

    private(set) var usage: [ModelUsage] = []
    private(set) var contextModel: String?
    private(set) var usageLoaded = false
    private(set) var timing: WorkspaceStats?
    private(set) var clearingStats = false
    private(set) var clearStatsError: String?
    /// Ledger and sub-agent buckets stay separate parts, so an unpriced bucket that wrote
    /// nothing cannot hide a known rewrite cost.
    private var cacheParts: [ModelUsage] = []
    /// Open sub-agents' share of the session cost, and how many sub-agents it comes from.
    private(set) var subagentCost: Double = 0
    private(set) var subagentCount = 0

    /// The web's SubagentCostNote, which a sub-agent that has cost nothing yet does not show.
    var subagentNote: String? {
        guard subagentCount > 0, subagentCost > 0 else { return nil }
        return "Includes \(InfoFormat.cost(subagentCost)) from \(subagentCount) open sub-agent\(subagentCount == 1 ? "" : "s")."
    }

    /// The session's cache health with the running turn's usage, as getSessionCacheHealth adds
    /// liveCostUsage. Without a price table, the turn's cache writes cost what this model's
    /// earlier writes cost per token, and are unpriced when it has none.
    func cacheHealth(live: ModelUsage? = nil) -> CacheHealth? {
        guard var live else { return CacheHealth(parts: cacheParts) }
        if live.cacheCreate.tokens > 0 {
            let priced = cacheParts.filter { $0.model == live.model && !$0.hasUnknownCosts && $0.cacheCreate.tokens > 0 && $0.cacheCreate.cost != nil }
            let tokens = priced.reduce(0) { $0 + $1.cacheCreate.tokens }
            if tokens > 0 {
                let cost = priced.reduce(0) { $0 + ($1.cacheCreate.cost ?? 0) }
                live.cacheCreate.cost = cost / Double(tokens) * Double(live.cacheCreate.tokens)
                live.hasUnknownCosts = false
            }
        }
        return CacheHealth(parts: cacheParts + [live])
    }

    private(set) var contextBreakdown: ContextBreakdown?
    private(set) var contextBreakdownLoading = false
    private var contextBreakdownRun = 0
    private(set) var postCompaction: PostCompactionState?
    private(set) var postCompactionError: String?

    private(set) var artifacts: [ArtifactEntry] = []
    /// Set when the server cannot list artifacts (experiment off, runtime without a scratch dir).
    private(set) var artifactsUnavailable: String?
    private(set) var artifactsLoaded = false
    private(set) var pinnedFiles: [ArtifactEntry] = []
    /// The project shelf, then the global shelf.
    private(set) var shelfEntries: [ArtifactEntry] = []
    /// False in multi-project workspaces, which have no project shelf.
    private(set) var projectShelfAvailable = false

    private(set) var changes: [ChangedFile] = []
    private(set) var changesBase: String?
    private(set) var changesError: String?
    private(set) var changesLoaded = false

    enum TimelineErrorKind: Equatable, Sendable { case subscription, pagination }
    private(set) var timelineEvents: [TimelineEvent] = []
    private(set) var timelineNextCursor: Int?
    private(set) var timelineHasOlder = false
    private(set) var timelineInitialized = false
    private(set) var timelineLoadingOlder = false
    private(set) var timelineError: String?
    private(set) var timelineErrorKind: TimelineErrorKind?

    let workflows: WorkflowRunsStore
    let reviewState: ReviewStateStore
    let goals: GoalStore

    init(workspaceId: String, client: APIClient, defaults: UserDefaults = .standard) {
        self.workspaceId = workspaceId
        self.client = client
        self.defaults = defaults
        workflows = WorkflowRunsStore(workspaceId: workspaceId, client: client)
        reviewState = ReviewStateStore(workspaceId: workspaceId, client: client)
        goals = GoalStore(workspaceId: workspaceId, client: client)
    }

    private var ws: JSONValue { ["workspaceId": .string(workspaceId)] }

    var totalCost: Double { usage.reduce(0) { $0 + $1.cost } }
    var hasUnknownCosts: Bool { usage.contains(where: \.hasUnknownCosts) }

    func loadUsage() async {
        async let subagents = try? client.call("workspace/getSubagentUsage", ws)
        guard let r = try? await client.call("workspace/getSessionUsage", ws) else { usageLoaded = true; return }
        var byModel: [String: ModelUsage] = [:]
        for (k, v) in r["byModel"]?.object ?? [:] { byModel[k] = ModelUsage(model: k, json: v) }
        // Live sub-agents are not in the ledger yet; skip a child already rolled up into it, as
        // the desktop Costs tab does, so it is not counted twice.
        let rolledUp = Set((r["rolledUpFrom"]?.object ?? [:]).keys)
        let ledger = Array(byModel.values)
        var subagentByModel: [String: ModelUsage] = [:]
        var count = 0
        for (child, entry) in await subagents?["children"]?.object ?? [:] where !rolledUp.contains(child) {
            count += entry["workspaceCount"]?.int ?? 0
            for (k, v) in entry["byModel"]?.object ?? [:] {
                let u = ModelUsage(model: k, json: v)
                if subagentByModel[k] == nil { subagentByModel[k] = u } else { subagentByModel[k]?.add(u) }
            }
        }
        for (k, u) in subagentByModel {
            if byModel[k] == nil { byModel[k] = u } else { byModel[k]?.add(u) }
        }
        usage = byModel.values.sorted { $0.cost == $1.cost ? $0.totalTokens > $1.totalTokens : $0.cost > $1.cost }
        cacheParts = ledger + Array(subagentByModel.values)
        subagentCost = subagentByModel.values.reduce(0) { $0 + $1.cost }
        subagentCount = subagentByModel.isEmpty ? 0 : count
        contextModel = r["lastRequest"]?["model"]?.string ?? contextModel
        usageLoaded = true
    }

    /// The backend counts the history itself; only the newest request may land, as the web
    /// drops a superseded one (WorkspaceConsumerManager). A failure leaves an empty breakdown.
    func loadContextBreakdown(model: String) async {
        contextBreakdownRun += 1
        let run = contextBreakdownRun
        contextBreakdownLoading = true
        let r = try? await client.call("tokenizer/calculateStats", ["workspaceId": .string(workspaceId), "model": .string(model)])
        guard run == contextBreakdownRun else { return }
        contextBreakdown = r.map(ContextBreakdown.init(json:)) ?? ContextBreakdown(json: [:])
        contextBreakdownLoading = false
    }

    /// A failed fetch keeps the state already shown, as the web does.
    func loadPostCompaction() async {
        guard let r = try? await client.call("workspace/getPostCompactionState", ws) else { return }
        postCompaction = PostCompactionState(json: r)
    }

    /// Sets each item to `excluded` in turn (the web's toggle-all loop). An item changes on
    /// screen only once the server took it; a refusal leaves it and says why.
    func setExcluded(_ items: [String], _ excluded: Bool) async {
        postCompactionError = nil
        for item in items where postCompaction?.excluded.contains(item) != excluded {
            do {
                _ = try await client.call("workspace/setPostCompactionExclusion",
                                          ["workspaceId": .string(workspaceId), "itemId": .string(item), "excluded": .bool(excluded)])
                if excluded { postCompaction?.excluded.insert(item) } else { postCompaction?.excluded.remove(item) }
            } catch {
                postCompactionError = error.localizedDescription
                return
            }
        }
    }

    /// Follows the timing snapshot stream until the calling task is cancelled, reconnecting
    /// with backoff when it drops.
    func followTiming() async {
        var backoff: UInt64 = 1
        while !Task.isCancelled {
            do {
                for try await ev in client.subscribe("workspace/stats/subscribe", ws) {
                    backoff = 1
                    timing = WorkspaceStats(json: ev)
                }
            } catch {}
            try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
            backoff = min(backoff * 2, 15)
        }
    }

    /// The Timing panel's Clear stats (`workspace.stats.clear`): the next snapshot shows the reset.
    func clearStats() async {
        guard !clearingStats else { return }
        clearingStats = true
        clearStatsError = nil
        defer { clearingStats = false }
        do {
            _ = try await client.call("workspace/stats/clear", ws)
        } catch {
            clearStatsError = "Failed to clear stats. Please try again."
        }
    }

    nonisolated static let artifactsDisabled = "Artifacts are disabled"

    func loadArtifacts() async {
        async let pinned: Void = loadPinned()
        async let shelf: Void = loadShelf()
        let disabled = await loadArtifactList()
        _ = await (pinned, shelf)
        // A disabled experiment invalidates even the cached shelf. Wait for both parallel reads
        // so a response that started before the toggle cannot put those rows back.
        if disabled {
            artifacts = []
            shelfEntries = []
            pinnedFiles = []
            projectShelfAvailable = false
        }
    }

    private func loadArtifactList() async -> Bool {
        defer { artifactsLoaded = true }
        do {
            let r = try await client.call("artifacts/list", ws)
            if r["data"]?["available"]?.bool == false {
                artifactsUnavailable = r["data"]?["reason"]?.string ?? "Artifacts are not available"
            } else {
                artifactsUnavailable = nil
                artifacts = (r["data"]?["entries"]?.array ?? []).compactMap { e in
                    guard let p = e["path"]?.string else { return nil }
                    return ArtifactEntry(path: p, kind: e["kind"]?.string ?? "text", size: e["size"]?.int ?? 0,
                                         modified: Date(timeIntervalSince1970: (e["modifiedMs"]?.double ?? 0) / 1000))
                }
            }
        } catch {
            let message = APIError.plainMessage(error) ?? error.localizedDescription
            if message == Self.artifactsDisabled {
                artifactsUnavailable = "Artifacts are turned off on this server. Turn on the Artifacts experiment in Xum's Settings → Experiments."
                return true
            }
            artifactsUnavailable = message
        }
        return false
    }

    /// A failed listing keeps the files already listed, as the web does, so an open one stays.
    private func loadPinned() async {
        guard let d = try? await client.call("artifacts/listPinned", ws)["data"] else { return }
        pinnedFiles = (d["files"]?.array ?? []).compactMap { f in
            guard let p = f["path"]?.string else { return nil }
            return ArtifactEntry(path: p, kind: f["kind"]?.string ?? "text", size: f["size"]?.int,
                                 modified: f["modifiedMs"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) }, source: .pinned)
        }
    }

    private func loadShelf() async {
        guard let d = try? await client.call("artifacts/listShelf", ws)["data"] else { return }
        let project = d["project"]
        projectShelfAvailable = project?["available"]?.bool == true
        shelfEntries = ((project?["entries"]?.array ?? []) + (d["global"]?.array ?? [])).compactMap { e in
            guard let scope = e["scope"]?.string, let name = e["name"]?.string, let file = e["file"]?.string,
                  let pinnedAt = e["pinnedAtMs"]?.double else { return nil }
            return ArtifactEntry(path: file, kind: e["kind"]?.string ?? "text", size: e["size"]?.int,
                                 modified: Date(timeIntervalSince1970: pinnedAt / 1000),
                                 source: .shelf(scope: scope, name: name, pinnedAtMs: pinnedAt, pinnedByAgent: e["pinnedBy"]?.string == "agent"))
        }
    }

    /// Text of the last artifact read, for the preview's share button.
    private(set) var lastReadText: String?

    /// The artifact as a real named file for the share sheet (#8555): the entry's own name with
    /// its extension's type, over the text the preview read. nil while there is no text to share.
    func shareFile(for entry: ArtifactEntry) -> URL? {
        guard let text = lastReadText else { return nil }
        let name = (entry.path as NSString).lastPathComponent
        let type = UTType(filenameExtension: (name as NSString).pathExtension) ?? .plainText
        return ShareFile.make(data: Data(text.utf8), name: name, type: type)
    }

    func read(_ entry: ArtifactEntry) async throws -> ArtifactContent {
        lastReadText = nil
        let r: JSONValue
        switch entry.source {
        case .workspace: r = try await client.call("artifacts/read", ["workspaceId": .string(workspaceId), "path": .string(entry.path)])
        case .pinned: r = try await client.call("artifacts/readPinned", ["workspaceId": .string(workspaceId), "path": .string(entry.path)])
        case .shelf(let scope, let name, _, _):
            r = try await client.call("artifacts/readShelf", ["workspaceId": .string(workspaceId), "scope": .string(scope), "name": .string(name)])
        }
        guard let d = r["data"] else { throw APIError.decoding }
        switch d["status"]?.string {
        case "too_large": return .tooLarge(d["size"]?.int ?? 0)
        case "binary": return .binary
        default:
            let content = d["content"]?.string ?? ""
            if d["encoding"]?.string == "base64" { return .image(Data(base64Encoded: content) ?? Data()) }
            lastReadText = content
            return .text(content)
        }
    }

    /// Copies the artifact's current bytes to the project or global shelf.
    func pinToShelf(_ path: String, scope: String) async throws {
        _ = try await client.call("artifacts/pinToShelf", ["workspaceId": .string(workspaceId), "path": .string(path), "scope": .string(scope)])
        await loadShelf()
    }

    /// `expectedPinnedAtMs` keeps an entry that was pinned again since it was listed.
    func unpinShelf(_ entry: ArtifactEntry) async throws {
        guard case .shelf(let scope, let name, let pinnedAt, _) = entry.source else { return }
        _ = try await client.call("artifacts/unpinShelf", ["workspaceId": .string(workspaceId), "scope": .string(scope),
                                                            "name": .string(name), "expectedPinnedAtMs": .number(pinnedAt)])
        await loadShelf()
    }

    // MARK: - Artifact interactions (window.xum)

    /// One `setState` queue per artifact: one write in flight, a newer state replaces the queued
    /// one, so writes cannot land out of order. Static, as the web keeps it at module scope: a
    /// reopened preview (a new store too) must read only after the earlier writes landed.
    private final class StateWrites {
        var queued: JSONValue?
        var running: Task<Void, Never>?
    }
    private static var stateWrites: [String: StateWrites] = [:]

    /// Keyed by server too: two servers can hold the same workspace ID and path.
    private func stateKey(_ path: String) -> String { [client.baseURL.absoluteString, workspaceId, path].joined(separator: "\u{0}") }

    func setArtifactState(_ path: String, _ state: JSONValue) {
        let key = stateKey(path)
        let writes = Self.stateWrites[key] ?? StateWrites()
        Self.stateWrites[key] = writes
        writes.queued = state
        guard writes.running == nil else { return }
        let body: JSONValue = ["workspaceId": .string(workspaceId), "path": .string(path)]
        writes.running = Task { [client] in
            while let next = writes.queued {
                writes.queued = nil
                var request = body
                if case .object(var o) = request { o["state"] = next; request = .object(o) }
                // Best effort, as on the web: the page keeps its own copy.
                _ = try? await client.call("artifacts/setState", request)
            }
            writes.running = nil
            Self.stateWrites[key] = nil
        }
    }

    /// The persisted `window.xum.state` (nil when none or the read failed).
    func artifactState(_ path: String) async -> JSONValue? {
        await Self.stateWrites[stateKey(path)]?.running?.value
        let state = try? await client.call("artifacts/getState", ["workspaceId": .string(workspaceId), "path": .string(path)])["data"]?["state"]
        return state?.isNull == true ? nil : state
    }

    func sendInteraction(_ path: String, text: String, data: JSONValue?) async throws {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId), "path": .string(path), "text": .string(text)]
        if let data { body["data"] = data }
        _ = try await client.call("artifacts/sendInteraction", .object(body))
    }

    // MARK: - Changes (git, through executeBash like the desktop Review tab)

    /// Diff base (sets `$b`): the merge base with the project's review base when one is set (the
    /// desktop Review panel's `defaultBaseByProject`), else with origin's default branch
    /// (origin/HEAD, so `develop` or `master` trunks work), else origin/main, main or master, else
    /// HEAD. The list's diff badges count against it; the Changes tab follows the desktop's base picker.
    static func base(reviewBase: String?) -> String {
        let fallback = #"t=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null); b=$({ [ -n "$t" ] && git merge-base HEAD "$t"; } 2>/dev/null || git merge-base HEAD origin/main 2>/dev/null || git merge-base HEAD main 2>/dev/null || git merge-base HEAD master 2>/dev/null || git rev-parse HEAD)"#
        // A base that starts with "-" would reach git as an option, so it falls back instead.
        guard let reviewBase, !reviewBase.isEmpty, !reviewBase.hasPrefix("-") else { return fallback }
        return "r=\(shellQuoted(reviewBase)); b=$(git merge-base HEAD \"$r\" 2>/dev/null) || { \(fallback); }"
    }

    /// One shell word with exactly this text: the config value is user text, never shell code.
    static func shellQuoted(_ s: String) -> String {
        "'" + s.replacingOccurrences(of: "'", with: #"'\''"#) + "'"
    }

    /// The review base of each project that has one (`userPreferences.review.defaultBaseByProject`).
    static func reviewBases(_ client: APIClient) async -> [String: String] {
        let config = try? await client.call("config/getConfig")
        return (config?["userPreferences"]?["review"]?["defaultBaseByProject"]?.object ?? [:]).compactMapValues(\.string)
    }

    /// The workspace's project, for its review base.
    var projectPath: String?
    /// The trunk a sub-agent task was created from (`taskTrunkBranch`), which the desktop prefers
    /// over the project default and the detected trunk.
    var taskTrunkBranch: String?

    // The desktop Review panel's base and filter (ReviewPanel.tsx): the workspace's own pick (kept
    // on this device, as the desktop keeps it in local storage), else the project's default
    // (`review.defaultBaseByProject`), else the detected trunk; `review.includeUncommitted` is global.
    private let defaults: UserDefaults
    private var baseKey: String { "review.diffBase.\(workspaceId)" }
    private(set) var diffBase: String?
    private(set) var projectBase: String?
    private(set) var includeUncommitted = false
    /// The suggested bases that exist in this checkout, for the picker.
    private(set) var availableBases: [String] = []
    /// What the Changes list was loaded against, so a file's diff uses the same.
    private var loadedBase: (base: String, uncommitted: Bool)?

    /// The project defaults as last read; nil until a config read succeeds. Read once: this app's
    /// own writes update them, and a failed read later must not reset the filter.
    private var basesByProject: [String: String]?

    private func loadPreferences() async {
        if basesByProject == nil, let config = try? await client.call("config/getConfig") {
            let prefs = config["userPreferences"]?["review"]
            includeUncommitted = prefs?["includeUncommitted"]?.bool ?? false
            basesByProject = (prefs?["defaultBaseByProject"]?.object ?? [:]).compactMapValues(\.string)
        }
        projectBase = projectPath.flatMap { basesByProject?[$0] }
        if let picked = defaults.string(forKey: baseKey) {
            diffBase = picked
        } else if let trunk = Self.metadataBase(taskTrunkBranch) {
            diffBase = trunk
            defaults.set(trunk, forKey: baseKey)
        } else if let projectBase {
            diffBase = projectBase
        } else if let projectPath {
            // Persisted like the desktop's, so a later project default does not move this one; but
            // only once the config has loaded, since a failed read may hide a project default.
            // ReviewPanel rechecks the key too: a base picked during detection wins.
            if let detected = try? await detectedBase(projectPath), defaults.string(forKey: baseKey) == nil {
                diffBase = detected
                if basesByProject != nil { defaults.set(detected, forKey: baseKey) }
            }
        }
    }

    /// ReviewPanel toMetadataDiffBase: the branch name, without a `refs/heads/` prefix.
    static func metadataBase(_ trunk: String?) -> String? {
        guard var t = trunk?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        if t.hasPrefix("refs/heads/") { t.removeFirst("refs/heads/".count) }
        return t.isEmpty ? nil : t
    }

    /// The recommended trunk's origin copy when that ref exists, else the local branch.
    private func detectedBase(_ projectPath: String) async throws -> String {
        guard let trunk = try await client.call("projects/listBranches", ["projectPath": .string(projectPath)])["recommendedTrunk"]?.string,
              !trunk.isEmpty else { return Self.fallbackBase }
        let existing = try? await existingRefs(["origin/" + trunk])
        return existing?.isEmpty == false ? "origin/" + trunk : trunk
    }

    private func existingRefs(_ refs: [String]) async throws -> [String] {
        let words = refs.map(Self.shellQuoted).joined(separator: " ")
        let out = try await bash("for r in \(words); do git rev-parse --verify --quiet \"$r^{commit}\" >/dev/null && printf '%s\\n' \"$r\"; done; true")
        return out.split(separator: "\n").map(String.init)
    }

    func loadBaseSuggestions() async {
        let refs = ReviewDiff.suggestedBases.filter { $0 != "--staged" }
        let found = (try? await existingRefs(refs)) ?? refs
        availableBases = ReviewDiff.suggestedBases.filter { $0 == "--staged" || found.contains($0) }
    }

    func setDiffBase(_ base: String) async {
        let base = base.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ReviewDiff.isUsableBase(base) else { return }
        defaults.set(base, forKey: baseKey)
        diffBase = base
        await loadChanges()
    }

    /// "Set as default" for the project: the desktop's `defaultBaseByProject` write.
    func makeProjectDefault() async {
        guard let projectPath, let diffBase else { return }
        let call = SettingsCalls.preferences(["review": ["defaultBaseByProject": [projectPath: .string(diffBase)]]])
        if (try? await client.call(call.procedure, call.body)) != nil {
            projectBase = diffBase
            basesByProject?[projectPath] = diffBase
        }
    }

    /// A review preference write that failed, shown over the Changes list until the next write.
    private(set) var preferenceError: String?

    /// The toggle moves only once the preference is saved.
    func setIncludeUncommitted(_ on: Bool) async {
        let call = SettingsCalls.preference(["review", "includeUncommitted"], .bool(on))
        do {
            _ = try await client.call(call.procedure, call.body)
        } catch {
            preferenceError = "Could not save the uncommitted filter" + (APIError.plainMessage(error).map { ": \($0)" } ?? ".")
            return
        }
        preferenceError = nil
        includeUncommitted = on
        await loadChanges()
    }

    private func bash(_ script: String) async throws -> String {
        let r = try await client.call("workspace/executeBash", ["workspaceId": .string(workspaceId), "script": .string(script),
                                                                "options": ["timeout_secs": 15]])
        let result = r["data"] ?? r
        // Partial output (a timeout, a failure, the output cap) must not read as the whole diff.
        if result["success"]?.bool == false {
            throw APIError.rejected(result["error"]?.string ?? "The git command failed")
        }
        if let cut = result["truncated"], !cut.isNull {
            throw APIError.rejected("The diff is too large to show here (\(cut["reason"]?.string ?? "output limit"))")
        }
        return result["output"]?.string ?? ""
    }

    /// WORKSPACE_DEFAULTS.reviewBase: the desktop's base when nothing else names one.
    static let fallbackBase = "origin/main"

    /// Loads overlap (the tab's task, pull to refresh, a late projectPath); only the newest writes.
    private var changesLoad = 0

    func loadChanges() async {
        changesLoad += 1
        let load = changesLoad
        do {
            await loadPreferences()
            let base = diffBase ?? Self.fallbackBase, uncommitted = includeUncommitted
            guard ReviewDiff.isUsableBase(base) else { throw APIError.rejected("\(base) is not a usable diff base") }
            // The desktop falls back the same way; where that branch is missing, git's error would not say what to do.
            if diffBase == nil, try await existingRefs([base]).isEmpty {
                throw APIError.rejected("Could not detect the base branch, and \(base) is not in this checkout. Pick a base above.")
            }
            let head = base == "HEAD" || base == "--staged"
                ? "b=$(git rev-parse HEAD)" : "b=$(git merge-base \(Self.shellQuoted(base)) HEAD)"
            // The desktop lists untracked files only where its diff reaches the working tree.
            let untracked = uncommitted || base == "HEAD"
                ? #" && git ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do printf '%s\0%s\0' "$(awk 'END {print NR}' "./$f" 2>/dev/null)" "$f"; done"# : ""
            let out = try await bash(head + #" && printf 'BASE %s\0' "$b" && "#
                                     + ReviewDiff.command(base: base, includeUncommitted: uncommitted, output: .numstat)
                                     + #" && printf 'UNTRACKED\0'"# + untracked)
            guard load == changesLoad else { return }
            loadedBase = (base, uncommitted)
            (changesBase, changes) = Self.parseChanges(out)
            changesError = nil
        } catch {
            guard load == changesLoad else { return }
            changesError = error.localizedDescription
        }
        changesLoaded = true
    }

    /// NUL-separated records, so any byte in a path survives: `BASE <sha>`, then `git diff
    /// --numstat -z` records (`added\tremoved\tpath`, or `added\tremoved\t` then the old and new
    /// paths of a rename), then `UNTRACKED` and `lines`, `path` pairs. A numstat record always has
    /// two tabs, so the marker cannot be mistaken for one.
    static func parseChanges(_ out: String) -> (base: String?, files: [ChangedFile]) {
        var fields = out.split(separator: "\0", omittingEmptySubsequences: false).map(String.init)[...]
        var base: String?
        if let first = fields.first, first.hasPrefix("BASE ") {
            base = String(first.dropFirst(5).prefix(8))
            fields = fields.dropFirst()
        }
        var files: [ChangedFile] = []
        while let record = fields.popFirst(), record != "UNTRACKED" {
            let cols = record.split(separator: "\t", maxSplits: 2, omittingEmptySubsequences: false).map(String.init)
            guard cols.count == 3 else { continue }
            var path = cols[2], oldPath: String?
            if path.isEmpty {
                oldPath = fields.popFirst()
                path = fields.popFirst() ?? ""
            }
            if !path.isEmpty {
                files.append(ChangedFile(path: path, added: Int(cols[0]) ?? 0, removed: Int(cols[1]) ?? 0, untracked: false,
                                         oldPath: oldPath.flatMap { $0.isEmpty || $0 == path ? nil : $0 },
                                         binary: cols[0] == "-" && cols[1] == "-"))
            }
        }
        while let lines = fields.popFirst(), let path = fields.popFirst() {
            if !path.isEmpty { files.append(ChangedFile(path: path, added: Int(lines) ?? 0, removed: 0, untracked: true)) }
        }
        // `--staged` with uncommitted changes lists a file once per diff; the desktop's
        // buildFileTree keeps its first record.
        var seen = Set<String>()
        return (base, files.filter { seen.insert($0.path).inserted })
    }

    func diff(_ file: ChangedFile) async throws -> String {
        let quoted = Self.shellQuoted(file.path)
        if file.untracked { return try await bash("git diff --no-index -- /dev/null \(quoted); true") }
        let loaded = loadedBase ?? (diffBase ?? Self.fallbackBase, includeUncommitted)
        let paths = [file.oldPath, file.path].compactMap { $0 }
        let out = try await bash(ReviewDiff.command(base: loaded.base, includeUncommitted: loaded.uncommitted, output: .patch, paths: paths))
        return Self.webFileDiff(out)
    }

    /// The desktop's Review panel parses one executeBash output of every file, which ends without
    /// the final newline; hunk ids (read marks) hash every line, so no file's diff keeps it, the
    /// last one included. A git patch line is never empty, so this drops nothing else.
    static func webFileDiff(_ out: String) -> String {
        out.hasSuffix("\n") ? String(out.dropLast()) : out
    }

    // MARK: - Branches (git, like the desktop BranchSelector)

    /// The web caps what the selector shows: 100 local branches (one extra fetched to detect
    /// truncation) and 50 per remote (+1 truncation probe, +2 for the `<remote>` and
    /// `<remote>/HEAD` pseudo-refs the UI hides).
    static let maxLocalBranches = 100
    static let maxRemoteBranches = 50

    /// The web's buildCheckoutCommand: `git checkout <target> --` as argv, so a branch name stays
    /// an opaque argument, never shell text. A leading hyphen stays an option to git even after
    /// `--` (a fetched remote can fabricate a ref like `origin/-f`, which would force-checkout),
    /// so such a target is refused instead of executed.
    static func checkoutArgs(_ target: String) -> [String]? {
        guard !target.hasPrefix("-") else { return nil }
        return ["checkout", target, "--"]
    }

    /// The web's buildRemoteBranchListCommand: the remote name is a single argv element that git
    /// parses as a ref namespace.
    static func remoteBranchArgs(_ remote: String, max: Int) -> [String] {
        ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "--count=\(max + 3)", "refs/remotes/\(remote)"]
    }

    /// A remote row checks out its short name: git's dwim then creates the local branch.
    nonisolated static func shortRemoteBranch(_ ref: String) -> String {
        guard let slash = ref.firstIndex(of: "/") else { return ref }
        return String(ref[ref.index(after: slash)...])
    }

    /// nil = not known yet (still probing, or a runtime error); false = not a git repository
    /// (the web shows plain text there); true = a repo the picker can work on.
    private(set) var branchIsGit: Bool?
    private(set) var branch: String?
    private(set) var localBranches: [String] = []
    private(set) var localBranchesTruncated = false
    private(set) var remotes: [String] = []
    private(set) var remoteBranches: [String: [String]] = [:]
    private(set) var remoteTruncated: [String: Bool] = [:]
    private(set) var branchesLoading = false
    private(set) var isSwitchingBranch = false
    private(set) var checkoutError: String?
    /// The probe could not tell (a transient runtime/IPC failure, the web's `repoState` unknown):
    /// the picker shows this instead of an empty repository. A definitive non-git answer is not
    /// an error.
    private(set) var branchError: String?
    /// Remotes whose branch list was fetched while this picker stayed open; a reopened picker
    /// clears it (the web resets its remote state when the popover closes).
    private var fetchedRemotes: Set<String> = []

    /// A search needle matches a branch the picker's one way: an empty search matches every
    /// branch (the web filters with `contains("")`, which Foundation answers false for), any
    /// other one is a case-insensitive substring.
    nonisolated static func matchesBranchFilter(_ needle: String) -> (String) -> Bool {
        let lowered = needle.lowercased()
        return lowered.isEmpty ? { _ in true } : { $0.lowercased().contains(lowered) }
    }

    /// The picker opens on this: a fresh remote state, a search reset of any stale error,
    /// then the same commands the web runs.
    func openBranchPicker() async {
        fetchedRemotes = []
        remoteBranches = [:]
        remoteTruncated = [:]
        checkoutError = nil
        await loadBranches()
    }

    func remotesFetched(_ remote: String) -> Bool { fetchedRemotes.contains(remote) }

    /// One executeBash round trip with git's own success, output and error kept apart. nil is the
    /// runtime/IPC layer failing (a thrown call), the web's `result.success` false. A response
    /// without a `success` field is also a failure: only git's own answer says the command ran.
    private func bashRaw(_ body: [String: JSONValue]) async -> (ok: Bool, output: String, error: String, transport: String?)? {
        let r: JSONValue
        do { r = try await client.call("workspace/executeBash", .object(body)) } catch {
            return (ok: false, output: "", error: "", transport: APIError.plainMessage(error) ?? error.localizedDescription)
        }
        let result = r["data"] ?? r
        return (result["success"]?.bool == true, result["output"]?.string ?? "", result["error"]?.string ?? "", nil)
    }

    private func scriptBody(_ script: String, timeout: Double) -> [String: JSONValue] {
        ["workspaceId": .string(workspaceId), "script": .string(script),
         "options": .object(["timeout_secs": .number(timeout), "cwdMode": .string("repo-root")])]
    }

    private func argvBody(_ command: String, _ args: [String], timeout: Double) -> [String: JSONValue] {
        ["workspaceId": .string(workspaceId), "script": .string(""), "command": .string(command),
         "args": .array(args.map(JSONValue.string)), "options": .object(["timeout_secs": .number(timeout)])]
    }

    /// Explicit opens may wake a stopped runtime, so the probe distinguishes a definitive "not a
    /// git repository" from a transient failure (the web's repoState unknown keeps the old state).
    /// Waking is deliberate and matches the web BranchSelector, whose fetchLocalBranches runs on
    /// the popover's open with no runtime check: a stopped devcontainer starts (executeBash calls
    /// ensureReady) because the user asked for its branches, so this asks no
    /// `workspace/getRuntimeStatuses` first. Only the picker's open runs these commands: opening
    /// Workspace Info itself must not wake the runtime, so the Branch row shows the workspace's
    /// metadata name until then, like the web's overview row.
    func loadBranches() async {
        branchesLoading = true
        defer { branchesLoading = false }
        guard let probe = await bashRaw(scriptBody("git rev-parse --is-inside-work-tree", timeout: 5)) else { return }
        if let transport = probe.transport {
            // The probe's answer is unknown, not that the workspace has no branches: keep the
            // old lists and say why, like the web keeps its state on a failed probe.
            branchError = "Could not check the repository" + (transport.isEmpty ? "." : ": \(transport)")
            return
        }
        branchError = nil
        if probe.ok && probe.output.trimmingCharacters(in: .whitespacesAndNewlines) == "true" {
            branchIsGit = true
        } else if "\(probe.error)\n\(probe.output)".lowercased().contains("not a git repository") {
            branchIsGit = false
            branch = nil
            localBranches = []
            localBranchesTruncated = false
            remotes = []
            return
        } else {
            return
        }
        async let current = bashRaw(scriptBody("git branch --show-current 2>/dev/null", timeout: 5))
        async let locals = bashRaw(scriptBody("git branch --sort=-committerdate --format='%(refname:short)' 2>/dev/null | head -\(Self.maxLocalBranches + 1)", timeout: 5))
        async let remoteList = bashRaw(scriptBody("git remote 2>/dev/null", timeout: 5))
        let (c, l, rs) = await (current, locals, remoteList)

        if let c, c.ok { setCurrentBranch(c.output) }
        if let l, l.ok {
            let list = l.output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            var display = list
            if let b = branch, !list.contains(b) { display.insert(b, at: 0) }
            localBranchesTruncated = display.count > Self.maxLocalBranches
            localBranches = localBranchesTruncated ? Array(display.prefix(Self.maxLocalBranches)) : display
        }
        if let rs, rs.ok {
            remotes = rs.output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        }
    }

    private func setCurrentBranch(_ raw: String) {
        let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        branch = name.isEmpty ? nil : name
    }

    func loadRemoteBranches(_ remote: String) async {
        guard !fetchedRemotes.contains(remote) else { return }
        fetchedRemotes.insert(remote)
        guard let r = await bashRaw(argvBody("git", Self.remoteBranchArgs(remote, max: Self.maxRemoteBranches), timeout: 5)), r.ok else {
            remoteBranches[remote] = []
            remoteTruncated[remote] = false
            return
        }
        let list = r.output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && $0 != remote && $0 != "\(remote)/HEAD" }
        let truncated = list.count > Self.maxRemoteBranches
        remoteTruncated[remote] = truncated
        remoteBranches[remote] = truncated ? Array(list.prefix(Self.maxRemoteBranches)) : list
    }

    /// The web's switchBranch: an equal target no-ops, a remote row drops its remote prefix, a
    /// failure shows git's own text, and a success optimistically shows the new branch, then
    /// refreshes the branch list and the loaded Changes tab.
    func checkoutBranch(_ target: String, isRemote: Bool = false) async {
        let checkoutTarget = isRemote ? Self.shortRemoteBranch(target) : target
        if checkoutTarget == branch { return }
        guard let checkoutArgv = Self.checkoutArgs(checkoutTarget) else {
            checkoutError = "Checkout failed"
            return
        }
        isSwitchingBranch = true
        checkoutError = nil
        defer { isSwitchingBranch = false }
        let r = await bashRaw(argvBody("git", checkoutArgv, timeout: 30))
        if let r, r.ok {
            branch = checkoutTarget
            async let branches: Void = loadBranches()
            if changesLoaded { await loadChanges() }
            await branches
        } else {
            if let r {
                if let transport = r.transport {
                    checkoutError = "Checkout failed" + (transport.isEmpty ? "." : ": \(transport)")
                } else {
                    let text = r.output.trimmingCharacters(in: .whitespacesAndNewlines)
                    checkoutError = !text.isEmpty ? text : (r.error.isEmpty ? "Checkout failed" : r.error)
                }
            } else {
                checkoutError = "Checkout failed"
            }
            // The checkout failed, so the shown branch may be stale: re-read it (the web
            // invalidates its git status for the same reason).
            await loadBranches()
        }
    }

    // MARK: - Memory (web RightSidebar MemoryTab; the chat's workspace resolves all four scopes)

    private(set) var memories: [MemoryFile] = []
    /// Set when the server refuses the listing (the memory experiment off, the workspace gone).
    private(set) var memoryError: String?
    private(set) var memoriesLoaded = false

    /// Loads overlap (the tab's task, pull to refresh, its poll); only the newest writes.
    private var memoryLoad = 0

    func loadMemory() async {
        memoryLoad += 1
        let load = memoryLoad
        do {
            let r = try await client.call("memory/list", ws)
            guard load == memoryLoad else { return }
            memories = (r["data"]?["files"]?.array ?? []).compactMap(MemoryFile.init(json:))
            memoryError = nil
        } catch {
            guard load == memoryLoad else { return }
            memoryError = error.localizedDescription
        }
        memoriesLoaded = true
    }

    /// One persisted consolidation ("dream") record for a scope
    /// (`memory/consolidationStatus`, MemoryConsolidationRecordSchema).
    struct ConsolidationRecord {
        var lastRunAt: Date
        var trigger: String
        var summary: String
        /// Applied edits that touched this scope, as the web's countScopeChanges counts them: an op
        /// whose path or newPath is in the scope (a rename counts at either end).
        var changes: Int
        /// Why the run ended before finishing (cost ceiling, timeout), as the web's
        /// formatRunCostParts appends it, so a stopped run does not read like a completed one.
        var note: String?
        /// What the run's steps cost; absent in older records.
        var spentUsd: Double?

        init?(json j: JSONValue?, scope: String) {
            guard let j, !j.isNull else { return nil }
            lastRunAt = Date(timeIntervalSince1970: (j["lastRunAt"]?.double ?? 0) / 1000)
            trigger = j["trigger"]?.string ?? ""
            summary = j["summary"]?.string ?? ""
            note = j["note"]?.string
            spentUsd = j["spentUsd"]?.double
            let prefix = "/memories/\(scope)/"
            changes = (j["ops"]?.array ?? []).filter { op in
                op["applied"]?.bool == true && ((op["path"]?.string ?? "").hasPrefix(prefix)
                    || (op["newPath"]?.string ?? "").hasPrefix(prefix))
            }.count
        }
    }

    private(set) var workspaceConsolidation: ConsolidationRecord?
    private(set) var projectConsolidation: ConsolidationRecord?
    private(set) var globalConsolidation: ConsolidationRecord?
    /// False in multi-project workspaces, which have no project memory (as the web shows "unavailable").
    private(set) var projectConsolidationAvailable = true

    /// The workspace's newest transcript harvest (`latestHarvestRecord`, MemoryHarvestRecordSchema).
    struct HarvestRecord {
        var status: String
        var acceptedCandidates: Int
        var skippedCandidates: Int
        /// Records written before the analyzer have no `ops`: their counts are inbox candidates, not edits.
        var hasOps: Bool
        var spentUsd: Double?
        var note: String?
        var error: String?

        init?(json j: JSONValue?) {
            guard let j, !j.isNull, let status = j["status"]?.string else { return nil }
            self.status = status
            acceptedCandidates = j["acceptedCandidates"]?.int ?? 0
            skippedCandidates = j["skippedCandidates"]?.int ?? 0
            hasOps = j["ops"]?.array != nil
            spentUsd = j["spentUsd"]?.double
            note = j["note"]?.string
            error = j["error"]?.string
        }
    }

    private(set) var latestHarvest: HarvestRecord?

    func loadConsolidation() async {
        guard let d = try? await client.call("memory/consolidationStatus", ws)["data"] else { return }
        workspaceConsolidation = ConsolidationRecord(json: d["workspaceRecord"], scope: "workspace")
        projectConsolidation = ConsolidationRecord(json: d["projectRecord"], scope: "project")
        globalConsolidation = ConsolidationRecord(json: d["globalRecord"], scope: "global")
        projectConsolidationAvailable = d["projectAvailable"]?.bool ?? true
        latestHarvest = HarvestRecord(json: d["latestHarvestRecord"])
    }

    /// A manual `/dream` run; the caller reloads the list and the status afterwards.
    func consolidate() async throws {
        _ = try await client.call("memory/consolidate", ws)
    }

    // MARK: - Timeline (`workspace/timeline/*`)

    /// Follows `workspace/timeline/subscribe` until cancelled. Matches WorkspaceStore.ts:
    /// snapshot establishes pagination and clears errors; live appends merge newest-first;
    /// stream failure surfaces an error and leaves recovery to an explicit retry/reconnect.
    func followTimeline() async {
        timelineError = nil
        timelineErrorKind = nil
        do {
            for try await ev in client.subscribe("workspace/timeline/subscribe", ws) {
                guard !Task.isCancelled else { return }
                switch ev["type"]?.string {
                case "snapshot":
                    let incoming = (ev["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
                    let incomingNextCursor = ev["nextCursor"]?.int
                    let incomingHasOlder = ev["hasOlder"]?.bool ?? false
                    // Reopening the Timeline sheet re-subscribes and receives a fresh head snapshot.
                    // When the reader already paged further back and the stream overlaps, keep the
                    // older pages and tail cursor instead of resetting pagination back to "Load older".
                    if timelineInitialized,
                       let incomingOldest = incoming.last?.seq,
                       let existingOldest = timelineEvents.last?.seq,
                       let existingNewest = timelineEvents.first?.seq,
                       existingOldest < incomingOldest,
                       existingNewest >= incomingOldest - 1 {
                        timelineEvents = TimelineFeed.merge(preferred: incoming, fallback: timelineEvents)
                    } else {
                        timelineEvents = incoming
                        timelineNextCursor = incomingNextCursor
                        timelineHasOlder = incomingHasOlder
                    }
                    timelineInitialized = true
                    timelineLoadingOlder = false
                    timelineError = nil
                    timelineErrorKind = nil
                case "appended":
                    let appended = (ev["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
                    if !appended.isEmpty {
                        timelineEvents = TimelineFeed.merge(preferred: appended, fallback: timelineEvents)
                    }
                    timelineInitialized = true
                    timelineError = nil
                    timelineErrorKind = nil
                default:
                    break
                }
            }
            if !Task.isCancelled {
                timelineInitialized = true
                timelineError = "Timeline stream disconnected"
                timelineErrorKind = .subscription
            }
        } catch {
            guard !Task.isCancelled else { return }
            timelineInitialized = true
            timelineError = error.localizedDescription
            timelineErrorKind = .subscription
        }
    }

    /// Pages older events from `timelineNextCursor` via `workspace/timeline/list`.
    func loadOlderTimeline() async {
        guard timelineHasOlder, !timelineLoadingOlder, let cursor = timelineNextCursor else { return }
        timelineLoadingOlder = true
        if timelineErrorKind == .pagination {
            timelineError = nil
            timelineErrorKind = nil
        }
        do {
            let page = try await client.call("workspace/timeline/list", [
                "workspaceId": .string(workspaceId),
                "cursor": .number(Double(cursor)),
            ])
            guard timelineNextCursor == cursor, timelineLoadingOlder else { return }
            let older = (page["events"]?.array ?? []).compactMap(TimelineEvent.init(json:))
            timelineEvents = TimelineFeed.merge(preferred: timelineEvents, fallback: older)
            timelineNextCursor = page["nextCursor"]?.int
            timelineHasOlder = page["hasOlder"]?.bool ?? false
            timelineLoadingOlder = false
        } catch {
            guard timelineNextCursor == cursor else { return }
            timelineLoadingOlder = false
            timelineError = error.localizedDescription
            timelineErrorKind = .pagination
        }
    }

    /// Fetches a short transcript excerpt for a selected event's anchor (`workspace/timeline/preview`).
    func loadTimelinePreview(anchor: TimelineAnchor) async throws -> TimelinePreview? {
        guard anchor.hasTranscriptTarget else { return nil }
        let res = try await client.call("workspace/timeline/preview", anchor.requestObject(workspaceId: workspaceId))
        if res.isNull { return nil }
        return TimelinePreview(json: res)
    }
}
