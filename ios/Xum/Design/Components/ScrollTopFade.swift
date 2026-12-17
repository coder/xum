import SwiftUI

extension View {
    /// Fades scrolled content out under the navigation bar and status bar. On the near-black
    /// background the system's soft scroll edge effect leaves rows legible behind the floating
    /// glass buttons. Apply it to the scroll view; it shows only once content scrolls under the
    /// bar, so an expanded large title is never dimmed.
    func scrollTopFade(_ color: Color = XumColor.surfacePrimary) -> some View {
        modifier(ScrollTopFade(color: color))
    }

    /// The same fade over a scroll view SwiftUI cannot observe (a UIKit one), which reports
    /// whether its content is scrolled under the bar.
    func scrollTopFade(isScrolled: Bool, _ color: Color = XumColor.surfacePrimary) -> some View {
        overlay(alignment: .top) { TopFade(color: color, isScrolled: isScrolled, solidBar: true) }
    }
}

private struct ScrollTopFade: ViewModifier {
    let color: Color
    @State private var isScrolled = false

    func body(content: Content) -> some View {
        content
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.contentInsets.top > 1
            } action: { _, scrolled in
                isScrolled = scrolled
            }
            .overlay(alignment: .top) { TopFade(color: color, isScrolled: isScrolled) }
    }
}

private struct TopFade: View {
    let color: Color
    let isScrolled: Bool
    var solidBar = false

    var body: some View {
        GeometryReader { proxy in
            let safeTop = proxy.safeAreaInsets.top
            let height = safeTop + (solidBar ? XumMetrics.space12 : 0)
            LinearGradient(
                stops: [
                    .init(color: color, location: 0),
                    .init(color: color, location: solidBar ? XumMetrics.chatBarSolidStop(bar: safeTop) : 0.55),
                    .init(color: color.opacity(0), location: 1),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: height)
            .frame(maxHeight: .infinity, alignment: .top)
            .ignoresSafeArea(edges: .top)
        }
        .opacity(isScrolled ? 1 : 0)
        .animation(solidBar ? nil : .easeOut(duration: 0.15), value: isScrolled)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
