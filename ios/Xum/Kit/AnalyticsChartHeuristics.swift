import Foundation

/// The visualization choices the analytics_query schema exposes (types.ts ChartType); a persisted
/// unknown value normalizes to nil, like SavedQueryPanel's VALID_CHART_TYPES gate.
enum AnalyticsChartType: String, CaseIterable, Sendable {
    case table, bar, line, area, pie
    case stackedBar = "stacked_bar"
}

/// Port of chartHeuristics.ts: a raw query result's chart is inferred from its column types when
/// no explicit visualization exists. The rules, priority and fallbacks match the web exactly so
/// both surfaces label the same result the same way.
nonisolated enum AnalyticsChartHeuristics {
    private static let numericPattern = try! NSRegularExpression(
        pattern: #"\b(int|integer|smallint|tinyint|bigint|double|float|decimal|numeric|real|hugeint)\b"#,
        options: .caseInsensitive)

    static func isNumericType(_ type: String) -> Bool {
        let range = NSRange(type.startIndex..., in: type)
        return numericPattern.firstMatch(in: type, options: [], range: range) != nil
    }

    static func isDateType(_ type: String) -> Bool {
        type.range(of: "date", options: .caseInsensitive) != nil
            || type.range(of: "timestamp", options: .caseInsensitive) != nil
    }

    /// Heuristic priority (chartHeuristics.ts): date + numeric -> line, one category with many
    /// measures -> stacked_bar, one category with one measure -> pie (small) or bar (large),
    /// otherwise table; a single row or a single column is always a table.
    static func inferChartType(_ columns: [RawQueryColumn], _ rows: [[String: JSONValue]]) -> AnalyticsChartType {
        if rows.count <= 1 || columns.count < 2 { return .table }

        let dateColumn = columns.first(where: { isDateType($0.type) })
        let numericColumns = columns.filter { isNumericType($0.type) }
        let categoricalColumns = columns.filter { !isNumericType($0.type) && !isDateType($0.type) }

        if dateColumn != nil && !numericColumns.isEmpty { return .line }
        if categoricalColumns.count == 1 && numericColumns.count > 1 { return .stackedBar }
        if categoricalColumns.count == 1 && numericColumns.count == 1 {
            return rows.count <= 10 ? .pie : .bar
        }
        return .table
    }

    struct Axes: Equatable, Sendable {
        var xAxis: String
        var yAxes: [String]
    }

    /// X axis: a valid explicit hint wins, else the first non-numeric column, else the first
    /// column, else empty. Y axes: the valid explicit numeric hints, else the inferred numeric
    /// columns, else the first numeric column — each always excluding the X axis.
    static func inferAxes(_ columns: [RawQueryColumn],
                          explicitX: String? = nil,
                          explicitY: [String]? = nil) -> Axes {
        let allColumnNames = Set(columns.map(\.name))
        let numericColumns = columns.filter { isNumericType($0.type) }.map(\.name)
        let numericColumnNames = Set(numericColumns)

        let xAxis = (explicitX.flatMap { allColumnNames.contains($0) ? $0 : nil })
            ?? columns.first(where: { !isNumericType($0.type) })?.name
            ?? columns.first?.name
            ?? ""

        let explicitNumericYAxes = (explicitY ?? [])
            .filter { numericColumnNames.contains($0) && $0 != xAxis }
        let inferredNumericYAxes = numericColumns.filter { $0 != xAxis }

        let yAxes: [String]
        if !explicitNumericYAxes.isEmpty {
            yAxes = explicitNumericYAxes
        } else if !inferredNumericYAxes.isEmpty {
            yAxes = inferredNumericYAxes
        } else if !numericColumns.isEmpty {
            yAxes = [numericColumns[0]]
        } else {
            yAxes = []
        }
        return Axes(xAxis: xAxis, yAxes: yAxes)
    }

    /// normalizeChartType (SavedQueryPanel.tsx): an invalid persisted chart type drops to nil.
    static func normalizeChartType(_ value: String?) -> AnalyticsChartType? {
        value.flatMap(AnalyticsChartType.init(rawValue:))
    }
}
