import SwiftUI

extension View {
    func surfaceList() -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(XumColor.surfacePrimary.ignoresSafeArea())
    }

    /// A grouped row on the surface color with the `k-row` padding (docs/09).
    func surfaceListRow(minHeight: CGFloat = XumMetrics.rowMinHeight, background: Color = XumColor.surfaceSecondary) -> some View {
        let verticalInset: CGFloat = 10
        return self.frame(minHeight: minHeight - 2 * verticalInset)
            .listRowInsets(EdgeInsets(top: verticalInset, leading: XumMetrics.space16, bottom: verticalInset, trailing: XumMetrics.space16))
            .listRowBackground(background)
            .listRowSeparatorTint(XumColor.border)
    }

    /// A text input's box inside a surface row, like the web's `Input` (`border-border-medium`,
    /// rounded). Without it an empty field shows only its placeholder and does not read as editable.
    func inputFieldChrome() -> some View {
        self
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: XumMetrics.tileSmallRadius))
            .overlay(RoundedRectangle(cornerRadius: XumMetrics.tileSmallRadius).strokeBorder(XumColor.borderSecondary))
    }

    /// The one primary action on a screen: the web's filled `surface-invert-primary` button with
    /// `content-invert` text.
    func primaryActionStyle(controlSize: ControlSize = .extraLarge) -> some View {
        buttonStyle(PrimaryActionButtonStyle()).controlSize(controlSize)
    }

    /// A button inside a card: the web's `outline` variant.
    func outlineActionStyle(border: Color = XumColor.border, minHeight: CGFloat = 44) -> some View {
        buttonStyle(OutlineActionButtonStyle(border: border, minHeight: minHeight))
    }

    /// Secondary action: the system bordered button, filled like the design's `k-btn quiet`.
    func secondaryActionStyle(controlSize: ControlSize = .extraLarge) -> some View {
        self
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .controlSize(controlSize)
            .tint(XumColor.contentPrimary)
    }
}

/// The primary button at the system prominent button's sizes. Not the system style itself: it
/// swaps in its own fill when disabled, which is black in the dark theme under the
/// `content-invert` label. Disabled keeps the look at half opacity, like the web's
/// `disabled:opacity-50`.
struct PrimaryActionButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.controlSize) private var controlSize

    func makeBody(configuration: Configuration) -> some View {
        let (font, horizontal, vertical): (Font, CGFloat, CGFloat) = switch controlSize {
        case .mini, .small: (.subheadline, 10, 5)
        case .regular: (.body, 12, 7)
        default: (.body, 20, 15)
        }
        configuration.label
            .font(font)
            .multilineTextAlignment(.center)
            .foregroundStyle(XumColor.contentInvert)
            .padding(.horizontal, horizontal)
            .padding(.vertical, vertical)
            .background(Capsule().fill(XumColor.surfaceInvertPrimary))
            .contentShape(Capsule())
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
    }
}

/// The web `outline` button: no fill, a `border` outline and `content-primary` text.
struct OutlineActionButtonStyle: ButtonStyle {
    let border: Color
    var minHeight: CGFloat = 44
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(XumColor.contentPrimary)
            .frame(minHeight: minHeight)
            .padding(.horizontal, XumMetrics.space16)
            .background(Capsule().fill(configuration.isPressed ? XumColor.surfaceTertiary : .clear))
            .overlay(Capsule().strokeBorder(border, lineWidth: 1))
            .contentShape(Capsule())
            .opacity(isEnabled ? 1 : 0.5)
    }
}

/// A label that fills the button's width, in the button font.
struct ActionLabel: View {
    let title: String
    var systemImage: String?
    var isLoading = false
    var spinnerTint: Color = XumColor.contentInvert

    var body: some View {
        HStack(spacing: XumMetrics.space8) {
            if isLoading {
                ProgressView().controlSize(.small).tint(spinnerTint)
            } else if let systemImage {
                Image(systemName: systemImage)
            }
            Text(title)
        }
        .font(XumTextStyle.rowTitle.font(size: 17))
        .frame(maxWidth: .infinity)
    }
}

/// A card on `surface-secondary` with a `border` outline (tool cards, plan, question).
struct CardBackground: ViewModifier {
    var radius: CGFloat = XumMetrics.cardRadius
    var fill: Color = XumColor.surfaceSecondary
    var stroke: Color = XumColor.border

    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(fill))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(stroke))
    }
}

extension View {
    func card(radius: CGFloat = XumMetrics.cardRadius, fill: Color = XumColor.surfaceSecondary, stroke: Color = XumColor.border) -> some View {
        modifier(CardBackground(radius: radius, fill: fill, stroke: stroke))
    }
}
