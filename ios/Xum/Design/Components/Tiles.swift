import SwiftUI

/// The letter tile (`k-letter`, `k-tile`): a project or server without an icon.
struct LetterTile: View {
    let text: String
    let size: CGFloat

    init(_ name: String, size: CGFloat = XumMetrics.tileSize) {
        text = name.first.map { String($0).uppercased() } ?? "?"
        self.size = size
    }

    var body: some View {
        Text(verbatim: text)
            .font(XumTextStyle.rowTitle.font(size: size * 0.42))
            .foregroundStyle(XumColor.contentPrimary)
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: Self.radius(size), style: .continuous)
                    .fill(XumColor.surfaceTertiary)
            )
            .accessibilityHidden(true)
    }

    static func radius(_ size: CGFloat) -> CGFloat {
        size >= 30 ? XumMetrics.tileRadius : XumMetrics.tileSmallRadius
    }
}

/// A symbol on the letter tile's surface, for rows whose leading tile is an icon.
struct IconTile: View {
    let systemImage: String
    var size: CGFloat = XumMetrics.tileSize
    var color: Color = XumColor.contentPrimary

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: size * 0.44, weight: .medium))
            .foregroundStyle(color)
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: LetterTile.radius(size), style: .continuous)
                    .fill(XumColor.surfaceTertiary)
            )
            .accessibilityHidden(true)
    }
}

/// An avatar (`k-avatar`): initials on the avatar color.
struct AvatarView: View {
    let initials: String
    let size: CGFloat

    init(name: String, size: CGFloat = XumMetrics.avatarSize) {
        initials = Initials.from(name)
        self.size = size
    }

    var body: some View {
        Text(verbatim: initials)
            .font(XumTextStyle.rowTitle.font(size: size * 0.38))
            .foregroundStyle(XumColor.contentPrimary)
            .frame(width: size, height: size)
            .background(Circle().fill(XumColor.surfaceQuaternary))
            .accessibilityHidden(true)
    }
}

enum Initials {
    static func from(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "-" || $0 == "_" || $0 == "." })
        let letters = words.prefix(2).compactMap { $0.first }.map { String($0).uppercased() }
        return letters.isEmpty ? "?" : letters.joined()
    }
}

/// A status capsule label (`k-badge`).
struct CapsuleBadge: View {
    let text: String
    let color: Color

    init(_ text: String, color: Color = XumColor.contentSecondary) {
        self.text = text
        self.color = color
    }

    var body: some View {
        Text(text)
            .textStyle(.meta)
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().strokeBorder(XumColor.border))
    }
}

/// Uppercase monospaced section header (`k-label`), still a plain `Section` header.
struct SectionLabel: View {
    let text: String

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        Text(text)
            .textStyle(.label)
            .foregroundStyle(XumColor.contentSecondary)
    }
}

/// `+N -N` in the git colors; the signs carry the meaning as well as the color.
struct DiffStatText: View {
    let additions: Int
    let deletions: Int

    var body: some View {
        HStack(spacing: 4) {
            Text(verbatim: "+\(additions)").foregroundStyle(XumColor.gitAddedBright)
            Text(verbatim: "\u{2212}\(deletions)").foregroundStyle(XumColor.gitDeletedBright)
        }
        .textStyle(.meta)
        .monospacedDigit()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(additions) added, \(deletions) removed")
    }
}
