import Foundation
import Testing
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
