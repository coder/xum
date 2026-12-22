import SwiftUI

private struct StrayTapBounds: PreferenceKey {
    static let defaultValue: Anchor<CGRect>? = nil
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = value ?? nextValue() }
}

extension View {
    /// The view whose surroundings the enclosing `strayTapShield` covers.
    func strayTapEdge() -> some View {
        anchorPreference(key: StrayTapBounds.self, value: .bounds) { $0 }
    }

    /// Content scrolls behind the composer, whose glass takes no touches (a Menu would lift it along),
    /// so a tap that missed a control opened the row behind it. The shield swallows those taps from one
    /// gap above the marked view down to the screen's edge. It lies behind the whole bottom stack, so
    /// the chips keep their enlarged targets, and rows beside the chips stay tappable.
    /// `bottomInset`: the room under this stack that content still shows through.
    func strayTapShield(bottomInset: CGFloat) -> some View {
        backgroundPreferenceValue(StrayTapBounds.self) { bounds in
            GeometryReader { geometry in
                if let bounds {
                    let top = geometry[bounds].minY - ComposerBottomPadding.gap
                    Color.clear
                        .contentShape(Rectangle())
                        .onTapGesture {}
                        .frame(height: max(0, geometry.size.height + bottomInset - top))
                        .offset(y: top)
                        .accessibilityHidden(true)
                }
            }
        }
    }
}
