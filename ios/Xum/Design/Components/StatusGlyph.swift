import SwiftUI

/// Display treatment of a workspace's state, in the Coder chat status vocabulary
/// (`ChatsSidebar/tree/statusConfig.ts`): working in `content-link`, waiting in
/// `content-warning`, error in `content-destructive`, idle in `content-secondary`.
struct StatusAppearance: Equatable {
    enum Glyph: Equatable {
        case spinner
        /// The web sidebar's live dot, pulsing (`PulseDot`).
        case pulse
        case symbol(String)
    }

    var label: String
    var glyph: Glyph
    var color: Color

    static let working = StatusAppearance(label: "Working", glyph: .spinner, color: XumColor.contentLink)
    static let waiting = StatusAppearance(label: "Waiting on you", glyph: .symbol("pause"), color: XumColor.warning)
    static let error = StatusAppearance(label: "Error", glyph: .symbol("exclamationmark.triangle"), color: XumColor.destructive)
    static let done = StatusAppearance(label: "Done", glyph: .symbol("checkmark"), color: XumColor.success)
    static let idle = StatusAppearance(label: "Idle", glyph: .symbol("circle"), color: XumColor.contentSecondary)
    static let chat = StatusAppearance(label: "Idle", glyph: .symbol("bubble.left"), color: XumColor.contentSecondary)

    init(label: String, glyph: Glyph, color: Color) {
        self.label = label
        self.glyph = glyph
        self.color = color
    }

    init(streaming: Bool, attention: Attention?, todosDone: Bool, scratch: Bool) {
        if streaming {
            self = .working
        } else if let attention {
            self = attention.isWaiting ? .waiting : .error
        } else if todosDone {
            self = .done
        } else {
            self = scratch ? .chat : .idle
        }
    }
}

/// The leading glyph of a row. Its accessibility label is the status label.
struct StatusGlyph: View {
    let appearance: StatusAppearance
    var size: CGFloat = XumMetrics.statusGlyph

    var body: some View {
        Group {
            switch appearance.glyph {
            case .spinner: WorkingSpinner(color: appearance.color, size: size)
            case .pulse: PulseDot(color: appearance.color, size: size / 2)
            case .symbol(let name):
                Image(systemName: name)
                    .font(.system(size: size * 0.8, weight: .regular))
                    .foregroundStyle(appearance.color)
            }
        }
        .frame(width: size, height: size)
        .accessibilityElement()
        .accessibilityLabel(appearance.label)
    }
}

/// The working indicator: the web's Loader2 glyph, a 288 degree arc with a round cap, turning
/// once a second. With Reduce Motion it stays still.
struct WorkingSpinner: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var color: Color = XumColor.contentLink
    var size: CGFloat = XumMetrics.statusGlyph

    var body: some View {
        SpinnerArc(color: color, lineWidth: max(1.5, size * 2 / 24), inset: size * 3 / 24, spinning: !reduceMotion)
            .frame(width: size, height: size)
    }
}

/// The arc as a layer turned by Core Animation. A SwiftUI repeating rotation was driven by view
/// state, so every list reload that reused the row's cell (onDisappear/onAppear) restarted it,
/// and the restarts stacked: the glyph sped up and slowed down within each turn. A layer
/// animation is independent of SwiftUI's updates, and its phase comes from the media clock, so
/// re-adding it (a new window, a return from the background) continues the same turn and every
/// spinner on screen turns together.
private struct SpinnerArc: UIViewRepresentable {
    let color: Color
    let lineWidth: CGFloat
    let inset: CGFloat
    let spinning: Bool

    func makeUIView(context: Context) -> SpinnerArcView { SpinnerArcView() }

    func updateUIView(_ view: SpinnerArcView, context: Context) {
        view.configure(color: UIColor(color), lineWidth: lineWidth, inset: inset, spinning: spinning)
    }
}

