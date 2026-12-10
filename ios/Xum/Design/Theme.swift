import SwiftUI

/// The desktop app's wordmark (`scripts/generate-icons.ts` writes the asset). `size` is the
/// matching font size: the SVG's lowercase x-height is about 0.41 of its height.
struct Wordmark: View {
    var size: CGFloat = 20
    var body: some View {
        Image("Wordmark")
            .resizable()
            .scaledToFit()
            .frame(height: size * 1.3)
            .accessibilityLabel("Xum")
    }
}

/// A composer-style chip around any label; `selected` fills it like a toggle that is on.
struct Chip<Label: View>: View {
    var selected = false
    @ViewBuilder var label: Label
    var body: some View {
        label.composerChip(isOn: selected)
    }
}

extension View {
    /// Liquid Glass for floating chrome; content stays opaque.
    func glassCapsule() -> some View { glassEffect(.regular.interactive(), in: .capsule) }
    func glassCircle() -> some View { glassEffect(.regular.interactive(), in: .circle) }
    func glassRect(_ radius: CGFloat) -> some View { glassEffect(.regular, in: .rect(cornerRadius: radius)) }
}
