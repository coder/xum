import SwiftUI

/// The app's one error card (`components/Alert/ErrorAlert.tsx`), in the chat and everywhere else:
/// the message as the title, the detail under it, then the caller's actions.
struct ErrorAlertBox<Actions: View>: View {
    let message: String
    var detail: String?
    var radius: CGFloat
    let actions: Actions

    /// `radius`: smaller inside another card, whose corners it must not exceed.
    init(message: String, detail: String? = nil, radius: CGFloat = XumMetrics.noticeRadius,
         @ViewBuilder actions: () -> Actions = { EmptyView() }) {
        self.message = message
        self.detail = detail
        self.radius = radius
        self.actions = actions()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(XumColor.destructive)
                    .accessibilityHidden(true)
                Text(message)
                    .textStyle(.rowTitle)
                    .foregroundStyle(XumColor.contentPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let detail {
                Text(detail)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            actions
        }
        .noticeCard(tint: XumColor.destructive, radius: radius)
        .accessibilityElement(children: .contain)
    }
}

extension View {
    /// The frame of an error, an offline or a sign-in card: washed and outlined in `tint`.
    func noticeCard(tint: Color? = nil, radius: CGFloat = XumMetrics.noticeRadius) -> some View {
        padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(radius: radius, fill: tint?.opacity(0.08) ?? XumColor.surfaceSecondary, stroke: tint?.opacity(0.34) ?? XumColor.border)
    }

    /// A notice card as a list section of its own. `inset`: the plain sidebar list, unlike an
    /// inset grouped one, leaves no margin beside its rows.
    func noticeListRow(inset: CGFloat = 0) -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: inset, bottom: 0, trailing: inset))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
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
