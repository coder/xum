import SwiftUI

/// The web's switch (`components/Switch/Switch.tsx`). On: a filled track with the thumb cut out
/// of it, so the row shows through. Off: an outlined track with a filled thumb. The system
/// switch would draw its white thumb on the light track that the neutral tint gives it.
struct XumSwitchToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        XumSwitch(configuration: configuration)
    }
}

extension ToggleStyle where Self == XumSwitchToggleStyle {
    static var xumSwitch: XumSwitchToggleStyle { XumSwitchToggleStyle() }
}

private struct XumSwitch: View {
    let configuration: ToggleStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.labelsVisibility) private var labelsVisibility
    // `h-5 w-9` with a `size-4` thumb, at the body size.
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 20
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 36

    var body: some View {
        HStack(spacing: 12) {
            if labelsVisibility != .hidden {
                configuration.label
                Spacer(minLength: 0)
            }
            Button {
                withAnimation(.easeOut(duration: 0.15)) { configuration.isOn.toggle() }
            } label: {
                track
                    .frame(minWidth: XumMetrics.touchTarget, minHeight: XumMetrics.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }
        }
    }

    private var track: some View {
        let thumb = height - 4
        let isOn = configuration.isOn
        return ZStack(alignment: isOn ? .trailing : .leading) {
            if isOn {
                Capsule()
                    .fill(isEnabled ? XumColor.surfaceInvertPrimary : XumColor.surfaceTertiary)
                    .mask {
                        ZStack(alignment: .trailing) {
                            Rectangle()
                            Circle()
                                .frame(width: thumb, height: thumb)
                                .padding(.trailing, 2)
                                .blendMode(.destinationOut)
                        }
                        .compositingGroup()
                    }
            } else {
                let color = isEnabled ? XumColor.borderControl : XumColor.border
                Capsule().strokeBorder(color, lineWidth: 1)
                Circle()
                    .fill(color)
                    .frame(width: thumb, height: thumb)
                    .padding(.leading, 2)
            }
        }
        .frame(width: width, height: height)
    }
}
