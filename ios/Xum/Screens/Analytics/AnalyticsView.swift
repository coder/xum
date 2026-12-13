import SwiftUI
import Charts

/// The web analytics dashboard (`src/browser/features/Analytics/`) as a sheet: the filter bar,
/// summary cards and the eight charts, fed by `AnalyticsStore` with the web's payloads, ranges
/// and formats. The web opens the dashboard from the title bar's chart button; on the phone the
/// closest always-reachable spot is the server menu, and the data is per-server like the rest of
/// that menu's flows.
struct AnalyticsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var store: AnalyticsStore?
    /// The SQL explorer's and saved panels' store; built with the dashboard's client.
    @State private var sqlStore: AnalyticsSqlStore?
    @State private var showSqlExplorer = false
    /// Which server the store was built against; a switch rebuilds it so the sheet never shows
    /// one server's numbers under another's filters.
    @State private var builtFor: String?

    private struct Filters: Equatable {
        var serverID: String?
        var range: AnalyticsTimeRange
        var utc: Bool
        var metric: AnalyticsTimingMetric
    }

    private var filters: Filters {
        Filters(serverID: model.servers.currentID,
                range: AnalyticsPreferences.timeRange(model.serverConfig),
                utc: AnalyticsPreferences.utcTimeMode(model.serverConfig),
                metric: AnalyticsPreferences.timingMetric(model.serverConfig))
    }

    var body: some View {
        NavigationStack {
            Group {
                if let store {
                    content(store)
                } else {
                    EmptyStateView("No server", systemImage: "chart.bar",
                                   description: "Connect to a server to read its analytics.")
                }
            }
            .background(XumColor.surfacePrimary.ignoresSafeArea())
            .navigationTitle("Analytics")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label("Close", systemImage: "xmark") }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button { showSqlExplorer = true } label: { Label("SQL Explorer", systemImage: "terminal") }
                        .disabled(sqlStore == nil)
                }
            }
            .navigationDestination(isPresented: $showSqlExplorer) {
                if let sqlStore {
                    AnalyticsSqlExplorerView(store: sqlStore)
                } else {
                    EmptyView()
                }
            }
            // On the Group, not the store's content: the empty state still needs the task that
            // builds the store the first time (and when a server connects).
            .task(id: filters) { await load() }
            .refreshable { await load() }
        }
    }

    private func content(_ store: AnalyticsStore) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                summarySection(store.summary)
                chartCard("Spend over time", subtitle: spendSubtitle) {
                    spendSection(store.spend)
                }
                chartCard("Spend by project") { breakdownSection(store.spendByProject, emptyMessage: "No project spend data yet.", isEmpty: { $0.isEmpty }) { rows in projectChart(rows) } }
                chartCard("Spend by model") { breakdownSection(store.spendByModel, emptyMessage: "No model spend data yet.", isEmpty: { $0.isEmpty }) { rows in modelChart(rows) } }
                chartCard("Token usage by model", subtitle: "Token production and consumption breakdown per model.") {
                    breakdownSection(store.tokensByModel, emptyMessage: "No token usage data available.", isEmpty: { $0.isEmpty }) { rows in tokensChart(rows) }
                }
                chartCard("Timing distribution", subtitle: timingSubtitle) { timingSection(store.timing) }
                chartCard("Cache hit ratio by provider", subtitle: "Prompt cache hit rate grouped by model provider.") {
                    breakdownSection(store.cacheHits, emptyMessage: "No provider cache hit data available.", isEmpty: { $0.isEmpty }) { rows in providerChart(rows) }
                }
                chartCard("Agent cost breakdown", subtitle: "Top agents by cumulative spend.") {
                    breakdownSection(store.agentCost, emptyMessage: "No agent-level spend data available.", isEmpty: { $0.isEmpty }) { rows in agentChart(rows) }
                }
                chartCard("Delegation insights", subtitle: "Sub-agent delegation volume, compression, and token usage by agent type.") {
                    delegationSection(store.delegation)
                }
                if let sqlStore {
                    savedPanelsSection(sqlStore)
                }
            }
            .padding(16)
        }
        .safeAreaBar(edge: .top) { filterBar(store) }
    }

    // MARK: Saved panels (SavedQueryPanel.tsx)

    @ViewBuilder
    private func savedPanelsSection(_ sqlStore: AnalyticsSqlStore) -> some View {
        switch sqlStore.savedQueries {
        case .loading:
            loadingRow
        case .failed(let message):
            ErrorAlertBox(message: message)
        case .loaded(let queries):
            if !queries.isEmpty {
                Text("Saved panels")
                    .textStyle(.rowTitle, size: 14)
                    .foregroundStyle(XumColor.contentPrimary)
                ForEach(queries, id: \.id) { query in
                    AnalyticsSavedPanelView(store: sqlStore, query: query)
                }
            }
        }
    }

    // MARK: Filters

    private func filterBar(_ store: AnalyticsStore) -> some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Picker("Project", selection: projectBinding(store)) {
                    Text("All projects").tag("")
                    ForEach(store.projects, id: \.path) { project in
                        Text(project.label).tag(project.path)
                    }
                }
                .pickerStyle(.menu)
                Picker("Timezone", selection: utcBinding) {
                    Text("Local").tag(false)
                    Text("UTC").tag(true)
                }
                .pickerStyle(.segmented)
                .fixedSize()
            }
            Picker("Range", selection: rangeBinding) {
                ForEach(AnalyticsTimeRange.allCases, id: \.self) { range in
                    Text(range.label).tag(range)
                }
            }
            .pickerStyle(.menu)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    /// The project filter lives in the store, which is rebuilt per mount and per server, so it
    /// never outlives either (the web's `useState(null)` per mount, AnalyticsDashboard.tsx).
    private func projectBinding(_ store: AnalyticsStore) -> Binding<String> {
        Binding(
            get: { store.projectPath ?? "" },
            set: { path in
                store.projectPath = path.isEmpty ? nil : path
                Task { await store.load() }
            })
    }

    /// A filter change lands in the server's shared preferences first; the optimistic snapshot
    /// the write patches is what the read side below observes, so the picker moves at once and
    /// the changed filters re-fire the task into a reload.
    private func writePreference(_ key: String, _ value: JSONValue) {
        Task { await model.setAnalyticsPreference(key, value) }
    }

    private var rangeBinding: Binding<AnalyticsTimeRange> {
        Binding(get: { AnalyticsPreferences.timeRange(model.serverConfig) },
                set: { writePreference("analyticsTimeRange", .string($0.rawValue)) })
    }

    private var utcBinding: Binding<Bool> {
        Binding(get: { AnalyticsPreferences.utcTimeMode(model.serverConfig) },
                set: { writePreference("analyticsTimeZoneMode", .string($0 ? "utc" : "local")) })
    }

    private var metricBinding: Binding<AnalyticsTimingMetric> {
        Binding(get: { AnalyticsPreferences.timingMetric(model.serverConfig) },
                set: { writePreference("analyticsTimingMetric", .string($0.rawValue)) })
    }

    /// Rebuilds the store on a server switch, then syncs the shared preferences into it and
    /// reloads; the store resets only the sections whose filters changed.
    private func load() async {
        let current = filters
        if builtFor != current.serverID {
            guard let client = model.servers.currentClient else {
                store = nil
                sqlStore = nil
                builtFor = nil
                return
            }
            store = AnalyticsStore(client: client)
            sqlStore = AnalyticsSqlStore(client: client)
            builtFor = current.serverID
        }
        guard let store else { return }
        store.timeRange = current.range
        store.utcTimeMode = current.utc
        store.timingMetric = current.metric
        if let sqlStore {
            sqlStore.timeRange = current.range
            await sqlStore.loadSavedQueries()
        }
        await store.load()
    }

    // MARK: Shared pieces

    /// The web's ANALYTICS_CHART_COLORS: plan-mode, exec-mode, task-mode, success, warning,
    /// danger, info, ask-mode (analyticsUtils.ts).
    static let palette: [Color] = [XumColor.agentPlan, XumColor.agentExec, XumColor.agentExplore,
                                   XumColor.success, XumColor.warning, XumColor.destructive,
                                   XumColor.contentLink, XumColor.agentAsk]

    /// The web's TOKEN_CATEGORY_COLORS: input, cached, cache write, output, reasoning
    /// (TokensByModelChart.tsx).
    static let tokenPalette: [Color] = [XumColor.agentPlan, XumColor.contentLink, XumColor.agentAsk,
                                        XumColor.agentExec, XumColor.agentExplore]

    private func chartCard(_ title: String, subtitle: String? = nil, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .textStyle(.rowTitle, size: 14)
                .foregroundStyle(XumColor.contentPrimary)
            if let subtitle {
                Text(subtitle)
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
            }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .card()
    }

    /// A row-valued section: error instead of data, the empty copy when loaded empty, the chart
    /// otherwise, a progress row while loading.
    @ViewBuilder
    private func breakdownSection<T>(_ load: Load<T>, emptyMessage: String, isEmpty: (T) -> Bool, _ chart: (T) -> some View) -> some View {
        if let failed = load.failedMessage {
            ErrorAlertBox(message: failed)
        } else if let value = load.value {
            if isEmpty(value) {
                emptyBox(emptyMessage)
            } else {
                chart(value)
            }
        } else {
            loadingRow
        }
    }

    private var loadingRow: some View {
        ProgressView()
            .frame(maxWidth: .infinity)
            .padding(.vertical, 36)
    }

    private func emptyBox(_ message: String) -> some View {
        Text(message)
            .textStyle(.callout)
            .foregroundStyle(XumColor.contentSecondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 36)
            .background(
                RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous)
                    .strokeBorder(XumColor.border, style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
            )
    }

    private func legend(_ labels: [String]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), alignment: .leading)], alignment: .leading, spacing: 4) {
            ForEach(Array(labels.enumerated()), id: \.offset) { index, label in
                HStack(spacing: 6) {
                    Circle()
                        .fill(Self.palette[index % Self.palette.count])
                        .frame(width: 8, height: 8)
                    Text(label)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineLimit(1)
                }
            }
        }
    }

    private static func valueXAxis(_ format: @escaping (Double) -> String) -> some AxisContent {
        AxisMarks(values: .automatic(desiredCount: 5)) { value in
            AxisGridLine()
            AxisValueLabel() {
                if let number = value.as(Double.self) {
                    Text(format(number))
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }

    private static func bucketXAxis(_ locale: Locale) -> some AxisContent {
        AxisMarks(values: .automatic(desiredCount: 6)) { value in
            AxisGridLine()
            AxisValueLabel() {
                if let bucket = value.as(String.self) {
                    Text(AnalyticsFormat.bucketLabel(bucket, locale: locale))
                        .font(.caption2)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
        }
    }

    // MARK: Summary cards

    @ViewBuilder
    private func summarySection(_ load: Load<AnalyticsSummary>) -> some View {
        if let failed = load.failedMessage {
            ErrorAlertBox(message: failed)
        } else if let summary = load.value {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible())], spacing: 12) {
                summaryCell("Total Spend", AnalyticsFormat.usd(summary.totalSpendUsd),
                            helper: "\(AnalyticsFormat.compact(summary.totalTokens)) tokens")
                summaryCell("Today", AnalyticsFormat.usd(summary.todaySpendUsd))
                summaryCell("Avg / Day", AnalyticsFormat.usd(summary.avgDailySpendUsd))
                summaryCell("Cache Hit Ratio", AnalyticsFormat.percent(summary.cacheHitRatio),
                            helper: "\(AnalyticsFormat.compact(summary.totalResponses)) chat response\(summary.totalResponses == 1 ? "" : "s")")
            }
        } else {
            loadingRow
        }
    }

    private func summaryCell(_ label: String, _ value: String, helper: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .textStyle(.label)
                .foregroundStyle(XumColor.contentSecondary)
            Text(value)
                .textStyle(.codeTitle, size: 18)
                .foregroundStyle(XumColor.contentPrimary)
            if let helper {
                Text(helper)
                    .textStyle(.meta)
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 56, alignment: .topLeading)
        .padding(12)
        .card()
    }

    // MARK: Spend over time

    private var timeRange: AnalyticsTimeRange {
        AnalyticsPreferences.timeRange(model.serverConfig)
    }

    private var spendSubtitle: String {
        let granularity: AnalyticsGranularity = switch timeRange {
        case .days7, .days30, .monthUTC: .day
        case .days90, .all: .week
        }
        let pace = switch granularity {
        case .hour: "hourly"
        case .day: "daily"
        case .week: "weekly"
        }
        return "Model-attributed \(pace) spend." + (AnalyticsPreferences.utcTimeMode(model.serverConfig) ? " (UTC)" : " (local time)")
    }

    private func spendSection(_ load: Load<[SpendOverTimeRow]>) -> some View {
        breakdownSection(load, emptyMessage: "No spend data for the selected filters.", isEmpty: { $0.isEmpty }) { rows in
            let stacks = SpendOverTimeRow.spendStacks(rows)
            let models = rows.reduce(into: [String]()) { seen, row in
                if !seen.contains(row.model) { seen.append(row.model) }
            }
            return Chart {
                ForEach(stacks, id: \.bucket) { stack in
                    ForEach(stack.items, id: \.model) { item in
                        BarMark(x: .value("Bucket", stack.bucket), y: .value("Spend", item.costUsd))
                            .foregroundStyle(by: .value("Model", item.model))
                    }
                }
            }
            .chartForegroundStyleScale(domain: models, range: Self.palette)
            .chartXAxis { Self.bucketXAxis(.current) }
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 5)) { value in
                    AxisGridLine()
                    AxisValueLabel() {
                        if let spend = value.as(Double.self) {
                            Text(AnalyticsFormat.usdAxisTick(spend))
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                }
            }
            .frame(height: 320)
        }
    }

    // MARK: Spend by project

    private func projectChart(_ rows: [SpendByProjectRow]) -> some View {
        let top = SpendByProjectRow.top(rows, 8)
        return Chart {
            // The full project path is the categorical value (two projects can share their last
            // path segment); the rendered axis label alone is the display name.
            ForEach(Array(top), id: \.projectPath) { row in
                BarMark(x: .value("Spend", row.costUsd),
                        y: .value("Project", row.projectPath))
                    .foregroundStyle(XumColor.agentPlan)
            }
        }
        .chartXAxis { Self.valueXAxis(AnalyticsFormat.usdAxisTick) }
        .chartYAxis {
            AxisMarks { value in
                AxisValueLabel() {
                    if let path = value.as(String.self) {
                        Text(AnalyticsFormat.projectDisplayName(path))
                    }
                }
            }
        }
        .frame(height: 288)
    }

    // MARK: Spend by model (donut)

    private func modelChart(_ rows: [SpendByModelRow]) -> some View {
        let top = SpendByModelRow.top(rows, 8)
        return VStack(spacing: 8) {
            Chart {
                ForEach(Array(top.enumerated()), id: \.offset) { index, row in
                    SectorMark(angle: .value("Spend", row.costUsd),
                               innerRadius: .ratio(0.55),
                               angularInset: 2)
                        .foregroundStyle(Self.palette[index % Self.palette.count])
                }
            }
            .frame(height: 220)
            legend(top.map(\.model))
        }
    }

    // MARK: Tokens by model

    private func tokensChart(_ rows: [TokensByModelRow]) -> some View {
        let categories: [(String, KeyPath<TokensByModelRow, Double>)] = [
            ("Input", \.inputTokens),
            ("Cached", \.cachedTokens),
            ("Cache write", \.cacheCreateTokens),
            ("Output", \.outputTokens),
            ("Reasoning", \.reasoningTokens),
        ]
        return Chart {
            // The full model ID is the categorical value: two models sharing their first 22
            // characters must stay separate rows; only the rendered axis label truncates
            // (TokensByModelChart.tsx's MAX_MODEL_TICK_CHARS).
            ForEach(TokensByModelRow.top(rows, 10), id: \.model) { row in
                ForEach(categories, id: \.0) { category in
                    BarMark(x: .value("Tokens", row[keyPath: category.1]),
                            y: .value("Model", row.model))
                        .foregroundStyle(by: .value("Kind", category.0))
                }
            }
        }
        .chartForegroundStyleScale(domain: categories.map(\.0), range: Self.tokenPalette)
        .chartXAxis { Self.valueXAxis(AnalyticsFormat.compact) }
        .chartYAxis {
            AxisMarks { value in
                AxisValueLabel() {
                    if let model = value.as(String.self) {
                        Text(Self.modelTick(model))
                    }
                }
            }
        }
        .frame(height: 288)
    }

    /// The web's MAX_MODEL_TICK_CHARS: axis labels truncate at 22 characters.
    private static func modelTick(_ model: String) -> String {
        model.count > 22 ? model.prefix(22) + "…" : model
    }

    // MARK: Timing distribution

    private var timingSubtitle: String {
        switch AnalyticsPreferences.timingMetric(model.serverConfig) {
        case .ttft: "Time to first token"
        case .duration: "End-to-end response duration"
        case .tps: "Tokens streamed per second"
        }
    }

    private func timingSection(_ load: Load<TimingDistribution>) -> some View {
        // The metric picker stays visible through loading, error and empty states (the web's
        // TimingChart header row), so the metric can be switched at any time.
        VStack(alignment: .leading, spacing: 8) {
            Picker("Metric", selection: metricBinding) {
                Text("TTFT").tag(AnalyticsTimingMetric.ttft)
                Text("Duration").tag(AnalyticsTimingMetric.duration)
                Text("Output TPS").tag(AnalyticsTimingMetric.tps)
            }
            .pickerStyle(.segmented)
            .fixedSize()
            breakdownSection(load, emptyMessage: "No timing data available yet.", isEmpty: { $0.histogram.isEmpty }) { distribution in
                VStack(alignment: .leading, spacing: 8) {
                    Chart {
                        ForEach(distribution.histogram, id: \.bucket) { bar in
                            BarMark(x: .value("Bucket", bar.bucket),
                                    y: .value("Responses", bar.count),
                                    width: .fixed(14))
                                .foregroundStyle(XumColor.agentExplore)
                        }
                        percentileRule(distribution.p50, "p50", XumColor.success)
                        percentileRule(distribution.p90, "p90", XumColor.warning)
                        percentileRule(distribution.p99, "p99", XumColor.destructive)
                    }
                    .chartXAxis { Self.valueXAxis { AnalyticsFormat.metricValue($0, metric: metricBinding.wrappedValue) } }
                    // Whole-number counts like the web's default Y axis (locale ticks would show "0,5").
                    .chartYAxis {
                        AxisMarks { value in
                            AxisGridLine()
                            AxisTick()
                            AxisValueLabel() {
                                if let count = value.as(Double.self) {
                                    Text("\(Int(count))").monospacedDigit()
                                }
                            }
                        }
                    }
                    .frame(height: 288)
                    percentileFooter(distribution)
                }
            }
        }
    }

    /// A dashed reference line at a percentile, labeled above it (TimingChart's ReferenceLine).
    private func percentileRule(_ value: Double, _ label: String, _ color: Color) -> some ChartContent {
        RuleMark(x: .value("Percentile", value))
            .foregroundStyle(color)
            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
            .annotation(position: .top, spacing: 2) {
                Text(label)
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(color)
            }
    }

    private func percentileFooter(_ distribution: TimingDistribution) -> some View {
        HStack(spacing: 16) {
            ForEach([("p50", distribution.p50), ("p90", distribution.p90), ("p99", distribution.p99)], id: \.0) { label, value in
                Text("\(label): \(AnalyticsFormat.metricValue(value, metric: metricBinding.wrappedValue))")
                    .textStyle(.meta)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
            }
        }
    }

    // MARK: Cache hit by provider

    private func providerChart(_ rows: [ProviderCacheHitRow]) -> some View {
        let top = ProviderCacheHitRow.top(rows, 10)
        return Chart {
            // The raw provider id is the categorical value; the display name is only the axis label.
            ForEach(Array(top), id: \.provider) { row in
                BarMark(x: .value("Ratio", row.cacheHitRatio),
                        y: .value("Provider", row.provider))
                    .foregroundStyle(XumColor.success)
            }
        }
        .chartXScale(domain: 0...1)
        .chartXAxis { Self.valueXAxis(AnalyticsFormat.percent) }
        .chartYAxis {
            AxisMarks { value in
                AxisValueLabel() {
                    if let raw = value.as(String.self) {
                        Text(Self.providerLabel(raw))
                    }
                }
            }
        }
        .frame(height: 288)
    }

    private static func providerLabel(_ raw: String) -> String {
        switch raw {
        case "anthropic": "Anthropic"
        case "openai": "OpenAI"
        case "google": "Google"
        case "google-vertex": "Google Vertex AI"
        case "xai": "xAI"
        default: raw.isEmpty ? "Unknown" : raw
        }
    }

    // MARK: Agent cost

    private func agentChart(_ rows: [AgentCostRow]) -> some View {
        let top = AgentCostRow.top(rows, 10)
        return Chart {
            // The full agent id is the categorical value; the display label is only the axis label.
            ForEach(Array(top), id: \.agentId) { row in
                BarMark(x: .value("Spend", row.costUsd),
                        y: .value("Agent", row.agentId))
                    .foregroundStyle(XumColor.agentPlan)
            }
        }
        .chartXAxis { Self.valueXAxis(AnalyticsFormat.usdAxisTick) }
        .chartYAxis {
            AxisMarks { value in
                AxisValueLabel() {
                    if let agentId = value.as(String.self) {
                        Text(AnalyticsFormat.agentLabel(agentId))
                    }
                }
            }
        }
        .frame(height: 288)
    }

    // MARK: Delegation

    @ViewBuilder
    private func delegationSection(_ load: Load<DelegationSummary>) -> some View {
        if let failed = load.failedMessage {
            ErrorAlertBox(message: failed)
        } else if let summary = load.value {
            if summary.totalChildren == 0 || summary.byAgentType.isEmpty {
                emptyBox("No delegation data available.")
            } else {
                delegationChart(summary)
            }
        } else {
            loadingRow
        }
    }

    private func delegationChart(_ summary: DelegationSummary) -> some View {
        let rows = DelegationAgentChartRow.chartRows(from: summary.byAgentType)
        let categories: [(String, KeyPath<DelegationAgentChartRow, Double>)] = [
            ("Input", \.inputTokens),
            ("Cached", \.cachedTokens),
            ("Cache write", \.cacheCreateTokens),
            ("Output", \.outputTokens),
            ("Reasoning", \.reasoningTokens),
        ]
        let ordered = Array(rows.enumerated())
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                delegationStat("Total Delegations", compactCount(summary.totalChildren))
                delegationStat("Compression Ratio", compressionRatio(summary.compressionRatio))
                delegationStat("Cost Delegated", AnalyticsFormat.usd(summary.totalCostDelegated))
            }
            Chart {
                // The agent type is the categorical value; the display label is only the axis label.
                ForEach(ordered, id: \.offset) { _, row in
                    ForEach(categories, id: \.0) { category in
                        BarMark(x: .value("Tokens", row[keyPath: category.1]),
                                y: .value("Type", row.agentType))
                            .foregroundStyle(by: .value("Kind", category.0))
                    }
                }
            }
            .chartForegroundStyleScale(domain: categories.map(\.0), range: Self.tokenPalette)
            .chartXAxis { Self.valueXAxis(AnalyticsFormat.compact) }
            .chartYAxis {
                AxisMarks { value in
                    AxisValueLabel() {
                        if let agentType = value.as(String.self),
                           let row = rows.first(where: { $0.agentType == agentType }) {
                            Text(row.label)
                        }
                    }
                }
            }
            .frame(height: max(256, CGFloat(rows.count) * 64))
        }
    }

    private func delegationStat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .textStyle(.meta)
                .foregroundStyle(XumColor.contentSecondary)
            Text(value)
                .textStyle(.codeTitle, size: 17)
                .foregroundStyle(XumColor.contentPrimary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .card(radius: 12)
    }

    private func compactCount(_ value: Double) -> String {
        value == value.rounded() ? "\(Int(value))" : AnalyticsFormat.compact(value)
    }

    private func compressionRatio(_ ratio: Double) -> String {
        ratio.isFinite && ratio > 0 ? String(format: "%.1fx", ratio) : "N/A"
    }
}

extension AnalyticsTimeRange {
    /// The web preset buttons' labels (AnalyticsDashboard.tsx).
    var label: String {
        switch self {
        case .days7: "7D"
        case .days30: "30D"
        case .days90: "90D"
        case .monthUTC: "This month (UTC)"
        case .all: "All"
        }
    }
}