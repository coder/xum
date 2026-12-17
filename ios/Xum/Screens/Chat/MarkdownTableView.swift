import SwiftUI

/// Prose with its GFM tables drawn as tables; text between them renders as before.
struct MarkdownProse: View {
    let text: String

    var body: some View {
        let segments = MarkdownProseSegment.split(text)
        if case .text(let only)? = segments.first, segments.count == 1 {
            MarkdownBlocks(text: only)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(segments.indices, id: \.self) { i in
                    switch segments[i] {
                    case .text(let t): MarkdownBlocks(text: t)
                    case .table(let table): MarkdownTableView(table: table)
                    }
                }
            }
        }
    }
}

/// The web's markdown table: 1pt `border` lines around every cell, 6/12 cell padding, a
/// semibold header on a 5% tint and a 2% tint on even body rows. A table wider than the column
/// scrolls sideways instead of squashing its columns; a long cell wraps at `maxCellWidth`.
struct MarkdownTableView: View {
    let table: MarkdownTable
    /// Cells as plain text (CSV and JSON artifacts), as the web's DataTable escapes them.
    var plainCells = false

    private static let maxCellWidthCompact: CGFloat = 280

    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The width of the column the table sits in, measured on the outer frame, which always
    /// fills it: a regular-width grid stretches to this instead of hugging the left (IPAD-09).
    @State private var columnWidth: CGFloat = 0

    private var maxCellWidth: CGFloat {
        sizeClass == .regular ? XumMetrics.tableCellWidthRegular : Self.maxCellWidthCompact
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            TableGrid(columns: table.header.count, spacing: 1, minWidth: sizeClass == .regular ? columnWidth : 0) {
                row(table.header, tint: 0.05, header: true)
                ForEach(table.rows.indices, id: \.self) { r in
                    row(table.rows[r], tint: r % 2 == 1 ? 0.02 : 0, header: false)
                }
            }
            .padding(1)
            .background(XumColor.border)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { columnWidth = $0 }
    }

    private func row(_ cells: [String], tint: Double, header: Bool) -> some View {
        ForEach(cells.indices, id: \.self) { c in
                let alignment = table.alignments[c]
                Group { if plainCells { Text(verbatim: cells[c]) } else { MarkdownInline(text: cells[c]) } }
                    .fontWeight(header ? .semibold : nil)
                    .multilineTextAlignment(alignment.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .cappedWidth(maxCellWidth)
                    .padding(.vertical, 6)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment.frame)
                    .background(XumColor.contentPrimary.opacity(tint))
                    .background(XumColor.surfacePrimary)
        }
    }
}

/// Cells in row order, `columns` to a row. SwiftUI's `Grid` in a horizontal scroll view sized
/// some rows for a narrower column than it drew, so a wrapped cell's last line fell below the
/// table; here every cell is drawn at the width and height it was measured at.
private struct TableGrid: Layout {
    let columns: Int
    let spacing: CGFloat
    /// The readable column's width: a narrower grid stretches to it, the extra width spread
    /// across the columns; 0 keeps the natural width (compact does).
    var minWidth: CGFloat = 0

    func makeCache(subviews: Subviews) -> MarkdownTableMetrics { metrics(subviews) }
    func updateCache(_ cache: inout MarkdownTableMetrics, subviews: Subviews) { cache = metrics(subviews) }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout MarkdownTableMetrics) -> CGSize {
        var size = cache.size(spacing: spacing)
        size.width = max(size.width, minWidth)
        return size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout MarkdownTableMetrics) {
        // The natural widths stay the cells' wrap widths; the stretch adds an equal share of the
        // spare column width to every column, so no column's content is measured narrower than
        // it is placed (a wider proposal only wraps less).
        let extra = max(0, bounds.width - cache.size(spacing: spacing).width) / CGFloat(max(cache.columnWidths.count, 1))
        var y = bounds.minY
        for (r, height) in cache.rowHeights.enumerated() {
            var x = bounds.minX
            for (c, width) in cache.columnWidths.enumerated() {
                let i = r * columns + c
                guard i < subviews.count else { return }
                subviews[i].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: width + extra, height: height))
                x += width + extra + spacing
            }
            y += height + spacing
        }
    }

    private func metrics(_ subviews: Subviews) -> MarkdownTableMetrics {
        MarkdownTableMetrics(
            cells: subviews.count, columns: columns,
            width: { subviews[$0].sizeThatFits(.unspecified).width },
            height: { subviews[$0].sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }
        )
    }
}

private extension MarkdownTable.Alignment {
    var text: TextAlignment {
        switch self {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    var frame: Alignment {
        switch self {
        case .leading: .topLeading
        case .center: .top
        case .trailing: .topTrailing
        }
    }
}

/// Proposes at most `max` points of width to its child, so text in a horizontal scroll view
/// (which proposes unlimited width) wraps there instead of running on one line.
private struct CappedWidth: Layout {
    let max: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(capped(proposal)) ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: capped(proposal))
    }

    private func capped(_ p: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: Swift.min(p.width ?? max, max), height: p.height)
    }
}

private extension View {
    func cappedWidth(_ max: CGFloat) -> some View { CappedWidth(max: max) { self } }
}
