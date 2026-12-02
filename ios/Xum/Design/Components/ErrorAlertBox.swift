import SwiftUI

/// `ErrorAlert` (`components/Alert/ErrorAlert.tsx`): the message as the title, the detail under
/// it, then the caller's actions.
struct ErrorAlertBox<Actions: View>: View {
    let message: String
    var detail: String?
    let actions: Actions

    init(message: String, detail: String? = nil, @ViewBuilder actions: () -> Actions = { EmptyView() }) {
        self.message = message
        self.detail = detail
        self.actions = actions()
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .foregroundStyle(XumColor.destructive)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(message)
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.contentPrimary)
                if let detail {
                    Text(detail)
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentSecondary)
                }
                actions
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous).fill(XumColor.surfaceSecondary))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.cardRadius, style: .continuous).strokeBorder(XumColor.destructive.opacity(0.5)))
    }
}

/// The web's empty and error states: a glyph, a title, a description and actions, centered.
struct EmptyStateView<Actions: View>: View {
    let title: String
    var systemImage: String?
    var description: String?
    let actions: Actions

    init(_ title: String, systemImage: String? = nil, description: String? = nil, @ViewBuilder actions: () -> Actions = { EmptyView() }) {
        self.title = title
        self.systemImage = systemImage
        self.description = description
        self.actions = actions()
    }

    var body: some View {
        VStack(spacing: XumMetrics.space12) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 28, weight: .regular))
                    .foregroundStyle(XumColor.contentSecondary)
                    .accessibilityHidden(true)
            }
            Text(title)
                .textStyle(.heading)
                .foregroundStyle(XumColor.contentPrimary)
                .multilineTextAlignment(.center)
            if let description {
                Text(description)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
                    .multilineTextAlignment(.center)
            }
            VStack(spacing: XumMetrics.space8) { actions }
                .padding(.top, XumMetrics.space8)
        }
        .padding(.horizontal, XumMetrics.onboardingMargin)
        .frame(maxWidth: 420)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
