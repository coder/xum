import Foundation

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

    func adding(_ o: ModelUsage) -> ModelUsage {
        func sum(_ a: Bucket, _ b: Bucket) -> Bucket {
            Bucket(tokens: a.tokens + b.tokens, cost: a.cost == nil && b.cost == nil ? nil : (a.cost ?? 0) + (b.cost ?? 0))
        }
        var out = self
        out.input = sum(input, o.input)
        out.cached = sum(cached, o.cached)
        out.cacheCreate = sum(cacheCreate, o.cacheCreate)
        out.output = sum(output, o.output)
        out.reasoning = sum(reasoning, o.reasoning)
        out.hasUnknownCosts = hasUnknownCosts || o.hasUnknownCosts
        return out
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
