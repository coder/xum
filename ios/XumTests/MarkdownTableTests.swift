import SwiftUI
import Testing
import UIKit
@testable import Xum

struct MarkdownTableTests {
    private func tables(_ text: String) -> [MarkdownTable] {
        MarkdownProseSegment.split(text).compactMap { if case .table(let t) = $0 { t } else { nil } }
    }

    @Test func readsHeaderRowsAndAlignment() {
        let segments = MarkdownProseSegment.split("""
        PRs so far:
        | PRs | Chat | Status |
        |:---|:--:|---:|
        | #12 | **Fix** | `open` |
        | #13 | [link](https://x.dev) | merged |
        After.
        """)
        guard segments.count == 2, case .text("PRs so far:") = segments[0], case .table(let t) = segments[1] else {
            Issue.record("segments: \(segments)")
            return
        }
        #expect(t.header == ["PRs", "Chat", "Status"])
        #expect(t.alignments == [.leading, .center, .trailing])
        // GFM keeps a pipe-less line under a table as a row, not as a paragraph.
        #expect(t.rows == [["#12", "**Fix**", "`open`"], ["#13", "[link](https://x.dev)", "merged"], ["After.", "", ""]])
    }

    @Test func rowsAreSizedForTheirColumnWidth() {
        // A cell wraps its text into 10pt lines; a wider column gives it fewer lines.
        let natural: [CGFloat] = [100, 40, 60, 80]
        let length: [CGFloat] = [100, 200, 60, 300]
        let m = MarkdownTableMetrics(cells: 4, columns: 2, width: { natural[$0] }, height: { (length[$0] / $1).rounded(.up) * 10 })
        #expect(m.columnWidths == [100, 80])
        #expect(m.rowHeights == [30, 40])
        #expect(m.size(spacing: 1) == CGSize(width: 181, height: 71))
    }

    @Test func aBlockStartEndsTheTable() {
        let segments = MarkdownProseSegment.split("a | b\n--|--\n1 | 2\n- item")
        #expect(segments == [.table(MarkdownTable(alignments: [.leading, .leading], header: ["a", "b"], rows: [["1", "2"]])), .text("- item")])
    }

    @Test func escapedPipesStayInTheCell() {
        let t = tables("| expr | means |\n|---|---|\n| `a \\| b` | a or b \\* |")
        #expect(t.first?.rows == [["`a | b`", "a or b \\*"]])
    }

    @Test func rowsArePaddedOrCutToTheHeader() {
        let t = tables("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |")
        #expect(t.first?.rows == [["1", ""], ["1", "2"]])
    }

    @Test func linesWithPipesButNoDelimiterRowStayText() {
        let text = "Use a | b to pipe.\nThen run it | again.\n| --- | --- | --- |"
        #expect(MarkdownProseSegment.split(text) == [.text(text)])
        #expect(tables("x | y\nnot a delimiter") == [])
    }

    @Test func aStreamingTableRendersEachArrivingRow() {
        let full = "| PRs | Status |\n|---|---|\n| #12 | open |\n| #13 | mer"
        // The header alone is still text: the delimiter row decides it is a table.
        #expect(tables("| PRs | Status |") == [])
        // A partial delimiter row already counts, so the header does not flash as raw pipes.
        #expect(tables("| PRs | Status |\n|---|:").first?.header == ["PRs", "Status"])
        #expect(tables("| PRs | Status |\n|:-").first?.alignments == [.leading, .leading])
        // A partial delimiter row that is not the last line is not one.
        #expect(tables("| PRs | Status |\n|---|:\n| #12 | open |") == [])
        #expect(tables(full).first?.rows == [["#12", "open"], ["#13", "mer"]])
        #expect(tables("| PRs | Status |\n|---|---|\n| #1").first?.rows == [["#1", ""]])
    }
}

/// IPAD-09: on regular width a narrow table stretches across its column instead of hugging the
/// left; a wider one still scrolls, and compact keeps the natural width.
@MainActor
struct MarkdownTableViewLayoutTests {
    private let table = MarkdownTable(
        alignments: [.leading, .leading], header: ["PRs", "Status"], rows: [["#12", "open"], ["#13", "merged"]])

    private func hostedContentWidth(table: MarkdownTable, in width: CGFloat,
                                    sizeClass: UserInterfaceSizeClass) async throws -> CGFloat {
        let view = MarkdownTableView(table: table)
            .environment(\.horizontalSizeClass, sizeClass)
            .frame(width: width)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 300)
        let host = UIHostingController(rootView: view)
        host.safeAreaRegions = []
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        await Task.yield()
        host.view.layoutIfNeeded()
        func scrollView(in view: UIView) -> UIScrollView? {
            if let scrollView = view as? UIScrollView { return scrollView }
            return view.subviews.lazy.compactMap(scrollView).first
        }
        return try #require(scrollView(in: host.view)).contentSize.width
    }

    @Test func aNarrowTableFillsARegularColumn() async throws {
        let width = try await hostedContentWidth(table: table, in: XumMetrics.readableWidth, sizeClass: .regular)
        #expect(width >= XumMetrics.readableWidth,
                "the grid is \(width) pt wide in a \(XumMetrics.readableWidth) pt column")
        #expect(width <= XumMetrics.readableWidth + 4, "the grid overshoots the column: \(width)")
    }

    @Test func aNarrowTableKeepsItsNaturalWidthOnCompact() async throws {
        let width = try await hostedContentWidth(table: table, in: 466, sizeClass: .compact)
        #expect(width < 466, "the grid is \(width) pt wide on compact, expected its natural width")
    }

    @Test func aWideTableStillScrolls() async throws {
        let wide = MarkdownTable(
            alignments: [.leading, .leading],
            header: ["Name", "Meaning"],
            rows: [["\(String(repeating: "verylongidentifier.", count: 40))x", String(repeating: "word ", count: 120)]])
        let width = try await hostedContentWidth(table: wide, in: XumMetrics.readableWidth, sizeClass: .regular)
        #expect(width > XumMetrics.readableWidth, "the grid is \(width) pt wide, expected a scrollable overflow")
    }
}
