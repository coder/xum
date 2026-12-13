import Foundation

/// Typed analytics payloads, hand-decoded from the oRPC JSON the server answers
/// (src/common/orpc/schemas/analytics.ts). A malformed object fails its section; a malformed row
/// inside a list is dropped, exactly like the web charts tolerate.
nonisolated struct AnalyticsSummary: Equatable, Sendable {
    var totalSpendUsd: Double
    var todaySpendUsd: Double
    var avgDailySpendUsd: Double
    var cacheHitRatio: Double
    var totalTokens: Double
    var totalResponses: Double

    static func decode(_ j: JSONValue?) -> AnalyticsSummary? {
        guard let j, let totalSpendUsd = j["totalSpendUsd"]?.double,
              let todaySpendUsd = j["todaySpendUsd"]?.double,
              let avgDailySpendUsd = j["avgDailySpendUsd"]?.double,
              let cacheHitRatio = j["cacheHitRatio"]?.double,
              let totalTokens = j["totalTokens"]?.double,
              let totalResponses = j["totalResponses"]?.double else { return nil }
        return AnalyticsSummary(
            totalSpendUsd: totalSpendUsd, todaySpendUsd: todaySpendUsd,
            avgDailySpendUsd: avgDailySpendUsd, cacheHitRatio: cacheHitRatio,
            totalTokens: totalTokens, totalResponses: totalResponses)
    }
}

nonisolated struct SpendOverTimeRow: Equatable, Sendable {
    var bucket: String
    var model: String
    var costUsd: Double

    static func decode(_ j: JSONValue?) -> SpendOverTimeRow? {
        guard let j, let bucket = j["bucket"]?.string, let model = j["model"]?.string,
              let costUsd = j["costUsd"]?.double else { return nil }
        return SpendOverTimeRow(bucket: bucket, model: model, costUsd: costUsd)
    }

    static func decodeList(_ j: JSONValue?) -> [SpendOverTimeRow] {
        (j?.array ?? []).compactMap(decode)
    }

    /// One stack per bucket in bucket order; inside a bucket models rank by spend (largest first,
    /// SpendChart.tsx) with their per-model costs summed.
    static func spendStacks(_ rows: [SpendOverTimeRow]) -> [(bucket: String, items: [(model: String, costUsd: Double)])] {
        let grouped = Dictionary(grouping: rows, by: \.bucket)
        return grouped.keys.sorted().map { bucket in
            let ranked = grouped[bucket]!.enumerated().sorted {
                $0.element.costUsd == $1.element.costUsd ? $0.offset < $1.offset : $0.element.costUsd > $1.element.costUsd
            }
            var order: [String] = []
            var totals: [String: Double] = [:]
            for row in ranked.map(\.element) {
                if totals[row.model] == nil { order.append(row.model) }
                totals[row.model, default: 0] += row.costUsd
            }
            return (bucket, order.map { (model: $0, costUsd: totals[$0]!) })
        }
    }
}

nonisolated struct SpendByProjectRow: Equatable, Sendable {
    var projectName: String
    var projectPath: String
    var costUsd: Double
    var tokenCount: Double

    static func decode(_ j: JSONValue?) -> SpendByProjectRow? {
        guard let j, let projectName = j["projectName"]?.string, let projectPath = j["projectPath"]?.string,
              let costUsd = j["costUsd"]?.double, let tokenCount = j["tokenCount"]?.double else { return nil }
        return SpendByProjectRow(projectName: projectName, projectPath: projectPath, costUsd: costUsd, tokenCount: tokenCount)
    }

    static func decodeList(_ j: JSONValue?) -> [SpendByProjectRow] {
        (j?.array ?? []).compactMap(decode)
    }

    /// Top-N caps mirror the web charts (ModelBreakdown renders the 8 highest-spending projects).
    static func top(_ rows: [SpendByProjectRow], _ n: Int) -> [SpendByProjectRow] {
        Self.rank(rows, by: \.costUsd).prefix(n).map(\.element)
    }

    /// Descending by `key`, ties in wire order, so the ranking is stable across reloads.
    static func rank<T>(_ rows: [T], by key: KeyPath<T, Double>) -> [(offset: Int, element: T)] {
        rows.enumerated().sorted {
            $0.element[keyPath: key] == $1.element[keyPath: key] ? $0.offset < $1.offset : $0.element[keyPath: key] > $1.element[keyPath: key]
        }
    }
}

