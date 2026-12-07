import Foundation

/// A GFM pipe table: a header row, a delimiter row that sets each column's alignment, then body
/// rows. Every row has exactly one cell per column, as GFM pads short rows and drops extra cells.
struct MarkdownTable: Equatable, Sendable {
    enum Alignment: Equatable, Sendable { case leading, center, trailing }

    var alignments: [Alignment]
    var header: [String]
    var rows: [[String]]
}

/// Column widths and row heights for a table of wrapping cells: a column is as wide as its
/// widest cell, and a row as tall as its tallest cell once wrapped to its column's width, not to
/// the cell's own width, which a wider column makes taller than needed.
nonisolated struct MarkdownTableMetrics: Equatable, Sendable {
    var columnWidths: [CGFloat]
    var rowHeights: [CGFloat]

    /// `width(i)` is cell `i`'s natural width and `height(i, w)` its height at width `w`; cells
    /// come in row order, `columns` to a row.
    init(cells: Int, columns: Int, width: (Int) -> CGFloat, height: (Int, CGFloat) -> CGFloat) {
        let columns = max(columns, 1)
        let rows = (cells + columns - 1) / columns
        var widths = [CGFloat](repeating: 0, count: columns)
        for i in 0..<cells { widths[i % columns] = max(widths[i % columns], width(i)) }
        columnWidths = widths
        rowHeights = (0..<rows).map { r in
            (0..<columns).reduce(0) { tallest, c in
                let i = r * columns + c
                return i < cells ? max(tallest, height(i, widths[c])) : tallest
            }
        }
    }

    func size(spacing: CGFloat) -> CGSize {
        CGSize(
            width: columnWidths.reduce(0, +) + spacing * CGFloat(max(columnWidths.count - 1, 0)),
            height: rowHeights.reduce(0, +) + spacing * CGFloat(max(rowHeights.count - 1, 0))
        )
    }
}

/// A prose block cut around its tables. The splitter ends a prose block only at a blank line, and
/// a GFM table can start right after a paragraph line, so tables are found inside prose blocks.
enum MarkdownProseSegment: Equatable, Sendable {
    case text(String)
    case table(MarkdownTable)

    static func split(_ text: String) -> [MarkdownProseSegment] {
        guard text.contains("|") else { return [.text(text)] }
        let lines = text.components(separatedBy: "\n")
        var out: [MarkdownProseSegment] = []
        var pending: [String] = []
        func flushText() {
            if !pending.isEmpty { out.append(.text(pending.joined(separator: "\n"))) }
            pending = []
        }
        var i = 0
        while i < lines.count {
            let header = MarkdownTable.cells(lines[i])
            let isLast = i + 2 == lines.count
            guard i + 1 < lines.count, let header, !header.isEmpty,
                  let alignments = MarkdownTable.alignments(lines[i + 1], columns: header.count, isLastLine: isLast)
            else {
                pending.append(lines[i])
                i += 1
                continue
            }
            flushText()
            var rows: [[String]] = []
            i += 2
            while i < lines.count, !MarkdownTable.endsTable(lines[i]) {
                rows.append(MarkdownTable.fit(MarkdownTable.cells(lines[i]) ?? [Self.unescape(lines[i].trimmingCharacters(in: .whitespaces))], to: header.count))
                i += 1
            }
            out.append(.table(MarkdownTable(alignments: alignments, header: header, rows: rows)))
        }
        flushText()
        return out
    }

    fileprivate static func unescape(_ s: String) -> String { s.replacingOccurrences(of: "\\|", with: "|") }
}

extension MarkdownTable {
    /// The cells of a row line, split at pipes that are not escaped (`\|`), without the optional
    /// outer pipes; nil when the line has no unescaped pipe, so it cannot be a header.
    static func cells(_ line: String) -> [String]? {
        var cells: [String] = []
        var cell = ""
        var sawPipe = false
        var escaped = false
        for ch in line.trimmingCharacters(in: .whitespaces) {
            if escaped {
                // GFM removes the backslash only before a pipe; other escapes stay for inline markdown.
                cell.append(ch == "|" ? "|" : "\\\(ch)")
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                sawPipe = true
                cells.append(cell)
                cell = ""
            } else {
                cell.append(ch)
            }
        }
        if escaped { cell.append("\\") }
        guard sawPipe else { return nil }
        cells.append(cell)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { cells.removeFirst() }
        if trimmed.hasSuffix("|"), !trimmed.hasSuffix("\\|"), !cells.isEmpty { cells.removeLast() }
        return cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }

    /// The column alignments when `line` is a delimiter row (`| :-- | :-: | --: |`) for a header
    /// of `columns` cells. While a table streams in, the delimiter row can be the message's last,
    /// partial line (`| --- | -`); it already counts so the header does not flash as raw pipes.
    static func alignments(_ line: String, columns: Int, isLastLine: Bool) -> [Alignment]? {
        guard let cells = cells(line) ?? (isLastLine ? [line.trimmingCharacters(in: .whitespaces)] : nil),
              line.contains("-") else { return nil }
        let complete = cells.count == columns && cells.allSatisfy { $0.wholeMatch(of: /:?-+:?/) != nil }
        let partial = isLastLine && cells.count <= columns && cells.allSatisfy { $0.wholeMatch(of: /:?-*:?/) != nil }
        guard complete || partial else { return nil }
        return (0..<columns).map { k in
            guard k < cells.count else { return .leading }
            let c = cells[k]
            switch (c.hasPrefix(":"), c.hasSuffix(":") && c.count > 1) {
            case (true, true): return .center
            case (false, true): return .trailing
            default: return .leading
            }
        }
    }

    /// A line that starts another block (heading, quote, list item) ends the table, as in GFM.
    static func endsTable(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.isEmpty || t.wholeMatch(of: /(#{1,6}\s.*|>.*|[-*+]\s.*|\d+[.)]\s.*)/) != nil
    }

    static func fit(_ cells: [String], to columns: Int) -> [String] {
        cells.count >= columns ? Array(cells.prefix(columns)) : cells + Array(repeating: "", count: columns - cells.count)
    }
}
