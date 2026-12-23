import Foundation
import Testing
@testable import Xum

/// The chart heuristics' test cases ported from chartHeuristics.test.ts, with the same inputs and
/// expectations: a raw result's chart type and axes follow the web's rules exactly.
struct AnalyticsChartHeuristicsTests {
    private func column(_ name: String, _ type: String) -> RawQueryColumn {
        RawQueryColumn(name: name, type: type)
    }

    private func row(_ values: [String: JSONValue]) -> [String: JSONValue] { values }

    // MARK: isNumericType

    @Test func matchesCommonNumericSQLTypes() {
        #expect(AnalyticsChartHeuristics.isNumericType("INTEGER"))
        #expect(AnalyticsChartHeuristics.isNumericType("DOUBLE"))
        #expect(AnalyticsChartHeuristics.isNumericType("DECIMAL(10,2)"))
    }

    @Test func rejectsNonNumericSQLTypes() {
        #expect(!AnalyticsChartHeuristics.isNumericType("VARCHAR"))
        #expect(!AnalyticsChartHeuristics.isNumericType("DATE"))
        #expect(!AnalyticsChartHeuristics.isNumericType("INTERVAL"))
    }

    // MARK: isDateType

    @Test func matchesDateISHSQLTypes() {
        #expect(AnalyticsChartHeuristics.isDateType("DATE"))
        #expect(AnalyticsChartHeuristics.isDateType("TIMESTAMP"))
    }

    @Test func rejectsNonDateSQLTypes() {
        #expect(!AnalyticsChartHeuristics.isDateType("DOUBLE"))
        #expect(!AnalyticsChartHeuristics.isDateType("VARCHAR"))
    }

    // MARK: inferChartType

    @Test func returnsTableForEmptyRows() {
        let columns = [column("model", "VARCHAR"), column("total_cost_usd", "DOUBLE")]
        #expect(AnalyticsChartHeuristics.inferChartType(columns, []) == .table)
    }

    @Test func returnsTableForASingleRow() {
        let columns = [column("model", "VARCHAR"), column("total_cost_usd", "DOUBLE")]
        #expect(AnalyticsChartHeuristics.inferChartType(
            columns, [row(["model": .string("gpt-5"), "total_cost_usd": .number(1.23)])]) == .table)
    }

    @Test func returnsLineForDatePlusNumericColumns() {
        let columns = [column("date", "DATE"), column("total_cost_usd", "DOUBLE")]
        let rows = [
            row(["date": .string("2026-02-01"), "total_cost_usd": .number(1.2)]),
            row(["date": .string("2026-02-02"), "total_cost_usd": .number(1.5)]),
        ]
        #expect(AnalyticsChartHeuristics.inferChartType(columns, rows) == .line)
    }

    @Test func returnsPieForCategoricalPlusNumericWithSmallRowCount() {
        let columns = [column("model", "VARCHAR"), column("total_cost_usd", "DOUBLE")]
        let rows = [
            row(["model": .string("a"), "total_cost_usd": .number(1)]),
            row(["model": .string("b"), "total_cost_usd": .number(2)]),
        ]
        #expect(AnalyticsChartHeuristics.inferChartType(columns, rows) == .pie)
    }

    @Test func returnsBarForCategoricalPlusNumericWithLargeRowCount() {
        let columns = [column("model", "VARCHAR"), column("total_cost_usd", "DOUBLE")]
        let rows = (1...11).map { index in
            row(["model": .string("model-\(index)"), "total_cost_usd": .number(Double(index))])
        }
        #expect(AnalyticsChartHeuristics.inferChartType(columns, rows) == .bar)
    }

    @Test func returnsStackedBarForCategoricalPlusMultipleNumericColumns() {
        let columns = [column("model", "VARCHAR"), column("input_tokens", "INTEGER"),
                       column("output_tokens", "INTEGER")]
        let rows = [
            row(["model": .string("a"), "input_tokens": .number(100), "output_tokens": .number(30)]),
            row(["model": .string("b"), "input_tokens": .number(120), "output_tokens": .number(40)]),
        ]
        #expect(AnalyticsChartHeuristics.inferChartType(columns, rows) == .stackedBar)
    }

    @Test func returnsTableForSingleColumnResultSets() {
        #expect(AnalyticsChartHeuristics.inferChartType(
            [column("total_tokens", "INTEGER")],
            [row(["total_tokens": .number(100)]), row(["total_tokens": .number(120)])]) == .table)
    }

    // MARK: inferAxes

    @Test func usesExplicitAxesWhenProvidedAndValid() {
        let columns = [column("bucket", "DATE"), column("input_tokens", "INTEGER"),
                       column("output_tokens", "INTEGER")]
        #expect(AnalyticsChartHeuristics.inferAxes(columns, explicitX: "bucket", explicitY: ["output_tokens"])
            == AnalyticsChartHeuristics.Axes(xAxis: "bucket", yAxes: ["output_tokens"]))
    }

    @Test func fallsBackToInferredNumericYAxesWhenExplicitYAxisHintsAreNonNumeric() {
        let columns = [column("bucket", "DATE"), column("model", "VARCHAR"),
                       column("total_cost_usd", "DOUBLE")]
        #expect(AnalyticsChartHeuristics.inferAxes(columns, explicitX: "bucket", explicitY: ["model"])
            == AnalyticsChartHeuristics.Axes(xAxis: "bucket", yAxes: ["total_cost_usd"]))
    }

    @Test func infersNonNumericXAxisAndNumericYAxes() {
        let columns = [column("model", "VARCHAR"), column("input_tokens", "INTEGER"),
                       column("output_tokens", "INTEGER")]
        #expect(AnalyticsChartHeuristics.inferAxes(columns)
            == AnalyticsChartHeuristics.Axes(xAxis: "model", yAxes: ["input_tokens", "output_tokens"]))
    }

    @Test func fallsBackToFirstColumnForXAxisWhenAllColumnsAreNumeric() {
        let columns = [column("total_tokens", "INTEGER"), column("cached_tokens", "INTEGER")]
        #expect(AnalyticsChartHeuristics.inferAxes(columns)
            == AnalyticsChartHeuristics.Axes(xAxis: "total_tokens", yAxes: ["cached_tokens"]))
    }

    // MARK: normalizeChartType

    @Test func normalizeChartTypeAcceptsTheWebChoicesAndRejectsOthers() {
        #expect(AnalyticsChartHeuristics.normalizeChartType("table") == .table)
        #expect(AnalyticsChartHeuristics.normalizeChartType("stacked_bar") == .stackedBar)
        #expect(AnalyticsChartHeuristics.normalizeChartType(nil) == nil)
        #expect(AnalyticsChartHeuristics.normalizeChartType("waterfall") == nil)
    }
}
