import SwiftUI

extension View {
    /// Fades the transcript out under the navigation bar and status bar. On the near-black
    /// background the system's soft scroll edge effect leaves rows legible behind the floating
    /// glass buttons. It always shows: UIKit can restore the transcript offset before SwiftUI
    /// observes its first scroll, and the title must be covered even on that first frame.
    func chatTopFade() -> some View {
        overlay(alignment: .top) { TopFade() }
    }
}

private struct TopFade: View {
    var body: some View {
        GeometryReader { proxy in
            let color = XumColor.surfacePrimary
            let safeTop = proxy.safeAreaInsets.top
            LinearGradient(
                stops: [
                    .init(color: color, location: 0),
                    .init(color: color, location: XumMetrics.chatBarSolidStop(bar: safeTop)),
                    .init(color: color.opacity(0), location: 1),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: safeTop + XumMetrics.space12)
            .frame(maxHeight: .infinity, alignment: .top)
            .ignoresSafeArea(edges: .top)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
