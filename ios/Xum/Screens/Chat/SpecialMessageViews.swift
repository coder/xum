import SwiftUI

struct SpecialMessageView: View {
    let special: SpecialMessage
    let message: ChatMessage
    @State private var open = false
    @State private var compact = false
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        switch special {
        case .machine, .subagentReport, .subagentFailure, .peerMessage:
            if let event = ActivityEvent(message) {
                VStack(alignment: .leading, spacing: 0) {
                    ActivityEventRow(event: event, compact: compact || type.isAccessibilitySize, open: open) {
                        layoutIntent?()
                        open.toggle()
                    }
                    if open { ActivityDetails(event: event) { EmptyView() } }
                }
                .onGeometryChange(for: Bool.self) { $0.size.width < XumMetrics.eventCompactBelow } action: { compact = $0 }
            }
        case .goal(let goal):
            VStack(alignment: .trailing, spacing: 6) {
                GoalCardView(goal: goal)
                RowLabel(text: goal.isBudgetLimit ? "budget limit wrap-up" : "goal continuation", systemImage: "target",
                         tint: goal.isBudgetLimit ? XumColor.warning : XumColor.contentSecondary)
            }
        case .localCommand(let output):
            Text(output)
                .textStyle(.code)
                .foregroundStyle(XumColor.contentPrimary)
                .textSelection(.enabled)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        case .labeled(let label):
            VStack(alignment: .trailing, spacing: 6) {
                if !message.text.isEmpty { UserBubble(text: message.text) }
                switch label {
                case .fromArtifact: RowLabel(text: "from artifact", systemImage: "macwindow")
                case .auto: RowLabel(text: "auto", systemImage: nil)
                }
            }
            .opacity(label.isDimmed ? 0.7 : 1)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .contextBoundary(let label): ContextBoundaryDivider(label: label)
        }
    }
}

/// The uppercase pill under a user-side row (UserMessage's label).
private struct RowLabel: View {
    let text: String
    let systemImage: String?
    var tint: Color = XumColor.contentSecondary

    var body: some View {
        HStack(spacing: 4) {
            if let systemImage { Image(systemName: systemImage).font(.system(size: 9, weight: .semibold)) }
            Text(text.uppercased()).font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 3))
    }
}

/// GoalSyntheticMessageContent in the user bubble.
struct GoalCardView: View {
    let goal: GoalCard

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: goal.isBudgetLimit ? "stop.circle" : "target")
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(XumColor.contentSecondary).padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(goal.title).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
                    Text(goal.description).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
            }
            if let objective = goal.objective {
                Text(objective)
                    .textStyle(.callout)
                    .foregroundStyle(XumColor.contentPrimary)
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) { Rectangle().fill(XumColor.borderSecondary).frame(width: 2) }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .frame(maxWidth: 300, alignment: .trailing)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// CompactionBoundaryMessage for a context reset: a labelled divider.
struct ContextBoundaryDivider: View {
    let label: String

    var body: some View {
        HStack(spacing: 12) {
            Rectangle().fill(XumColor.border).frame(height: 1)
            Text(label.uppercased()).font(.system(size: 11, weight: .medium)).tracking(0.9)
                .foregroundStyle(XumColor.contentSecondary).fixedSize()
            Rectangle().fill(XumColor.border).frame(height: 1)
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}
