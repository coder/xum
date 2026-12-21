import SwiftUI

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
                RoundedRectangle(cornerRadius: size >= 30 ? XumMetrics.tileRadius : XumMetrics.tileSmallRadius, style: .continuous)
                    .fill(XumColor.surfaceTertiary)
            )
            .accessibilityHidden(true)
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
