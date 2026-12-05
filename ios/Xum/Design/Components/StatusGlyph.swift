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
        if reduceMotion {
            arc
        } else {
            arc.modifier(Spinning())
        }
    }

    // Lucide draws Loader2 on a 24 pt grid: radius 9, stroke 2.
    private var arc: some View {
        Circle()
            .trim(from: 0, to: 0.8)
            .stroke(color, style: StrokeStyle(lineWidth: max(1.5, size * 2 / 24), lineCap: .round))
            .padding(size * 3 / 24)
            .frame(width: size, height: size)
    }
}

/// One turn a second as a render-server animation, so a spinner costs no main-thread work per
/// frame. The repeating animation is scoped to the rotation: as a `value:` animation it also took
/// the row's own move or resize in the update that started it (a list row appearing mid-layout)
/// and repeated that forever, so the glyph orbited around its place.
private struct Spinning: ViewModifier {
    @State private var isSpinning = false

    func body(content: Content) -> some View {
        content
            .animation(.linear(duration: 1).repeatForever(autoreverses: false)) {
                $0.rotationEffect(.degrees(isSpinning ? 360 : 0))
            }
            .onAppear { isSpinning = true }
            // Reset off screen so the next appearance starts a fresh animation: a reused list
            // cell or a return from the background can drop the running one.
            .onDisappear {
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) { isSpinning = false }
            }
    }
}

/// A small filled dot (unread, mode). Never the only signal: callers pair it with a label.
struct StatusDot: View {
    let color: Color
    var size: CGFloat = 8
    var body: some View { Circle().fill(color).frame(width: size, height: size) }
}
