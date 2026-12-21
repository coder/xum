import SwiftUI

extension SubagentReport {
    var copyText: String {
        ([reportMarkdown] + (structuredOutput.map { ["Structured output:\n" + $0] } ?? [])).joined(separator: "\n\n")
    }
}

struct WakePromptBox: View {
    let content: String

    var body: some View {
        ScrollView {
            Text(content)
                .textStyle(.caption)
                .foregroundStyle(XumColor.contentSecondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(XumMetrics.space8)
        }
        .frame(maxHeight: XumMetrics.eventContentLimit)
        .fixedSize(horizontal: false, vertical: true)
        .background(XumColor.surfaceSecondary.opacity(0.5), in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.tileRadius).strokeBorder(XumColor.border))
    }
}

struct FailureBody: View {
    let failure: SubagentFailure

    var body: some View {
        Text(failure.body).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).textSelection(.enabled)
        ActivityDisclosure(title: "Technical details", symbol: "info.circle") {
            ForEach(detailRows, id: \.0) { label, value in
                VStack(alignment: .leading, spacing: 0) {
                    Text(label).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                    Text(value).textStyle(.code).foregroundStyle(XumColor.contentPrimary).textSelection(.enabled)
                }
            }
            if failure.isSuperseded {
                Text(failure.errorMessage).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
            }
        }
    }

    private var detailRows: [(String, String)] {
        [("Task ID", failure.taskId), ("Error type", failure.errorType),
         ("Execution ID", failure.executionId), ("Execution version", failure.executionVersion)]
            .compactMap { label, value in value.map { (label, $0) } }
    }
}

struct ReportBody: View {
    let report: SubagentReport

    var body: some View {
        AssistantTextView(text: report.reportMarkdown)
        if let structured = report.structuredOutput {
            ActivityDisclosure(title: "Structured output", symbol: "curlybraces") {
                ScrollView([.horizontal, .vertical]) {
                    Text(structured).textStyle(.code).foregroundStyle(XumColor.contentPrimary)
                        .textSelection(.enabled).padding(XumMetrics.space8)
                }
                .frame(maxHeight: XumMetrics.eventContentLimit)
                .fixedSize(horizontal: false, vertical: true)
                .background(XumColor.surfaceSecondary, in: RoundedRectangle(cornerRadius: XumMetrics.tileSmallRadius))
            }
        }
    }
}

private struct ActivityDisclosure<Content: View>: View {
    let title: String
    let symbol: String
    @ViewBuilder let content: () -> Content
    @State private var open = false
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        Button {
            layoutIntent?()
            open.toggle()
        } label: {
            HStack(spacing: XumMetrics.space8) {
                Image(systemName: symbol).frame(width: XumMetrics.space20)
                Text(title)
                Spacer(minLength: 0)
                Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption)
            }
            .textStyle(.callout)
            .foregroundStyle(XumColor.contentSecondary)
            .frame(minHeight: XumMetrics.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        if open { content() }
    }
}

struct ActivityDetails<Work: View>: View {
    let event: ActivityEvent
    @ViewBuilder let work: () -> Work

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch event.trigger.special {
            case .machine(let row) where row.records.count > 1:
                ForEach(row.records.indices, id: \.self) { index in
                    let record = row.records[index]
                    HStack(spacing: XumMetrics.space8) {
                        Text(record.displayName).textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
                        Spacer(minLength: 0)
                        ResultLabel(result: record.result)
                    }
                    .padding(.vertical, XumMetrics.space4)
                }
            case .subagentReport(let report): ReportBody(report: report)
            case .subagentFailure(let failure): FailureBody(failure: failure)
            case .peerMessage(let peer): AssistantTextView(text: peer.message)
            case .goal(let goal):
                Text(goal.objective ?? goal.description).textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
            default: EmptyView()
            }
            work()
            if let prompt = event.wakePrompt {
                ActivityDisclosure(title: "Wake prompt", symbol: "doc.text") { WakePromptBox(content: prompt) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, XumMetrics.space40)
        .overlay(alignment: .leading) {
            XumColor.border.frame(width: XumMetrics.eventThreadWidth).frame(width: XumMetrics.listTileSize)
        }
        .padding(.bottom, XumMetrics.space12)
    }
}
