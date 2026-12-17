import SwiftUI

/// The dotted tree lines left of a row under a root: one column per level, the last one with an
/// elbow into the row's mark (the web sidebar's connector rails).
struct TreeLines: View {
    let row: WorkspaceTreeRow
    /// How far the lines reach past the row's content into its list insets, to meet the next row.
    var bleed: CGFloat = 10

    /// A level's width; its line sits under the parent's mark center.
    static let column: CGFloat = 24
    static let lineX: CGFloat = XumMetrics.statusGlyph / 2

    var body: some View {
        Canvas { ctx, size in
            let style = StrokeStyle(lineWidth: 1, dash: [2, 3])
            let color = GraphicsContext.Shading.color(XumColor.contentSecondary.opacity(0.6))
            let mid = size.height / 2
            for (level, runs) in row.continuing.enumerated() where runs {
                let x = CGFloat(level) * Self.column + Self.lineX
                var p = Path()
                p.move(to: CGPoint(x: x, y: 0))
                p.addLine(to: CGPoint(x: x, y: size.height))
                ctx.stroke(p, with: color, style: style)
            }
            let x = CGFloat(row.depth - 1) * Self.column + Self.lineX
            var p = Path()
            p.move(to: CGPoint(x: x, y: 0))
            p.addLine(to: CGPoint(x: x, y: row.isLast ? mid : size.height))
            p.move(to: CGPoint(x: x, y: mid))
            p.addLine(to: CGPoint(x: CGFloat(row.depth) * Self.column, y: mid))
            ctx.stroke(p, with: color, style: style)
        }
        .frame(width: CGFloat(row.depth) * Self.column)
        .padding(.vertical, -bleed)
        .accessibilityHidden(true)
    }
}

/// The expand button of a row with children (Coder iOS ChatRowView).
struct DisclosureChevron: View {
    let expanded: Bool
    let action: () -> Void
    /// Drawn inside the sidebar row's trailing column (IPAD-04): about 18 pt tall so the second
    /// line never grows the row, keeping the 44 pt hit through the outset shape. The phone keeps
    /// the full 24 x 44 slot after the trailing column.
    var inline = false

    var body: some View {
        Button {
            withAnimation(.easeInOut(duration: 0.2)) { action() }
        } label: {
            let glyph = Image(systemName: "chevron.right")
                .font(.system(size: 13, weight: .semibold))
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .foregroundStyle(XumColor.contentSecondary)
            if inline {
                glyph
                    .frame(width: XumMetrics.space16, height: XumMetrics.sidebarChevronHeight)
                    .contentShape(ComposerHitShape(outset: 0))
            } else {
                glyph
                    .frame(width: 24, height: XumMetrics.touchTarget)
                    .contentShape(Rectangle())
            }
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(expanded ? "Collapse" : "Expand")
    }
}

/// A best-of group or a workflow run under its parent (TaskGroupListItem.tsx): tapping it
/// expands or collapses its tasks.
struct TaskGroupRow: View {
    let group: WorkspaceTaskGroup
    let row: WorkspaceTreeRow
    let sidebar: Bool
    let endsTree: Bool
    let isExpanded: Bool?
    let toggle: () -> Void

    private var mark: StatusAppearance {
        if group.isRunning { return StatusAppearance(label: "Running", glyph: .spinner, color: XumColor.contentLink) }
        if group.isInterrupted { return .error }
        return StatusAppearance(label: "Idle", glyph: .symbol(group.kind == .workflow ? "flowchart" : "square.stack"),
                                color: XumColor.contentSecondary)
    }

    var body: some View {
        Button { withAnimation(.easeInOut(duration: 0.2)) { toggle() } } label: {
            HStack(spacing: 2) {
                TreeLines(row: row, bleed: sidebar ? 0 : 10)
                HStack(spacing: XumMetrics.space8) {
                    StatusGlyph(appearance: mark, size: 16)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(group.header)
                            .textStyle(.rowTitle)
                            .foregroundStyle(XumColor.contentPrimary)
                            .lineLimit(1)
                        Text(group.statusLine)
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    if group.kind == .bestOf {
                        Text("\(group.completedCount)/\(group.totalCount)")
                            .textStyle(.caption)
                            .foregroundStyle(XumColor.contentSecondary)
                            .monospacedDigit()
                    }
                    if let isExpanded {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .semibold))
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                            .foregroundStyle(XumColor.contentSecondary)
                            .frame(width: 24)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(group.header), \(group.statusLine)")
        .accessibilityHint(isExpanded == nil ? "" : isExpanded == true ? "Collapse task group" : "Expand task group")
        .modifier(WorkspaceRow.Chrome(sidebar: sidebar, selected: false, minHeight: 48))
        .modifier(TreeSeparator(inTree: true, hasChildren: false, endsTree: endsTree))
    }
}

/// Separators would cut the tree lines: a root with its tree open and the rows inside it draw
/// none, and the tree's last row draws the one under the whole tree.
struct TreeSeparator: ViewModifier {
    let inTree: Bool
    let hasChildren: Bool
    let endsTree: Bool

    func body(content: Content) -> some View {
        if inTree {
            content
                .listRowSeparator(.hidden, edges: .top)
                .listRowSeparator(endsTree ? .automatic : .hidden, edges: .bottom)
        } else if hasChildren {
            content.listRowSeparator(.hidden, edges: .bottom)
        } else {
            content
        }
    }
}