final class SpinnerArcView: UIView {
    private let arc = CAShapeLayer()
    private var color = UIColor.clear
    private var inset: CGFloat = 0
    private var spinning = false
    private static let turnKey = "turn"

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        arc.fillColor = nil
        arc.lineCap = .round
        arc.strokeEnd = 0.8
        layer.addSublayer(arc)
        registerForTraitChanges(UITraitCollection.systemTraitsAffectingColorAppearance + [XumPaletteTrait.self]) { (view: SpinnerArcView, _: UITraitCollection) in
            view.applyColor()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(resume), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func configure(color: UIColor, lineWidth: CGFloat, inset: CGFloat, spinning: Bool) {
        self.color = color
        arc.lineWidth = lineWidth
        if inset != self.inset { self.inset = inset; setNeedsLayout() }
        applyColor()
        if spinning != self.spinning { self.spinning = spinning; resume() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arc.frame = bounds
        let rect = bounds.insetBy(dx: inset, dy: inset)
        // Starts at 3 o'clock and runs clockwise, as SwiftUI's trimmed Circle.
        arc.path = UIBezierPath(arcCenter: CGPoint(x: rect.midX, y: rect.midY), radius: max(0, rect.width / 2),
                                startAngle: 0, endAngle: 2 * .pi, clockwise: true).cgPath
        CATransaction.commit()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        resume()
    }

    private func applyColor() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arc.strokeColor = color.resolvedColor(with: traitCollection).cgColor
        CATransaction.commit()
    }

    @objc private func resume() {
        arc.removeAnimation(forKey: Self.turnKey)
        guard spinning, window != nil else { return }
        let turn = CABasicAnimation(keyPath: "transform.rotation.z")
        turn.fromValue = 0
        turn.toValue = 2 * Double.pi
        turn.duration = 1
        arc.addInClockPhase(turn, forKey: Self.turnKey)
    }
}

extension CALayer {
    /// Repeats `animation` forever with each cycle starting on a whole multiple of its duration
    /// on the media clock, so a re-added animation continues in phase and every copy on screen
    /// moves together.
    func addInClockPhase(_ animation: CAAnimation, forKey key: String) {
        animation.repeatCount = .infinity
        animation.isRemovedOnCompletion = false
        let now = convertTime(CACurrentMediaTime(), from: nil)
        animation.beginTime = now - now.truncatingRemainder(dividingBy: animation.duration)
        add(animation, forKey: key)
    }
}

/// The web sidebar's live dot (`workspace-status-dot-active`): its opacity eases from 1 to 0.35
/// and back every 1.8 s. `glow` is the active avatar dot's halo (AVATAR_ACTIVE_GLOW). With
/// Reduce Motion it stays still.
struct PulseDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let color: Color
    var size: CGFloat = XumMetrics.statusDot
    var glow = false

    var body: some View {
        PulseDotLayer(color: color, glow: glow, pulsing: !reduceMotion)
            .frame(width: size, height: size)
    }
}

/// A layer animation for the same reason as `SpinnerArc`: list reloads must not restart it.
private struct PulseDotLayer: UIViewRepresentable {
    let color: Color
    let glow: Bool
    let pulsing: Bool

    func makeUIView(context: Context) -> PulseDotView { PulseDotView() }

    func updateUIView(_ view: PulseDotView, context: Context) {
        view.configure(color: UIColor(color), glow: glow, pulsing: pulsing)
    }
}

final class PulseDotView: UIView {
    let dot = CALayer()
    private var color = UIColor.clear
    private var pulsing = false
    private static let pulseKey = "pulse"

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        dot.shadowOffset = .zero
        dot.shadowRadius = 4
        layer.addSublayer(dot)
        registerForTraitChanges(UITraitCollection.systemTraitsAffectingColorAppearance + [XumPaletteTrait.self]) { (view: PulseDotView, _: UITraitCollection) in
            view.applyColor()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(resume), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func configure(color: UIColor, glow: Bool, pulsing: Bool) {
        self.color = color
        dot.shadowOpacity = glow ? 0.8 : 0
        applyColor()
        if pulsing != self.pulsing { self.pulsing = pulsing; resume() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.frame = bounds
        dot.cornerRadius = bounds.width / 2
        dot.shadowPath = UIBezierPath(ovalIn: bounds).cgPath
        CATransaction.commit()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        resume()
    }

    private func applyColor() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let resolved = color.resolvedColor(with: traitCollection).cgColor
        dot.backgroundColor = resolved
        dot.shadowColor = resolved
        CATransaction.commit()
    }

    @objc private func resume() {
        dot.removeAnimation(forKey: Self.pulseKey)
        guard pulsing, window != nil else { return }
        let pulse = CAKeyframeAnimation(keyPath: "opacity")
        pulse.values = [1.0, 0.35, 1.0]
        pulse.keyTimes = [0, 0.5, 1]
        // The web keyframes' cubic-bezier(0.5, 0, 0.6, 1), per half.
        let ease = CAMediaTimingFunction(controlPoints: 0.5, 0, 0.6, 1)
        pulse.timingFunctions = [ease, ease]
        pulse.duration = 1.8
        dot.addInClockPhase(pulse, forKey: Self.pulseKey)
    }
}

/// A small filled dot (unread, mode). Never the only signal: callers pair it with a label.
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 8
    var body: some View { Circle().fill(color).frame(width: size, height: size) }
}
