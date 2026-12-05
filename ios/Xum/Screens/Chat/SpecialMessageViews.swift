import SwiftUI
import UIKit

/// A machine-authored row's view, as the web's MessageRenderer presents it.
struct SpecialMessageView: View {
    let special: SpecialMessage
    let message: ChatMessage

    var body: some View {
        switch special {
        case .machine(let row): MachineRowView(row: row)
        case .subagentReport(let report):
            VStack(alignment: .trailing, spacing: 6) {
                SubagentReportCard(report: report)
                RowLabel(text: report.status == .inProgress ? "subagent update" : "subagent report", systemImage: "person.2",
                         tint: report.status == .inProgress ? XumColor.highlightSky : XumColor.success)
            }
        case .subagentFailure(let failure):
            VStack(alignment: .trailing, spacing: 6) {
                SubagentFailureCard(failure: failure)
                RowLabel(text: "subagent", systemImage: "person.2")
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
        case .peerMessage(let peer): PeerMessageCard(peer: peer)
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

/// CollapsibleMachineMessage: "icon summary ›", right-aligned, expanding to the raw prompt.
struct MachineRowView: View {
    let row: MachineRow
    @State private var expanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    private var icon: String {
        switch row.kind {
        case .contextBudget: "exclamationmark.triangle"
        case .bashMonitor: "dot.radiowaves.up.forward"
        case .peerTrigger: "bubble.left"
        case .todoNudge: "checklist"
        case .statusPageNudge, .layoutNudge: "rectangle.3.group"
        case .backgroundWake: "bell"
        }
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button {
                layoutIntent?(revealEnd: !expanded)
                expanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: icon).font(.system(size: 12, weight: .medium))
                    Text(row.summary).textStyle(.caption).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(XumColor.contentSecondary)
                .padding(.horizontal, 8)
                .frame(minHeight: XumMetrics.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityHint(expanded ? "Hides details" : "Shows details")
            if expanded {
                ScrollView {
                    Text(row.content)
                        .textStyle(.caption)
                        .foregroundStyle(XumColor.contentSecondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(maxHeight: 320)
                .fixedSize(horizontal: false, vertical: true)
                .background(XumColor.surfaceSecondary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(XumColor.border))
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// SubagentReportMessageContent inside a full-width user-side surface, collapsed by default.
struct SubagentReportCard: View {
    let report: SubagentReport
    @State private var expanded = false
    @State private var structuredExpanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                layoutIntent?(revealEnd: !expanded)
                expanded.toggle()
            } label: {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "person.2").font(.system(size: 13, weight: .medium))
                        .foregroundStyle(XumColor.contentSecondary).padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(report.title).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary).lineLimit(1)
                        meta
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(XumColor.contentSecondary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .padding(.top, 3)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint(expanded ? "Hides subagent report details" : "Shows subagent report details")
            if expanded {
                AssistantTextView(text: report.reportMarkdown)
                if let structured = report.structuredOutput {
                    Divider()
                    Button {
                        layoutIntent?(revealEnd: !structuredExpanded)
                        structuredExpanded.toggle()
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                                .rotationEffect(.degrees(structuredExpanded ? 90 : 0))
                            Image(systemName: "curlybraces").font(.system(size: 10))
                            Text("Structured output").textStyle(.caption)
                        }
                        .foregroundStyle(XumColor.contentSecondary)
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if structuredExpanded {
                        ScrollView([.horizontal, .vertical]) {
                            Text(structured).textStyle(.code).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled).padding(8)
                        }
                        .frame(maxHeight: 320)
                        .fixedSize(horizontal: false, vertical: true)
                        .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contextMenu {
            Button { UIPasteboard.general.string = copyText } label: { Label("Copy", systemImage: "doc.on.doc") }
        }
    }

    private var copyText: String {
        ([report.reportMarkdown] + (report.structuredOutput.map { ["Structured output:\n" + $0] } ?? [])).joined(separator: "\n\n")
    }

    private var meta: some View {
        let inProgress = report.status == .inProgress
        var parts = [report.agentType]
        if let model = report.model { parts.append(ModelName.display(model)) }
        if let level = report.thinkingLevel { parts.append("thinking: \(level)") }
        // The web's meta row wraps (flex-wrap): the status moves under a long model name.
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                Text(parts.joined(separator: " · ")).lineLimit(1)
                Text("·")
                status(inProgress)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(parts.joined(separator: " · ")).lineLimit(2)
                status(inProgress)
            }
        }
        .textStyle(.caption)
        .foregroundStyle(XumColor.contentSecondary)
    }
}

private extension SubagentReportCard {
    func status(_ inProgress: Bool) -> some View {
        Label(report.statusLabel, systemImage: inProgress ? "dot.radiowaves.left.and.right" : "checkmark.circle")
            .labelStyle(TightLabel())
            .foregroundStyle(inProgress ? XumColor.highlightSky : XumColor.success)
            .fixedSize()
    }
}

private struct TightLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) { configuration.icon.font(.system(size: 10)); configuration.title }
    }
}

/// SubagentFailureMessageContent.
struct SubagentFailureCard: View {
    let failure: SubagentFailure
    @State private var details = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: failure.isSuperseded ? "arrow.left.arrow.right" : "exclamationmark.circle")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(failure.isSuperseded ? XumColor.contentSecondary : XumColor.destructive)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(failure.title).textStyle(.rowTitle, size: 15).foregroundStyle(XumColor.contentPrimary)
                    Text(failure.agentType).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                }
                Text(failure.body).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
                Button {
                    layoutIntent?(revealEnd: !details)
                    details.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).rotationEffect(.degrees(details ? 90 : 0))
                        Text("Technical details").textStyle(.caption)
                    }
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(minHeight: 32)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if details {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(detailRows, id: \.0) { label, value in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(label).foregroundStyle(XumColor.contentSecondary).frame(width: 110, alignment: .leading)
                                Text(value).textStyle(.code).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                            }
                        }
                        if failure.isSuperseded {
                            Text(failure.errorMessage).foregroundStyle(XumColor.contentSecondary).padding(.top, 4)
                        }
                    }
                    .textStyle(.caption)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(XumColor.surfaceTertiary, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private var detailRows: [(String, String)] {
        [("Task ID", failure.taskId), ("Error type", failure.errorType),
         ("Execution ID", failure.executionId), ("Execution version", failure.executionVersion)]
            .compactMap { label, value in value.map { (label, $0) } }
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

/// AgentPeerMessage: an assistant-side "Message from …" row, collapsed by default.
struct PeerMessageCard: View {
    let peer: PeerMessage
    @State private var expanded = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                layoutIntent?(revealEnd: !expanded)
                expanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    RowLabel(text: "agent message", systemImage: nil)
                    Image(systemName: "bubble.left").font(.system(size: 12, weight: .medium))
                    Text("Message from \(peer.sender)").textStyle(.caption).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(XumColor.contentSecondary)
                .frame(minHeight: XumMetrics.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(expanded ? "Hides message" : "Shows message")
            if expanded {
                AssistantTextView(text: peer.message)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(XumColor.surfaceSecondary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(XumColor.border))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
