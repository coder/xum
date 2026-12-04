import SwiftUI

/// The web's sonner toast card: a tinted icon and the text on glass. Xum's notices (a failed
/// send, a lost connection, compaction) stay up while their state lasts, so this is the card
/// without the toast's timer.
struct ToastView: View {
    enum Style { case info, success, warning, error }

    let style: Style
    let text: String
    var description: String?
    var systemImage: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: systemImage ?? icon).foregroundStyle(tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(text)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(3)
                if let description {
                    Text(description)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
        .accessibilityElement(children: .combine)
    }

    private var icon: String {
        switch style {
        case .info: "info.circle"
        case .success: "checkmark.circle"
        case .warning: "exclamationmark.triangle"
        case .error: "xmark.octagon"
        }
    }

    private var tint: Color {
        switch style {
        case .info: XumColor.contentLink
        case .success: XumColor.success
        case .warning: XumColor.warning
        case .error: XumColor.destructive
        }
    }
}
