import SwiftUI

extension View {
    /// On the iPhone Duo (iOS 27.1+) the system puts the status bar and toolbar items in a vertical bar on the
    /// trailing edge of both displays, which costs the app an 84 pt column and takes the navigation bar's
    /// title and buttons with it. Safari and the Coder app opt out, so the status sits at the top and the app
    /// keeps the full width.
    @ViewBuilder func horizontalStatusBar() -> some View {
        if #available(iOS 27.1, *) {
            toolbarVerticalBehavior(.disabled)
        } else {
            self
        }
    }
}

extension EnvironmentValues {
    /// The system shows this view's toolbar items in the Duo's vertical bar.
    var hasVerticalToolbar: Bool {
        if #available(iOS 27.1, *) { toolbarVerticalEdge != nil } else { false }
    }

    /// How wide the top bar over this view is for its items: from the view's leading edge to
    /// its trailing edge or to the system's status items, whichever comes first. `nil` until
    /// measured.
    @Entry var topBarRoom: CGFloat?
}

extension View {
    /// Measures `topBarRoom` for the bars of the views inside. With the horizontal status bar on
    /// the Duo's outer display the clock sits in the navigation bar's row, and a Live Activity
    /// (music playing) widens the status items from 200 to 253 pt. The chat toolbar folds its
    /// actions to fit the remaining space.
    func measuresTopBarRoom() -> some View { modifier(TopBarRoomReader()) }
}

struct TopBarRoomReader: ViewModifier {
    @State private var room: CGFloat?

    func body(content: Content) -> some View {
        content
            .environment(\.topBarRoom, room)
            .background { WindowMetricReader(metric: .topBarRoom) { room = $0 } }
    }
}

struct WindowMetricReader: UIViewRepresentable {
    enum Metric { case topBarRoom, height }
    let metric: Metric
    let onChange: (CGFloat) -> Void

    func makeUIView(context: Context) -> ReaderView {
        let view = ReaderView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: ReaderView, context: Context) {
        view.onChange = onChange
        view.metric = metric
    }

    final class ReaderView: UIView {
        var onChange: ((CGFloat) -> Void)?
        var metric: Metric = .height {
            didSet { if metric != oldValue { updateProbe() } }
        }
        private var probe: Probe?
        private var last: CGFloat?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            updateProbe()
        }

        private func updateProbe() {
            probe?.removeFromSuperview()
            probe = nil
            if #available(iOS 27.1, *), metric == .topBarRoom, let window {
                // The status items' change reaches the region's guide, not any bounds of ours,
                // so a view pinned to the guide relays out when the Live Activity comes or goes.
                let guide = window.layoutGuide(for: Self.region)
                let probe = Probe()
                self.probe = probe
                probe.isHidden = true
                probe.translatesAutoresizingMaskIntoConstraints = false
                probe.onLayout = { [weak self] in self?.report() }
                addSubview(probe)
                NSLayoutConstraint.activate([
                    probe.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
                    probe.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
                    probe.topAnchor.constraint(equalTo: guide.topAnchor),
                    probe.heightAnchor.constraint(equalToConstant: 1),
                ])
            }
            report()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            report()
        }

        @available(iOS 27.1, *)
        private static var region: UIView.LayoutRegion { .bar(onEdge: UIRectEdge.top, extent: 48) }

        func measurement() -> CGFloat? {
            guard let window else { return nil }
            if metric == .height { return window.bounds.height }
            let frame = convert(bounds, to: window)
            var bar = window.bounds
            if #available(iOS 27.1, *) { bar = bar.inset(by: window.edgeInsets(for: Self.region)) }
            return effectiveUserInterfaceLayoutDirection == .rightToLeft
                ? frame.maxX - max(bar.minX, frame.minX)
                : min(bar.maxX, frame.maxX) - frame.minX
        }

        private func report() {
            guard let onChange, let value = measurement(), value != last else { return }
            last = value
            DispatchQueue.main.async { onChange(value) }
        }
    }

    final class Probe: UIView {
        var onLayout: (() -> Void)?
        override func layoutSubviews() {
            super.layoutSubviews()
            onLayout?()
        }
    }
}
