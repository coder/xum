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

    private static let maxCellWidth: CGFloat = 280

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .topLeading, horizontalSpacing: 1, verticalSpacing: 1) {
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
    }

    private func row(_ cells: [String], tint: Double, header: Bool) -> some View {
        GridRow {
            ForEach(cells.indices, id: \.self) { c in
                let alignment = table.alignments[c]
                MarkdownInline(text: cells[c])
                    .fontWeight(header ? .semibold : nil)
                    .multilineTextAlignment(alignment.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .cappedWidth(Self.maxCellWidth)
                    .padding(.vertical, 6)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment.frame)
                    .background(XumColor.contentPrimary.opacity(tint))
                    .background(XumColor.surfacePrimary)
            }
        }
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
