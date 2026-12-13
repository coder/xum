import Charts
import SwiftUI

/// A UITextView-backed SQL editor: SwiftUI's TextEditor cannot turn off smart quotes or smart
/// dashes, and both corrupt SQL (a `'` becomes a `'` and a `--` comment becomes an em dash).
/// Everything else is off too: autocorrect, autocapitalization, smart insert-delete.
struct SqlEditor: UIViewRepresentable {
    @Binding var sql: String

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.spellCheckingType = .no
        view.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        view.backgroundColor = .clear
        view.delegate = context.coordinator
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        if view.text != sql { view.text = sql }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        private let editor: SqlEditor
        init(_ editor: SqlEditor) { self.editor = editor }

        func textViewDidChange(_ textView: UITextView) {
            editor.sql = textView.text
        }
    }
}

/// The 7 sample queries ported verbatim from SqlExplorer.tsx SAMPLE_QUERIES.
enum AnalyticsSampleQueries {
    struct Sample: Identifiable, Sendable {
        var label: String
        var sql: String
        var id: String { label }
    }

    static let all: [Sample] = [
        Sample(label: "Top Models by Cost", sql: """
            SELECT model, sum(total_cost_usd) as total_cost
            FROM events
            GROUP BY model
            ORDER BY total_cost DESC
            LIMIT 10;
            """),
        Sample(label: "Daily Spend Over Time", sql: """
            SELECT date, sum(total_cost_usd) as daily_cost
            FROM events
            GROUP BY date
            ORDER BY date ASC;
            """),
        Sample(label: "Agent Performance Summary", sql: """
            SELECT agent_id, count(*) as count, avg(duration_ms) as avg_duration, sum(total_cost_usd) as total_cost
            FROM events
            WHERE agent_id IS NOT NULL
            GROUP BY agent_id
            ORDER BY total_cost DESC;
            """),
        Sample(label: "Tokens by Thinking Level", sql: """
            SELECT thinking_level, sum(input_tokens + output_tokens + reasoning_tokens + cached_tokens + cache_create_tokens) as total_tokens
            FROM events
            WHERE thinking_level IS NOT NULL
            GROUP BY thinking_level
            ORDER BY total_tokens DESC;
            """),
        // Refusal analytics: 'model_fallback_refusal' rows are refused fallback hops on
        // committed turns; 'headless:refused_stream' rows are refusals on turns that never
        // committed (terminal refusals, aborted/errored refusal turns).
        Sample(label: "Refusals per Day", sql: """
            SELECT date, model, count(*) as refusals
            FROM events
            WHERE tool_name IN ('model_fallback_refusal', 'headless:refused_stream')
            GROUP BY date, model
            ORDER BY date ASC;
            """),
        Sample(label: "Refusal Downgrades (Requested → Answered)", sql: """
            SELECT requested_model, model as answered_model, count(*) as turns
            FROM events
            WHERE requested_model IS NOT NULL AND tool_name IS NULL
            GROUP BY requested_model, model
            ORDER BY turns DESC;
            """),
        // Every events row is one recorded invocation of `model` (committed turns, tool-internal
        // calls, and billed errored/aborted/refused attempts via headless:* rows), so attempts =
        // count(*) per model and refusal rows are a subset — billed non-refusal failures count in
        // the denominator instead of inflating refusal_pct. Refusal rows already carry the
        // refused model, so requested_model must not be coalesced in (double-count).
        Sample(label: "Refusal Rate by Model", sql: """
            WITH attempts AS (
              SELECT model, count(*) as n FROM events
              WHERE model IS NOT NULL GROUP BY model
            ),
            refused AS (
              SELECT model, count(*) as n FROM events
              WHERE tool_name IN ('model_fallback_refusal', 'headless:refused_stream')
                AND model IS NOT NULL GROUP BY model
            )
            SELECT a.model,
              COALESCE(r.n, 0) as refusals,
              a.n as attempts,
              ROUND(100.0 * COALESCE(r.n, 0) / a.n, 2) as refusal_pct
            FROM attempts a LEFT JOIN refused r USING (model)
            ORDER BY refusals DESC;
            """),
    ]
}

