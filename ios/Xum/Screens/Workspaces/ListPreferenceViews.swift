import SwiftUI

/// The flat list's project avatar (ProjectAvatar.tsx): the project's icon or first letter on a
/// tint of its color, with the row's status mark in the corner.
struct ProjectAvatar: View {
    @Environment(\.colorScheme) private var scheme
    let badge: ProjectBadge
    let mark: StatusAppearance
    /// Pinned chats keep their section calm: only attention states show there (AvatarStatusDot).
    var pinned = false

    var body: some View {
        let colors = ProjectColors.avatar(badge.color, mode: scheme == .dark ? .dark : .light)
        let fg = Color(hex: colors.foreground)
        RoundedRectangle(cornerRadius: 6, style: .continuous)
            .fill(Color(hex: colors.background))
            .frame(width: 26, height: 26)
            .overlay {
                if let symbol = Self.symbol(badge.icon) {
                    Image(systemName: symbol).font(.system(size: 13, weight: .semibold)).foregroundStyle(fg)
                } else {
                    Text(badge.monogram).font(.system(size: 13, weight: .bold)).foregroundStyle(fg)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if showsMark { corner.background(Circle().fill(XumColor.surfaceSecondary)).offset(x: 5, y: 5) }
            }
            .padding(.trailing, 2)
            .accessibilityHidden(true)
    }

    /// AvatarStatusDot: a running chat wears the web's glowing green pulse instead of the spinner.
    @ViewBuilder private var corner: some View {
        switch mark.glyph {
        case .spinner: PulseDot(color: XumColor.success, size: 10, glow: true).padding(2)
        case .pulse: PulseDot(color: mark.color, size: 10).padding(2)
        case .symbol: StatusGlyph(appearance: mark, size: 12).padding(1.5)
        }
    }

    /// An idle or chat mark would sit on every row and say nothing.
    private var showsMark: Bool {
        switch mark.label {
        case "Idle", "Chat": false
        case "Done": !pinned
        default: true
        }
    }

    /// PROJECT_ICONS (src/common/constants/projectIcons.ts) to SF Symbols; others show the letter.
    private static let symbols: [String: String] = [
        "code": "chevron.left.forwardslash.chevron.right", "terminal": "terminal", "braces": "curlybraces",
        "bug": "ladybug", "git-branch": "arrow.triangle.branch", "workflow": "point.3.connected.trianglepath.dotted",
        "database": "cylinder.split.1x2", "server": "server.rack", "cloud": "cloud", "globe": "globe", "cpu": "cpu",
        "shield": "shield", "brain": "brain", "sparkles": "sparkles", "flask-conical": "flask", "atom": "atom",
        "package": "shippingbox", "boxes": "square.stack.3d.up", "layers": "square.3.layers.3d", "puzzle": "puzzlepiece",
        "wrench": "wrench.adjustable", "hammer": "hammer", "book-open": "book", "file-text": "doc.text",
        "pen-tool": "pencil.tip", "image": "photo", "smartphone": "iphone", "music": "music.note", "zap": "bolt",
        "leaf": "leaf", "heart": "heart", "star": "star",
    ]

    static func symbol(_ icon: String?) -> String? {
        guard let name = icon.flatMap({ symbols[$0] }), UIImage(systemName: name) != nil else { return nil }
        return name
    }
}

/// An "Older than N days" header (ProjectSidebar renderTier): tapping it shows or hides the tier.
struct AgeTierRow: View {
    let header: AgeTierHeader
    let sidebar: Bool
    let toggle: () -> Void

    var body: some View {
        Button { withAnimation(.easeInOut(duration: 0.2)) { toggle() } } label: {
            HStack(spacing: XumMetrics.space8) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .rotationEffect(.degrees(header.open ? 90 : 0))
                Text("Older than \(header.tier.label)")
                    .textStyle(.callout)
                Text("(\(header.count))")
                    .textStyle(.callout)
                    .monospacedDigit()
                Spacer(minLength: 0)
            }
            .foregroundStyle(XumColor.contentSecondary)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(header.open ? "Collapse" : "Expand") chats older than \(header.tier.label), \(header.count)")
        .modifier(WorkspaceRow.Chrome(sidebar: sidebar, selected: false, minHeight: 44))
    }
}

extension Color {
    /// "#rrggbb" from `ProjectColors`.
    init(hex: String) {
        let rgb = ProjectColors.parse(hex) ?? (128, 128, 128)
        self.init(.sRGB, red: rgb.r / 255, green: rgb.g / 255, blue: rgb.b / 255)
    }
}
