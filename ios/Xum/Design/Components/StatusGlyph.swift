import SwiftUI

/// Display treatment of a workspace's state, in the Coder chat status vocabulary
/// (`ChatsSidebar/tree/statusConfig.ts`): working in `content-link`, waiting in
/// `content-warning`, error in `content-destructive`, idle in `content-secondary`.
struct StatusAppearance: Equatable {
    enum Glyph: Equatable {
        case spinner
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
        turn.repeatCount = .infinity
        turn.isRemovedOnCompletion = false
        // Whole seconds of the media clock start each turn, so a re-added animation is in phase.
        let now = arc.convertTime(CACurrentMediaTime(), from: nil)
        turn.beginTime = now - now.truncatingRemainder(dividingBy: 1)
        arc.add(turn, forKey: Self.turnKey)
    }
}

/// A small filled dot (unread, mode). Never the only signal: callers pair it with a label.
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 8
    var body: some View { Circle().fill(color).frame(width: size, height: size) }
}