nonisolated struct SpendByModelRow: Equatable, Sendable {
    var model: String
    var costUsd: Double
    var tokenCount: Double
    var responseCount: Double

    static func decode(_ j: JSONValue?) -> SpendByModelRow? {
        guard let j, let model = j["model"]?.string, let costUsd = j["costUsd"]?.double,
              let tokenCount = j["tokenCount"]?.double, let responseCount = j["responseCount"]?.double else { return nil }
        return SpendByModelRow(model: model, costUsd: costUsd, tokenCount: tokenCount, responseCount: responseCount)
    }

    static func decodeList(_ j: JSONValue?) -> [SpendByModelRow] {
        (j?.array ?? []).compactMap(decode)
    }

    static func top(_ rows: [SpendByModelRow], _ n: Int) -> [SpendByModelRow] {
        SpendByProjectRow.rank(rows, by: \.costUsd).prefix(n).map(\.element)
    }
}

nonisolated struct TokensByModelRow: Equatable, Sendable {
    var model: String
    var inputTokens: Double
    var cachedTokens: Double
    var cacheCreateTokens: Double
    var outputTokens: Double
    var reasoningTokens: Double
    var totalTokens: Double
    var requestCount: Double

    static func decode(_ j: JSONValue?) -> TokensByModelRow? {
        guard let j, let model = j["model"]?.string, let inputTokens = j["inputTokens"]?.double,
              let cachedTokens = j["cachedTokens"]?.double, let cacheCreateTokens = j["cacheCreateTokens"]?.double,
              let outputTokens = j["outputTokens"]?.double, let reasoningTokens = j["reasoningTokens"]?.double,
              let totalTokens = j["totalTokens"]?.double, let requestCount = j["requestCount"]?.double else { return nil }
        return TokensByModelRow(
            model: model, inputTokens: inputTokens, cachedTokens: cachedTokens,
            cacheCreateTokens: cacheCreateTokens, outputTokens: outputTokens,
            reasoningTokens: reasoningTokens, totalTokens: totalTokens, requestCount: requestCount)
    }

    static func decodeList(_ j: JSONValue?) -> [TokensByModelRow] {
        (j?.array ?? []).compactMap(decode)
    }

    static func top(_ rows: [TokensByModelRow], _ n: Int) -> [TokensByModelRow] {
        SpendByProjectRow.rank(rows, by: \.totalTokens).prefix(n).map(\.element)
    }
}

nonisolated struct TimingDistribution: Equatable, Sendable {
    var p50: Double
    var p90: Double
    var p99: Double
    var histogram: [HistogramBucket]

    static func decode(_ j: JSONValue?) -> TimingDistribution? {
        guard let j, let p50 = j["p50"]?.double, let p90 = j["p90"]?.double, let p99 = j["p99"]?.double,
              let histogram = j["histogram"]?.array else { return nil }
        let buckets = histogram.compactMap(HistogramBucket.decode)
        // An empty histogram is a valid answer (no timing samples in the filters); a nonempty
        // one whose entries all failed to decode means a shape this build cannot chart.
        if histogram.isEmpty || !buckets.isEmpty {
            return TimingDistribution(p50: p50, p90: p90, p99: p99, histogram: buckets)
        }
        return nil
    }
}

nonisolated struct HistogramBucket: Equatable, Sendable {
    var bucket: Double
    var count: Double

    static func decode(_ j: JSONValue?) -> HistogramBucket? {
        guard let j, let bucket = j["bucket"]?.double, let count = j["count"]?.double else { return nil }
        return HistogramBucket(bucket: bucket, count: count)
    }
}

