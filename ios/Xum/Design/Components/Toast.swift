import SwiftUI

/// The web's sonner toast card: a tinted icon and the text on glass. Xum's notices stay
/// up while their state lasts, so this is the card without the toast's timer. Errors use
/// `ErrorAlertBox`.
struct ToastView: View {
    enum Style { case info, success, warning }

    let style: Style
    let text: String
    let systemImage: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: systemImage).foregroundStyle(tint).accessibilityHidden(true)
            Text(text)
                .textStyle(.callout)
                .foregroundStyle(XumColor.contentPrimary)
                .lineLimit(8)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
        .accessibilityElement(children: .combine)
    }

    private var tint: Color {
        switch style {
        case .info: XumColor.contentLink
        case .success: XumColor.success
        case .warning: XumColor.warning
        }
    }
}
