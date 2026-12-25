import SwiftUI

extension StepGroupState {
    var color: Color {
        switch self {
        case .running: XumColor.contentLink
        case .done: XumColor.contentSecondary
        case .interrupted: XumColor.warning
        case .failed: XumColor.destructive
        }
    }
}

/// A single Timeline Reveal request for a specific tool call; `nonce` changes on every tap so
/// repeating a reveal for the same tool re-expands a steps card the reader collapsed in between.
struct ToolRevealRequest: Hashable, Sendable {
    var toolId: String
    var nonce: Int
}

/// One collapsible steps card for the consecutive tool calls of a message (docs/02 §3.2).
struct ToolGroupCard: View {
    let tools: [ToolCall]
    /// A tool call requested by Timeline Reveal: forces the card (and any collapsed window/polls
    /// group containing it) open so the row renders and reports its frame.
    var revealedTool: ToolRevealRequest?
    /// Older turns start collapsed; the latest turn and a running group start expanded.
    var isLatestTurn = true
    var activityCompact: Bool?
    var bashSummaryMode: BashSummaryMode = .intentCommand
    var onTap: (ToolCall) -> Void = { _ in }

    /// The user's own toggle; until then the card follows `defaultExpanded`.
    @State private var userExpanded: Bool?
    @State private var showAll = false
    /// The reader's toggles of folded task_await polls, by the segment id.
    @State private var pollsExpanded: [String: Bool] = [:]
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    private var state: StepGroupState { StepGroupState.of(tools.map(\.state)) }
    private var revealedToolId: String? { revealedTool?.toolId }
    private var containsRevealedTool: Bool {
        guard let revealedToolId else { return false }
        return tools.contains { $0.id == revealedToolId }
    }
    private var defaultExpanded: Bool { state == .running || isLatestTurn }
    private var expanded: Bool { userExpanded ?? (defaultExpanded || containsRevealedTool) }

    private var span: TimeInterval? { tools.stepSpan }

    var body: some View {
        let segments = StepSegment.of(tools)
        let hidden = StepWindow.hiddenCount(segments.count, showAll: showAll || containsRevealedTool)
        Group {
            if activityCompact != nil {
                stepRows(segments, hidden: hidden)
            } else {
                VStack(spacing: 0) {
                    if case .bare(let tool) = StepCardLayout.of(tools) {
                        toolRow(tool)
                    } else {
                        card(segments: segments, hidden: hidden)
                    }
                }
                .padding(.horizontal, 14)
                .card(radius: 18)
            }
        }
        .onChange(of: revealedTool) { _, newRequest in
            guard let id = newRequest?.toolId, tools.contains(where: { $0.id == id }) else { return }
            userExpanded = true
            showAll = true
            for segment in StepSegment.of(tools) {
                if case .polls(let polls) = segment, polls.tools.contains(where: { $0.id == id }) {
                    pollsExpanded[segment.id] = true
                }
            }
        }
    }

    @ViewBuilder private func card(segments: [StepSegment], hidden: Int) -> some View {
        Button {
            layoutIntent?()
            userExpanded = !expanded
        } label: { headerRow }
            .buttonStyle(.plain)
            .accessibilityLabel(headerAccessibility)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        if expanded { stepRows(segments, hidden: hidden).padding(.bottom, 4) }
    }

