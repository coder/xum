import SwiftUI

struct ActivityGroupRow: Hashable {
    let group: ActivityGroup
    var expanded: Bool
    var openEvents: Set<String>
    var lifecyclePhrase: String?
    var inspectedId: String?
    var revealedTool: ToolRevealRequest?
    var bashSummaryMode: BashSummaryMode = .intentCommand
}

struct ActivityGroupView<Details: View>: View {
    let row: ActivityGroupRow
    let toggleGroup: () -> Void
    let toggleEvent: (String) -> Void
    let inspect: (ToolCall) -> Void
    @ViewBuilder let details: (ActivityEvent, Bool) -> Details
    @State private var narrow = false
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.displayScale) private var scale
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    private var group: ActivityGroup { row.group }
    private var compact: Bool { narrow || type.isAccessibilitySize }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if group.events.count > 1 { header }
            if row.expanded {
                ForEach(group.events) { event in
                    let open = row.openEvents.contains(event.id)
                    ActivityEventRow(event: event, compact: compact, open: open) {
                        layoutIntent?()
                        toggleEvent(event.id)
                    }
                    .overlay(alignment: .top) {
                        if event.id != group.events.first?.id { hairline }
                    }
                    if open { details(event, compact) }
                }
            }
            if let tool = group.running {
                Button { inspect(tool) } label: {
                    ActivityLineItem(title: ToolMeta.activityTitle(tool, mode: row.bashSummaryMode),
                                     detail: row.lifecyclePhrase ?? ("Running · " + tool.name), compact: compact, running: true) {
                        if let start = tool.startedAt {
                            TimelineView(.periodic(from: .now, by: 1)) { tick in
                                Text(ChatFormat.duration(tick.date.timeIntervalSince(start)))
                            }
                        }
                    }
                }
                .buttonStyle(.plain)
                .overlay(alignment: .top) { hairline }
            } else if group.isThinking {
                ActivityLineItem(title: "Thinking", detail: row.lifecyclePhrase ?? "Running", compact: compact, running: true) { EmptyView() }
                    .overlay(alignment: .top) { hairline }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: Bool.self) { $0.size.width < XumMetrics.eventCompactBelow } action: { narrow = $0 }
    }

    private var hairline: some View {
        XumColor.border.frame(height: 1 / scale).padding(.leading, XumMetrics.space40)
    }

    private var header: some View {
        let steps = group.stepCount
        let count = "\(group.events.count) events · \(steps) " + (steps == 1 ? "step" : "steps")
        return Button {
            layoutIntent?()
            toggleGroup()
        } label: {
            Group {
                if type.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: XumMetrics.space4) {
                        heading(count)
                        HStack { actionLabel }
                    }
                } else {
                    HStack(spacing: XumMetrics.space8) {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: XumMetrics.space8) { heading(count) }
                            VStack(alignment: .leading, spacing: 0) { heading(count) }
                        }
                        Spacer(minLength: 0)
                        actionLabel
                    }
                }
            }
            .foregroundStyle(XumColor.contentSecondary)
            .frame(maxWidth: .infinity, minHeight: XumMetrics.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Background activity, " + count)
        .activityDisclosure(row.expanded)
    }

    @ViewBuilder private var actionLabel: some View {
        Text(row.expanded ? "Collapse" : "Show").textStyle(.caption)
        Image(systemName: row.expanded ? "chevron.down" : "chevron.up").font(.caption)
    }

    @ViewBuilder private func heading(_ count: String) -> some View {
        Text("Background activity").textStyle(.label)
        Text(count).textStyle(.caption)
    }
}

private extension View {
    func activityDisclosure(_ expanded: Bool) -> some View {
        accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityHint(expanded ? "Hides details" : "Shows details")
    }
}