nonisolated struct AgentCostRow: Equatable, Sendable {
    var agentId: String
    var costUsd: Double
    var tokenCount: Double
    var responseCount: Double

    static func decode(_ j: JSONValue?) -> AgentCostRow? {
        guard let j, let agentId = j["agentId"]?.string, let costUsd = j["costUsd"]?.double,
              let tokenCount = j["tokenCount"]?.double, let responseCount = j["responseCount"]?.double else { return nil }
        return AgentCostRow(agentId: agentId, costUsd: costUsd, tokenCount: tokenCount, responseCount: responseCount)
    }

    static func decodeList(_ j: JSONValue?) -> [AgentCostRow] {
        (j?.array ?? []).compactMap(decode)
    }

    static func top(_ rows: [AgentCostRow], _ n: Int) -> [AgentCostRow] {
        SpendByProjectRow.rank(rows, by: \.costUsd).prefix(n).map(\.element)
    }
}

nonisolated struct ProviderCacheHitRow: Equatable, Sendable {
    var provider: String
    var cacheHitRatio: Double
    var responseCount: Double

    static func decode(_ j: JSONValue?) -> ProviderCacheHitRow? {
        guard let j, let provider = j["provider"]?.string, let cacheHitRatio = j["cacheHitRatio"]?.double,
              let responseCount = j["responseCount"]?.double else { return nil }
        return ProviderCacheHitRow(provider: provider, cacheHitRatio: cacheHitRatio, responseCount: responseCount)
    }

    static func decodeList(_ j: JSONValue?) -> [ProviderCacheHitRow] {
        (j?.array ?? []).compactMap(decode)
    }

    static func top(_ rows: [ProviderCacheHitRow], _ n: Int) -> [ProviderCacheHitRow] {
        SpendByProjectRow.rank(rows, by: \.responseCount).prefix(n).map(\.element)
    }
}

nonisolated struct DelegationSummary: Equatable, Sendable {
    var totalChildren: Double
    var totalTokensConsumed: Double
    var totalReportTokens: Double
    var compressionRatio: Double
    var totalCostDelegated: Double
    var byAgentType: [AgentTypeTokens]

    static func decode(_ j: JSONValue?) -> DelegationSummary? {
        guard let j, let totalChildren = j["totalChildren"]?.double,
              let totalTokensConsumed = j["totalTokensConsumed"]?.double,
              let totalReportTokens = j["totalReportTokens"]?.double,
              let compressionRatio = j["compressionRatio"]?.double,
              let totalCostDelegated = j["totalCostDelegated"]?.double,
              let byAgentType = j["byAgentType"]?.array else { return nil }
        return DelegationSummary(
            totalChildren: totalChildren, totalTokensConsumed: totalTokensConsumed,
            totalReportTokens: totalReportTokens, compressionRatio: compressionRatio,
            totalCostDelegated: totalCostDelegated, byAgentType: byAgentType.compactMap(AgentTypeTokens.decode))
    }
}

nonisolated struct AgentTypeTokens: Equatable, Sendable {
    var agentType: String
    var count: Double
    var totalTokens: Double
    var inputTokens: Double
    var outputTokens: Double
    var reasoningTokens: Double
    var cachedTokens: Double
    var cacheCreateTokens: Double

    static func decode(_ j: JSONValue?) -> AgentTypeTokens? {
        guard let j, let agentType = j["agentType"]?.string, let count = j["count"]?.double,
              let totalTokens = j["totalTokens"]?.double, let inputTokens = j["inputTokens"]?.double,
              let outputTokens = j["outputTokens"]?.double, let reasoningTokens = j["reasoningTokens"]?.double,
              let cachedTokens = j["cachedTokens"]?.double, let cacheCreateTokens = j["cacheCreateTokens"]?.double else { return nil }
        return AgentTypeTokens(
            agentType: agentType, count: count, totalTokens: totalTokens, inputTokens: inputTokens,
            outputTokens: outputTokens, reasoningTokens: reasoningTokens,
            cachedTokens: cachedTokens, cacheCreateTokens: cacheCreateTokens)
    }
}