    private func stepRows(_ segments: [StepSegment], hidden: Int) -> some View {
        VStack(spacing: 0) {
            if hidden > 0 {
                Button {
                    layoutIntent?()
                    showAll = true
                } label: {
                    Text(StepWindow.earlierLabel(hidden))
                        .textStyle(.callout)
                        .foregroundStyle(XumColor.contentLink)
                        .frame(maxWidth: .infinity, minHeight: XumMetrics.touchTarget, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            ForEach(segments.suffix(segments.count - hidden)) { segment in
                switch segment {
                case .tool(let tool):
                    toolRow(tool)
                case .polls(let polls):
                    let containsRevealed = revealedToolId.map { id in polls.tools.contains { $0.id == id } } ?? false
                    let open = polls.alwaysExpanded || containsRevealed || (pollsExpanded[segment.id] ?? false)
                    TaskAwaitPollsRow(polls: polls, expanded: open) { pollsExpanded[segment.id] = !open }
                    if open {
                        ForEach(polls.tools) { toolRow($0).padding(.leading, XumMetrics.space16) }
                    }
                }
            }
        }
    }

    private func toolRow(_ tool: ToolCall) -> some View {
        ToolRow(tool: tool, bashSummaryMode: bashSummaryMode, activityCompact: activityCompact) { onTap(tool) }
            .modifier(TranscriptToolFrameModifier(toolCallId: tool.id))
    }

    private var countText: String { tools.count == 1 ? "1 step" : "\(tools.count) steps" }

    private var headerAccessibility: String {
        ([countText] + (span.map { [ChatFormat.duration($0)] } ?? []) + [state.label]).joined(separator: ", ")
    }

    private var headerRow: some View {
        HStack(spacing: 8) {
            Image(systemName: "chevron.right")
                .font(.system(size: 11, weight: .semibold))
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .foregroundStyle(XumColor.contentSecondary)
            Text(countText).textStyle(.rowTitle, size: 14).foregroundStyle(XumColor.contentPrimary)
            if state == .running {
                TimelineView(.periodic(from: .now, by: 1)) { _ in spanText }
            } else {
                spanText
            }
            Spacer(minLength: 8)
            HStack(spacing: 6) {
                if state == .running { WorkingSpinner(size: 14) }
                Text(state.label).textStyle(.callout).foregroundStyle(state.color)
            }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var spanText: some View {
        if let span {
            Text("· " + ChatFormat.duration(span)).textStyle(.callout).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
        }
    }
}

/// One row of a steps card. A running bash call's live output lives in the step detail
/// sheet (ToolDetailSheet.outputText), like the web.
struct ToolRow: View {
    let tool: ToolCall
    var bashSummaryMode: BashSummaryMode = .intentCommand
    var activityCompact: Bool?
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.trimmedToolStore) private var trimmedToolStore
    var onTap: () -> Void = {}

    var body: some View {
        VStack(spacing: 0) {
            Button(action: onTap) { row }
                .buttonStyle(.plain)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(ToolMeta.accessibilityLabel(tool, bashSummaryMode: bashSummaryMode))
                .accessibilityHint("Opens the step")
            // Attachments ride the result (attach_file, code_execution's carrier, screenshot
            // and MCP image tools): the web shows their previews inline, not only in the detail.
            // Cards are computed once when the output arrives (ToolCall.attachmentCards).
            if tool.isTrimmed, !tool.attachmentCards.isEmpty, let trimmedToolStore {
                TrimmedPartLoader(size: 96) { await trimmedToolStore.loadWhole(tool) }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 2)
                    .padding(.bottom, 6)
            } else if !tool.attachmentCards.isEmpty {
                ToolAttachmentCards(cards: tool.attachmentCards)
                    .padding(.top, 2)
                    .padding(.bottom, 6)
            }
        }
    }

    private var row: some View {
        HStack(spacing: 10) {
            Image(systemName: ToolMeta.icon(tool.name))
                .font(.system(size: 13))
                .foregroundStyle(XumColor.contentSecondary)
                .frame(width: 18)
            if let activityCompact {
                Text(ToolMeta.activityTitle(tool, mode: bashSummaryMode))
                    .textStyle(.callout).foregroundStyle(XumColor.contentPrimary)
                    .lineLimit(type.isAccessibilitySize ? nil : activityCompact ? 2 : 1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                trailing
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(XumColor.contentSecondary)
            } else {
                summary
                Spacer(minLength: 8)
                trailing
            }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    /// BashToolCall.tsx's collapsed header: the intent over the command in small mono, the
    /// intent alone, or the command alone. A tool with a headline shows it the same way.
    @ViewBuilder private var summary: some View {
        if let headline = ToolHeadline.of(tool) {
            if let detail = headline.detail { titleOver(headline.title, detail) } else { titleLine(headline.title) }
        } else {
            switch tool.name == "bash" ? BashCollapsedSummary.of(tool, mode: bashSummaryMode) : nil {
            case .intentCommand(let intent, let command)?:
                titleOver(intent, ChatFormat.firstLine(command))
            case .intent(let intent)?:
                titleLine(intent)
            case .command, nil:
                summaryLine(Text(ToolMeta.summary(tool)).textStyle(.code, size: 14))
            }
        }
    }

    private func titleLine(_ title: String) -> some View {
        summaryLine(Text(title).textStyle(.rowTitle, size: 14))
    }

    private func titleOver(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            titleLine(title)
            Text(detail)
                .textStyle(.code, size: 11)
                .foregroundStyle(XumColor.contentSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.vertical, 4)
    }

    private func summaryLine(_ text: some View) -> some View {
        text.foregroundStyle(XumColor.contentPrimary).lineLimit(1).truncationMode(.tail)
    }

    @ViewBuilder private var trailing: some View {
        switch ToolMeta.trailing(tool) {
        case .running(let since):
            HStack(spacing: 6) {
                if let since {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(ChatFormat.duration(ctx.date.timeIntervalSince(since))).textStyle(.meta).monospacedDigit()
                            .foregroundStyle(XumColor.contentSecondary)
                    }
                }
                WorkingSpinner(size: 14)
            }
        case .state(let s):
            Text(s.label).textStyle(.meta).foregroundStyle(s == .failed ? XumColor.destructive : XumColor.warning)
        case .diff(let a, let r):
            DiffStatText(additions: a, deletions: r)
        case .tests(let summary):
            Text(summary).textStyle(.meta).foregroundStyle(XumColor.success)
        case .read:
            Text("read").textStyle(.meta).foregroundStyle(XumColor.contentSecondary)
        case .duration(let d):
            Text(ChatFormat.duration(d)).textStyle(.meta).monospacedDigit().foregroundStyle(XumColor.contentSecondary)
        case .none:
            EmptyView()
        }
    }
}

/// Hyper density's work bundle row (WorkBundleMessage.tsx): "Worked for 1m 12s", or a live
/// "Working for 12s..." while the message streams.
struct WorkBundleHeader: View {
    let bundle: WorkBundle
    let expanded: Bool
    var onToggle: () -> Void
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        Button {
            layoutIntent?()
            onToggle()
        } label: {
            HStack(spacing: 8) {
                if bundle.isActive, bundle.startedAt != nil {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in label(ctx.date) }
                } else {
                    label(.now)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                Spacer(minLength: 0)
            }
            .foregroundStyle(XumColor.contentSecondary)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) { Rectangle().fill(XumColor.border).frame(height: 1) }
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    }

    private func label(_ now: Date) -> some View {
        Text(bundle.label(now: now)).textStyle(.body).monospacedDigit().lineLimit(1)
    }
}

/// Two or more task_await polls in a row, folded into one line (OperationalBundleMessage.tsx).
struct TaskAwaitPollsRow: View {
    let polls: TaskAwaitPolls
    let expanded: Bool
    var onToggle: () -> Void
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    private var titleColor: Color {
        switch polls.tone {
        case .danger: XumColor.destructive
        case .interrupted: XumColor.warning
        case nil: XumColor.contentSecondary
        }
    }

    var body: some View {
        Button {
            layoutIntent?()
            onToggle()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
                    .foregroundStyle(XumColor.contentSecondary)
                    .frame(width: 18)
                Text(polls.title).textStyle(.callout).foregroundStyle(titleColor).lineLimit(1)
                if let details = polls.details {
                    Text("· " + details).textStyle(.callout).foregroundStyle(XumColor.contentSecondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                if polls.isActive { WorkingSpinner(size: 14) }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(polls.alwaysExpanded)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    }
}