private struct ActivityEventRow: View {
    let event: ActivityEvent
    let compact: Bool
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        let time = event.trigger.timestamp.map(ChatFormat.time.string)
        let detail = event.detail
        Button(action: toggle) {
            ActivityLineItem(title: event.title, detail: detail, compact: compact, event: event) {
                if let time { Text(time) }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel([event.title, detail, event.result?.text, time].compactMap { $0 }.joined(separator: ", "))
        .activityDisclosure(open)
        .contextMenu {
            if case .subagentReport(let report) = event.trigger.special {
                Button { UIPasteboard.general.string = report.copyText } label: { Label("Copy", systemImage: "doc.on.doc") }
            }
        }
        .modifier(TranscriptToolFrameModifier(toolCallId: "event." + event.id))
    }
}

private struct ActivityLineItem<Time: View>: View {
    let title: String
    let detail: String
    let compact: Bool
    var event: ActivityEvent?
    var running = false
    @ViewBuilder let time: () -> Time
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        HStack(alignment: compact ? .top : .center, spacing: XumMetrics.space12) {
            EventTile(event: event)
            VStack(alignment: .leading, spacing: compact ? XumMetrics.space4 : 0) {
                HStack(alignment: .top, spacing: XumMetrics.space8) {
                    Text(title).lineSpacing(XumMetrics.eventTitleSpacing)
                        .textStyle(.rowTitle, size: XumMetrics.eventTitleSize)
                        .foregroundStyle(XumColor.contentPrimary)
                        .lineLimit(type.isAccessibilitySize ? 3 : compact ? 2 : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !type.isAccessibilitySize { clock }
                }
                if type.isAccessibilitySize {
                    clock
                    if let result = event?.result { ResultLabel(result: result) }
                }
                HStack(spacing: XumMetrics.space8) {
                    if compact, !type.isAccessibilitySize, let result = event?.result { ResultLabel(result: result, separator: true) }
                    Text(detail).textStyle(.caption)
                        .foregroundStyle(running ? XumColor.contentLink : XumColor.contentSecondary)
                    if !compact, let result = event?.result {
                        Spacer(minLength: 0)
                        ResultLabel(result: result)
                    }
                }
                .lineLimit(type.isAccessibilitySize ? nil : 1)
                .frame(minHeight: compact ? XumMetrics.space20 : nil)
            }
        }
        .padding(.vertical, compact ? XumMetrics.eventRowPadding : 0)
        .frame(minHeight: XumMetrics.rowMinHeight)
        .contentShape(Rectangle())
    }

    private var clock: some View {
        time().textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary).fixedSize()
    }
}

private struct EventTile: View {
    let event: ActivityEvent?

    var body: some View {
        let colors = event?.tone.colors ?? (XumColor.contentLink.opacity(0.14), XumColor.contentLink)
        RoundedRectangle(cornerRadius: XumMetrics.tileRadius)
            .fill(colors.0)
            .frame(width: XumMetrics.listTileSize, height: XumMetrics.listTileSize)
            .overlay {
                if let event {
                    Image(systemName: event.symbol).font(.system(size: XumTextStyle.caption.spec.size, weight: .medium))
                        .foregroundStyle(colors.1)
                } else {
                    WorkingSpinner(size: XumTextStyle.callout.spec.size)
                }
            }
            .accessibilityHidden(true)
    }
}

private extension ActivityEvent.Tone {
    var colors: (Color, Color) {
        switch self {
        case .neutral: (XumColor.surfaceSecondary, XumColor.contentSecondary)
        case .failure: (XumColor.surfaceDestructive, XumColor.destructive)
        case .sky: (XumColor.surfaceSky, XumColor.highlightSky)
        case .violet: (XumColor.gitMergedBright.opacity(0.16), XumColor.gitMergedBright)
        case .warning: (XumColor.surfaceOrange, XumColor.gitModified)
        }
    }
}

struct ResultLabel: View {
    let result: ActivityEvent.Result
    var separator = false

    var body: some View {
        switch result {
        case .plain(let text):
            Text(text + (separator ? " ·" : "")).textStyle(.caption).foregroundStyle(XumColor.contentSecondary)
                .layoutPriority(1)
        case .pill(let text):
            Text(text).font(.geist(XumTextStyle.meta.spec.size, weight: .medium, relativeTo: .caption))
                .foregroundStyle(XumColor.destructive)
                .padding(.horizontal, XumMetrics.eventPillPadding)
                .frame(minHeight: XumMetrics.space20)
                .background(XumColor.surfaceDestructive, in: RoundedRectangle(cornerRadius: XumMetrics.tileSmallRadius))
                .layoutPriority(1)
        }
    }
}

extension ToolMeta {
    static func activityTitle(_ tool: ToolCall, mode: BashSummaryMode) -> String {
        if tool.name == "bash" {
            switch BashCollapsedSummary.of(tool, mode: mode) {
            case .intent(let title), .intentCommand(let title, _): return title
            case .command: break
            }
        }
        return ToolHeadline.of(tool)?.title ?? summary(tool)
    }
}