/// One stacked bar in the delegation chart. Legacy rows aggregate old all-zero-category rows with
/// new ones, so the categories can sum to less than the row total; the unaccounted remainder folds
/// into inputTokens exactly as the web chart does (DelegationChart.tsx).
nonisolated struct DelegationAgentChartRow: Equatable, Sendable {
    var agentType: String
    var count: Double
    var inputTokens: Double
    var outputTokens: Double
    var reasoningTokens: Double
    var cachedTokens: Double
    var cacheCreateTokens: Double
    var label: String

    static func chartRows(from rows: [AgentTypeTokens]) -> [DelegationAgentChartRow] {
        rows.map { row in
            var inputTokens = row.inputTokens
            let categorySum = row.inputTokens + row.outputTokens + row.reasoningTokens + row.cachedTokens + row.cacheCreateTokens
            if categorySum < row.totalTokens { inputTokens += row.totalTokens - categorySum }
            let name = row.agentType.prefix(1).uppercased() + row.agentType.dropFirst()
            return DelegationAgentChartRow(
                agentType: row.agentType, count: row.count, inputTokens: inputTokens,
                outputTokens: row.outputTokens, reasoningTokens: row.reasoningTokens,
                cachedTokens: row.cachedTokens, cacheCreateTokens: row.cacheCreateTokens,
                label: "\(name) (\(AnalyticsFormat.compact(row.count)))")
        }
    }
}

/// A dashboard saved panel (SavedQuerySchema, src/common/orpc/schemas/analytics.ts).
nonisolated struct SavedQuery: Equatable, Sendable {
    var id: String
    var label: String
    var sql: String
    var chartType: String?
    var order: Double
    var createdAt: String

    static func decode(_ j: JSONValue?) -> SavedQuery? {
        guard let j, let id = j["id"]?.string, let label = j["label"]?.string,
              let sql = j["sql"]?.string, let order = j["order"]?.double,
              let createdAt = j["createdAt"]?.string else { return nil }
        let chartType = j["chartType"]
        let chart: String? = chartType == nil || chartType?.isNull == true ? nil : chartType?.string
        return SavedQuery(id: id, label: label, sql: sql, chartType: chart,
                          order: order, createdAt: createdAt)
    }

    static func decodeList(_ j: JSONValue?) -> [SavedQuery] {
        (j?["queries"]?.array ?? []).compactMap(decode)
    }
}

/// One raw-query column header (RawQueryColumnSchema).
nonisolated struct RawQueryColumn: Equatable, Sendable {
    var name: String
    var type: String

    static func decode(_ j: JSONValue?) -> RawQueryColumn? {
        guard let j, let name = j["name"]?.string, let type = j["type"]?.string else { return nil }
        return RawQueryColumn(name: name, type: type)
    }
}

/// A raw SQL query's answer (RawQueryResultSchema). A malformed row is dropped, exactly like
/// the list routes tolerate, so one bad row never blanks a whole result.
nonisolated struct RawQueryResult: Equatable, Sendable {
    var columns: [RawQueryColumn]
    var rows: [[String: JSONValue]]
    var truncated: Bool
    var rowCount: Double
    var rowCountExact: Bool
    var durationMs: Double

    static func decode(_ j: JSONValue?) -> RawQueryResult? {
        guard let j, let columns = j["columns"]?.array?.compactMap(RawQueryColumn.decode),
              let truncated = j["truncated"]?.bool, let rowCount = j["rowCount"]?.double,
              let rowCountExact = j["rowCountExact"]?.bool,
              let durationMs = j["durationMs"]?.double else { return nil }
        let rows = (j["rows"]?.array ?? []).compactMap { row in row.object }
        return RawQueryResult(columns: columns, rows: rows, truncated: truncated,
                              rowCount: rowCount, rowCountExact: rowCountExact, durationMs: durationMs)
    }
}