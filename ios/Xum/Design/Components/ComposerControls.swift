import SwiftUI

/// The composer's control row: controls draw at 32 to 34 pt and take taps across a 44 pt square.
enum ComposerMetrics {
    static let roundButton: CGFloat = 34
    static let chipHeight: CGFloat = 32
    static let chipPadding: CGFloat = 10
    static let ring: CGFloat = 22
    static let ringStroke: CGFloat = 3.5
    static let spacing: CGFloat = 6
    static let rowSpacing: CGFloat = 8
    static let chipFontSize: CGFloat = 14
    /// Round buttons, the ring and glyphs stop growing here, so at accessibility sizes the row
    /// keeps room for the chips' text.
    static let maxGlyphScale: CGFloat = 1.4
}

/// A rectangle grown past the view's frame, so a control drawn smaller than 44 pt still takes
/// taps across 44 pt without widening the row.
nonisolated struct ComposerHitShape: Shape {
    var outset: CGFloat

    func path(in rect: CGRect) -> Path {
        Path(rect.insetBy(dx: -outset, dy: -max(outset, (XumMetrics.touchTarget - rect.height) / 2)))
    }
}

/// The 34 pt round button: attach on a faint fill, Send and Stop filled with an inverted glyph.
struct ComposerRoundModifier: ViewModifier {
    var isProminent: Bool
    @ScaledMetric(relativeTo: .body) private var size = ComposerMetrics.roundButton
    @ScaledMetric(relativeTo: .body) private var glyph: CGFloat = 17

    func body(content: Content) -> some View {
        content
            .font(.system(size: min(glyph, 17 * ComposerMetrics.maxGlyphScale), weight: .semibold))
            .foregroundStyle(isProminent ? XumColor.contentInvert : XumColor.contentPrimary)
            .frame(width: diameter, height: diameter)
            .background(isProminent ? XumColor.contentPrimary : XumColor.overlay(0.1), in: Circle())
            .frame(minWidth: XumMetrics.touchTarget, minHeight: XumMetrics.touchTarget)
            .contentShape(Rectangle())
    }

    private var diameter: CGFloat { min(size, ComposerMetrics.roundButton * ComposerMetrics.maxGlyphScale) }
}

/// The 32 pt capsule chip. It lights up while its popover is open, so the tapped control stays
/// visible and marked.
struct ComposerChipModifier: ViewModifier {
    var isOn: Bool
    var isPresented: Bool
    /// Off the composer's glass, over the transcript: the chip brings its own glass, or the
    /// text scrolling behind its faint fill shows through its label.
    var floating: Bool
    @ScaledMetric(relativeTo: .subheadline) private var height = ComposerMetrics.chipHeight
    @ScaledMetric(relativeTo: .subheadline) private var padding = ComposerMetrics.chipPadding
    @Environment(\.composerChipsTight) private var tight

    func body(content: Content) -> some View {
        content
            .font(.custom(XumFonts.Face.uiMedium.rawValue, size: ComposerMetrics.chipFontSize, relativeTo: .subheadline))
            .lineLimit(1)
            .foregroundStyle(isOn ? XumColor.contentInvert : XumColor.contentPrimary)
            .padding(.horizontal, tight ? padding - 2 : padding)
            .frame(height: height)
            .background(background, in: RoundedRectangle(cornerRadius: height / 2))
            .glassEffect(floating ? .regular : .identity, in: RoundedRectangle(cornerRadius: height / 2))
            // Floating chips share the gap between them: it would open the row behind.
            .contentShape(ComposerHitShape(outset: floating ? ComposerMetrics.spacing / 2 : 0))
    }

    private var background: Color {
        if isOn { return XumColor.surfaceInvertPrimary }
        return XumColor.overlay(isPresented ? 0.2 : 0.08)
    }
}

extension View {
    func composerRoundButton(prominent: Bool = false) -> some View {
        modifier(ComposerRoundModifier(isProminent: prominent))
    }

    func composerChip(isOn: Bool = false, isPresented: Bool = false, floating: Bool = false) -> some View {
        modifier(ComposerChipModifier(isOn: isOn, isPresented: isPresented, floating: floating))
    }
}

/// The effort glyph: four bars filled by the level's place in the list (Coder SPEC 4).
struct EffortBars: View {
    let fraction: Double
    @ScaledMetric(relativeTo: .subheadline) private var size: CGFloat = 12

    static func fraction(of level: ThinkingLevel) -> Double {
        let all = ThinkingLevel.allCases
        guard level != .off, let index = all.firstIndex(of: level) else { return 0 }
        return Double(index) / Double(all.count - 1)
    }

    var body: some View {
        Image(systemName: "cellularbars", variableValue: fraction)
            .font(.system(size: min(size, 12 * ComposerMetrics.maxGlyphScale), weight: .semibold))
            .accessibilityHidden(true)
    }
}

/// The composer chip's speed indicator (ThinkingSelector.tsx's trigger): Fast shows the filled
/// bolt, Ultrafast the same bolt in motion with two speed trails (UltrafastIcon.tsx).
struct SpeedGlyph: View {
    let shownTier: String?
    /// Whether the route sends Ultrafast; a tier it cannot send shows no glyph.
    var ultrafast = false
    @ScaledMetric(relativeTo: .subheadline) private var size: CGFloat = 12

    var body: some View {
        glyph
            .font(.system(size: min(size, 12 * ComposerMetrics.maxGlyphScale), weight: .semibold))
            .foregroundStyle(XumColor.contentLink)
            .accessibilityHidden(true)
    }

    @ViewBuilder private var glyph: some View {
        if shownTier == "priority" {
            Image(systemName: "bolt.fill")
        } else if ultrafast, shownTier == "ultrafast" {
            HStack(spacing: 1.5) {
                VStack(alignment: .trailing, spacing: 3) {
                    Capsule().frame(width: size * 0.4, height: 1.2)
                    Capsule().frame(width: size * 0.3, height: 1.2)
                }
                Image(systemName: "bolt.fill")
            }
        }
    }
}

/// Context usage as a 22 pt ring.
struct ContextRing: View {
    let fraction: Double
    let color: Color
    @ScaledMetric(relativeTo: .body) private var size = ComposerMetrics.ring

    /// The web's three levels (`ContextUsageIndicator.tsx`): secondary, then warning, then
    /// destructive as the window fills.
    static func color(_ fraction: Double) -> Color {
        fraction > 0.85 ? XumColor.destructive : fraction > 0.6 ? XumColor.warning : XumColor.contentSecondary
    }

    var body: some View {
        let side = min(size, ComposerMetrics.ring * ComposerMetrics.maxGlyphScale)
        ZStack {
            Circle().stroke(XumColor.overlay(0.18), lineWidth: ComposerMetrics.ringStroke)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(color, style: StrokeStyle(lineWidth: ComposerMetrics.ringStroke, lineCap: .butt))
                .rotationEffect(.degrees(-90))
        }
        .padding(ComposerMetrics.ringStroke / 2)
        .frame(width: side, height: side)
    }
}

extension EnvironmentValues {
    /// A narrow composer row: chips give up 2 pt of padding a side so the model name stays whole.
    @Entry var composerChipsTight = false
}