/// The SQL explorer screen (SqlExplorer.tsx): a raw-query editor over the events database with
/// sample queries, a chart-type override, and Save-as-Panel, which stores the raw SQL (placeholder
/// kept) so the panel keeps tracking the dashboard's date-range selection.
struct AnalyticsSqlExplorerView: View {
    let store: AnalyticsSqlStore

    @State private var sql = AnalyticsSampleQueries.all[0].sql
    @State private var chartTypeOverride: AnalyticsChartType?
    @State private var saveLabel: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                editorSection
                hint
                errorSection
                if case .loaded(let result) = store.query {
                    resultSection(result)
                }
            }
            .padding(16)
        }
        .background(XumColor.surfacePrimary.ignoresSafeArea())
        .navigationTitle("SQL Explorer")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Label("Close", systemImage: "xmark") }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    ForEach(AnalyticsSampleQueries.all) { sample in
                        Button(sample.label) {
                            sql = sample.sql
                            chartTypeOverride = nil
                        }
                    }
                } label: {
                    Label("Sample Queries", systemImage: "text.badge.questionmark")
                }
            }
        }
    }

    private var editorSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SqlEditor(sql: $sql)
                .frame(minHeight: 160)
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(XumColor.surfaceSecondary))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(XumColor.border))
                .accessibilityLabel("SQL editor")
            HStack {
                Spacer()
                Button {
                    Task { await store.run(sql) }
                } label: {
                    Label("Run Query", systemImage: "play.fill")
                }
                .buttonStyle(.borderedProminent)
                .disabled(store.running || sql.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private var hint: some View {
        Text("Use \(AnalyticsTimeFilter.placeholder) in a WHERE clause to filter by the selected date range.")
            .textStyle(.meta)
            .foregroundStyle(XumColor.contentSecondary)
    }

    @ViewBuilder
    private var errorSection: some View {
        if case .failed(let message) = store.query {
            ErrorAlertBox(message: message)
        }
        // A lost connection kept the previous result on screen; still tell the user the newer
        // run failed (the store keeps its SQL aligned with what is shown).
        if let runError = store.runError, store.query?.value != nil {
            ErrorAlertBox(message: runError)
        }
    }

    private func resultSection(_ result: RawQueryResult) -> some View {
        let axes = AnalyticsChartHeuristics.inferAxes(result.columns)
        let effective = chartTypeOverride
            ?? AnalyticsChartHeuristics.inferChartType(result.columns, result.rows)
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                chartTypeMenu(effective)
                Spacer()
                Text(AnalyticsRawResultView.rowLine(result))
                    .textStyle(.meta)
                    .monospacedDigit()
                    .foregroundStyle(XumColor.contentSecondary)
            }
            savePanelSection
            AnalyticsRawResultView(result: result, chartType: effective, axes: axes)
        }
    }

    /// The web's six chart-type choices; the override applies to the current result only until
    /// Save-as-Panel persists it with the query.
    private func chartTypeMenu(_ active: AnalyticsChartType) -> some View {
        Menu {
            ForEach(AnalyticsChartType.allCases, id: \.self) { type in
                Button(active == type ? "✓ \(type.label)" : type.label) {
                    chartTypeOverride = type
                }
            }
        } label: {
            Label(active.label, systemImage: "chart.bar.doc.horizontal")
                .textStyle(.label)
        }
    }

    @ViewBuilder
    private var savePanelSection: some View {
        if let lastSql = store.lastExecutedSql {
            VStack(alignment: .leading, spacing: 8) {
                Text("Pin this query to the dashboard as a saved panel.")
                    .textStyle(.caption)
                    .foregroundStyle(XumColor.contentSecondary)
                if let label = saveLabel {
                    HStack(spacing: 8) {
                        TextField("Panel title", text: Binding(
                            get: { saveLabel ?? "" },
                            set: { saveLabel = $0 }))
                            .textFieldStyle(.roundedBorder)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .submitLabel(.done)
                            .onSubmit { Task { await savePanel(lastSql) } }
                        Button {
                            Task { await savePanel(lastSql) }
                        } label: { Image(systemName: "checkmark") }
                            .disabled(store.saving || (saveLabel ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
                        Button { saveLabel = nil } label: { Image(systemName: "xmark") }
                            .disabled(store.saving)
                    }
                } else {
                    Button {
                        saveLabel = ""
                    } label: {
                        Label("Save as Panel", systemImage: "pin")
                    }
                    .buttonStyle(.bordered)
                    .disabled(store.saving)
                }
                if let saveError = store.saveError {
                    ErrorAlertBox(message: saveError)
                }
            }
        }
    }

    private func savePanel(_ lastSql: String) async {
        guard let rawLabel = saveLabel else { return }
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedSql = lastSql.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty, !normalizedSql.isEmpty else { return }
        do {
            _ = try await store.save(label: label, sql: normalizedSql,
                                     chartType: chartTypeOverride?.rawValue)
            saveLabel = nil
        } catch {
            // The store's saveError surfaces the failure; the label stays for a retry.
        }
    }
}

extension AnalyticsChartType {
    /// The web picker's labels (ChartTypePicker.tsx).
    var label: String {
        switch self {
        case .table: "Table"
        case .bar: "Bar"
        case .line: "Line"
        case .area: "Area"
        case .pie: "Pie"
        case .stackedBar: "Stacked"
        }
    }
}

/// A raw result rendered as a table or as a chart, mirroring the web's renderer choice: an
/// explicit or inferred table, or a result whose axes cannot be derived, renders the table
/// (SqlExplorer.tsx / SavedQueryPanel.tsx).
struct AnalyticsRawResultView: View {
    let result: RawQueryResult
    let chartType: AnalyticsChartType
    let axes: AnalyticsChartHeuristics.Axes

    @State private var showAllRows = false

    /// "N rows (+) · Xms · Results truncated" (SqlExplorer.tsx).
    static func rowLine(_ result: RawQueryResult) -> String {
        var line = "\(Int(result.rowCount))\(result.rowCountExact ? "" : "+") rows · \(Int(result.durationMs))ms"
        if result.truncated { line += " · Results truncated" }
        return line
    }

    var body: some View {
        if chartType == .table || axes.yAxes.isEmpty || axes.xAxis.isEmpty {
            resultTable
        } else {
            rawChart
        }
    }

    // MARK: Table (ResultTable.tsx: 50 rows, then a Show-all button)

    private var visibleRows: [[String: JSONValue]] {
        showAllRows ? result.rows : Array(result.rows.prefix(50))
    }

    private var resultTable: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView([.horizontal, .vertical]) {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
                    GridRow {
                        ForEach(result.columns, id: \.name) { column in
                            Text(column.name)
                                .textStyle(.label)
                                .foregroundStyle(XumColor.contentSecondary)
                        }
                    }
                    ForEach(Array(visibleRows.enumerated()), id: \.offset) { _, row in
                        GridRow {
                            ForEach(result.columns, id: \.name) { column in
                                Text(Self.cell(row[column.name]))
                                    .textStyle(.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(XumColor.contentPrimary)
                            }
                        }
                    }
                }
                .padding(8)
            }
            .frame(maxHeight: 320)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(XumColor.surfaceSecondary))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(XumColor.border))
            if !showAllRows, result.rows.count > 50 {
                Button("Show all \(Int(result.rowCount)) rows") { showAllRows = true }
                    .textStyle(.label)
            }
        }
    }

    /// The web's cell rendering: null or empty is an em-dash placeholder, numbers print plainly.
    private static func cell(_ value: JSONValue?) -> String {
        switch value {
        case .none, .some(.null): "—"
        case .some(.string(let s)): s
        case .some(.number(let n)): n.isFinite ? String(n) : "—"
        case .some(.bool(let b)): String(b)
        case .some(.array(let a)): Self.jsonText(a)
        case .some(.object(let o)): Self.jsonText(o)
        }
    }

    private static func jsonText(_ value: some Encodable) -> String {
        if let data = try? JSONEncoder().encode(value) { return String(decoding: data, as: UTF8.self) }
        return "[unserializable value]"
    }

    // MARK: Charts (DynamicChart.tsx shapes via Swift Charts)

    private var rawChart: some View {
        let xName = axes.xAxis
        let yNames = axes.yAxes
        let rows = result.rows
        return VStack(alignment: .leading, spacing: 8) {
            switch chartType {
            case .pie:
                Chart {
                    ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                        SectorMark(angle: .value(yNames[0], Self.number(row[yNames[0]]) ?? 0),
                                   innerRadius: .ratio(0.55), angularInset: 2)
                            .foregroundStyle(AnalyticsView.palette[index % AnalyticsView.palette.count])
                    }
                }
                .frame(height: 260)
                legend(rows.map { Self.text($0[xName]) })
            case .line:
                Chart {
                    // One series per y-axis, colored like the web's seriesLines (per axis, not
                    // row); series: keeps measures from being drawn as one connected line.
                    ForEach(Array(yNames.enumerated()), id: \.offset) { yAxisIndex, yAxis in
                        ForEach(rows.indices, id: \.self) { rowIndex in
                            if let value = Self.number(rows[rowIndex][yAxis]) {
                                LineMark(x: .value(xName, Self.text(rows[rowIndex][xName])),
                                         y: .value(yAxis, value),
                                         series: .value("Series", yAxis))
                                    .foregroundStyle(AnalyticsView.palette[yAxisIndex % AnalyticsView.palette.count])
                            }
                        }
                    }
                }
                .frame(height: 260)
                legend(yNames)
            case .area:
                Chart {
                    ForEach(Array(yNames.enumerated()), id: \.offset) { yAxisIndex, yAxis in
                        ForEach(rows.indices, id: \.self) { rowIndex in
                            if let value = Self.number(rows[rowIndex][yAxis]) {
                                AreaMark(x: .value(xName, Self.text(rows[rowIndex][xName])),
                                         y: .value(yAxis, value),
                                         series: .value("Series", yAxis),
                                         // Measures are independent (DynamicChart.tsx's areas have
                                         // no stackId); Swift Charts stacks areas by default.
                                         stacking: .unstacked)
                                    .foregroundStyle(AnalyticsView.palette[yAxisIndex % AnalyticsView.palette.count].opacity(0.28))
                            }
                        }
                    }
                }
                .frame(height: 260)
                legend(yNames)
            case .bar, .stackedBar:
                Chart {
                    ForEach(rows.indices, id: \.self) { rowIndex in
                        ForEach(yNames, id: \.self) { yAxis in
                            let mark = BarMark(x: .value(xName, Self.text(rows[rowIndex][xName])),
                                               y: .value(yAxis, Self.number(rows[rowIndex][yAxis]) ?? 0))
                                .foregroundStyle(by: .value("Series", yAxis))
                            // The web groups measures side-by-side for "bar" and stacks them only
                            // for "stacked_bar" (DynamicChart.tsx stackId).
                            if chartType == .bar {
                                mark.position(by: .value("Series", yAxis))
                            } else {
                                mark
                            }
                        }
                    }
                }
                .chartForegroundStyleScale(domain: yNames, range: AnalyticsView.palette)
                // foregroundStyle(by:) renders a default legend that would duplicate the custom one.
                .chartLegend(.hidden)
                .frame(height: 260)
                legend(yNames)
            case .table:
                EmptyView()
            }
        }
    }

    private func legend(_ labels: [String]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), alignment: .leading)], alignment: .leading, spacing: 4) {
            ForEach(Array(labels.enumerated()), id: \.offset) { index, label in
                HStack(spacing: 6) {
                    Circle()
                        .fill(AnalyticsView.palette[index % AnalyticsView.palette.count])
                        .frame(width: 8, height: 8)
                    Text(label)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .lineLimit(1)
                }
            }
        }
    }

    /// normalizeChartRows (DynamicChart.tsx): DuckDB returns numeric-looking values as strings, so
    /// y-axis values normalize to numbers (nulls stay gaps); other values render as text.
    private static func number(_ value: JSONValue?) -> Double? {
        switch value {
        case .some(.number(let n)): n.isFinite ? n : nil
        case .some(.string(let s)): Double(s).flatMap { $0.isFinite ? $0 : nil }
        default: nil
        }
    }

    private static func text(_ value: JSONValue?) -> String {
        switch value {
        case .none, .some(.null): ""
        case .some(.string(let s)): s
        case .some(.number(let n)): String(n)
        case .some(.bool(let b)): String(b)
        case .some(.array(let a)): Self.jsonText(a)
        case .some(.object(let o)): Self.jsonText(o)
        }
    }
}
