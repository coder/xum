import SwiftUI

/// Shared tool-call metadata: which rows are hidden from the group, icons, row summaries.
enum ToolMeta {
    /// Tools with dedicated UI elsewhere (todo pill, plan card, question card).
    static let hidden = ["todo_write", "propose_plan", "ask_user_question"]

    static func icon(_ name: String) -> String {
        switch StepKind.of(name) {
        case .command: "terminal"
        case .read: "doc"
        case .edit: "pencil"
        case .other: ToolHeadline.icons[name] ?? (name.contains("web") ? "globe" : "wrench.and.screwdriver")
        }
    }

    static func summary(_ t: ToolCall) -> String {
        if let h = ToolHeadline.of(t) { return h.detail ?? h.title }
        if t.name == "bash" {
            let script = t.input["script"]?.string ?? t.input["command"]?.string ?? ""
            return ChatFormat.firstLine(script)
        }
        if t.name.hasPrefix("file_") {
            return t.input["path"]?.string ?? t.input["file_path"]?.string ?? t.name
        }
        if case .object(let o) = t.input {
            for (_, v) in o.sorted(by: { $0.key < $1.key }) {
                if let s = v.string, !s.isEmpty { return ChatFormat.firstLine(s) }
            }
        }
        return t.name
    }

    /// Before and after text of a file edit or write; a write's `content` replaces nothing. A
    /// failed call changed nothing, so it has none.
    static func editTexts(_ t: ToolCall) -> (old: String, new: String)? {
        guard StepKind.of(t.name) == .edit, t.state != .failed else { return nil }
        return (t.input["old_string"]?.string ?? "", t.input["new_string"]?.string ?? t.input["content"]?.string ?? "")
    }

    /// The edit's diff: the result's real hunks when it has them, else the snippet's own.
    static func diffLines(_ t: ToolCall) -> [StepDiffLine] {
        guard StepKind.of(t.name) == .edit, t.state != .failed else { return [] }
        if let unified = StepText.unifiedDiff(t) {
            let lines = StepDiff.parseUnified(unified)
            if !lines.isEmpty { return lines }
        }
        guard let texts = editTexts(t) else { return [] }
        return StepDiff.snippet(old: texts.old, new: texts.new)
    }

    static func editCounts(_ t: ToolCall) -> (added: Int, removed: Int)? {
        let lines = diffLines(t)
        let added = lines.filter { $0.kind == .add }.count, removed = lines.filter { $0.kind == .del }.count
        if added == 0, removed == 0 { return nil }
        return (added, removed)
    }

    /// `13 passed` for a successful bash run whose output reports passing tests.
    static func passedPill(_ t: ToolCall) -> String? {
        guard t.name == "bash", t.state == .done else { return nil }
        guard let out = StepText.output(t.output).firstMatch(of: /[0-9]+\s+pass(?:ed)?\b/) else { return nil }
        return String(out.output)
    }

    /// The one value a step row shows on its right (docs/02 §3.2).
    static func trailing(_ t: ToolCall) -> StepTrailing {
        switch t.state {
        case .running: return .running(since: t.startedAt)
        case .interrupted, .failed: return .state(t.state)
        case .done: break
        }
        if let c = editCounts(t) { return .diff(added: c.added, removed: c.removed) }
        if let p = passedPill(t) { return .tests(p) }
        if t.name == "file_read" { return .read }
        if let d = t.duration { return .duration(d) }
        return .none
    }

    /// Trailing label shared with the step detail summary: `+24 −3`, `read`, or a duration.
    static func trailingLabel(_ t: ToolCall) -> String? {
        switch trailing(t) {
        case .diff(let a, let r): "+\(a) −\(r)"
        case .read: "read"
        case .tests(let s): s
        case .duration(let d): ChatFormat.duration(d)
        case .state(let s): s.label
        case .running, .none: nil
        }
    }

    /// VoiceOver reads a row as "<tool>, <target>, <state>".
    static func accessibilityLabel(_ t: ToolCall, bashSummaryMode: BashSummaryMode = .command) -> String {
        if let h = ToolHeadline.of(t) { return ([h.title] + [h.detail].compactMap { $0 } + [t.state.label]).joined(separator: ", ") }
        guard t.name == "bash" else { return "\(t.name), \(summary(t)), \(t.state.label)" }
        let shown = switch BashCollapsedSummary.of(t, mode: bashSummaryMode) {
        case .intentCommand(let intent, let command): [intent, ChatFormat.firstLine(command)]
        case .intent(let intent): [intent]
        case .command: [summary(t)]
        }
        return ([t.name] + shown + [t.state.label]).joined(separator: ", ")
    }

    /// The visible steps of the card that holds `toolId`: the same runs ChatView groups (text
    /// and plans split them), so "Step n of m" counts what the card shows.
    static func stepGroup(containing toolId: String, in messages: [ChatMessage]) -> [ToolCall] {
        for m in messages.reversed() where m.tools.contains(where: { $0.id == toolId }) {
            var group: [ToolCall] = []
            var found = false
            var sawReasoning = false
            for part in m.parts {
                switch part {
                case .text:
                    if found { return group }
                    group = []
                // Only a turn's first non-empty reasoning splits a run: later thinking merges into it.
                case .reasoning(_, let t) where !t.isEmpty && !sawReasoning:
                    sawReasoning = true
                    if found { return group }
                    group = []
                case .tool(let t) where t.name == "propose_plan":
                    if found { return group }
                    group = []
                case .tool(let t) where !hidden.contains(t.name):
                    group.append(t)
                    if t.id == toolId { found = true }
                default: break
                }
            }
            if found { return group }
        }
        return []
    }
}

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
    /// The tool shown in the regular-width inspector, highlighted in `surface-tertiary`.
    var inspectedId: String?
    /// A tool call requested by Timeline Reveal: forces the card (and any collapsed window/polls
    /// group containing it) open so the row renders and reports its frame.
    var revealedTool: ToolRevealRequest?
    /// Older turns start collapsed; the latest turn and a running group start expanded.
    var isLatestTurn = true
    var bashSummaryMode: BashSummaryMode = .intentCommand
    var onTap: (ToolCall) -> Void = { _ in }

    /// The user's own toggle; until then the card follows `defaultExpanded`.
    @State private var userExpanded: Bool?
    @State private var showAll = false
    /// The reader's toggles of folded task_await polls, by the segment id.
    @State private var pollsExpanded: [String: Bool] = [:]
    @Environment(\.transcriptLayoutIntent) private var layoutIntent
    @Environment(\.transcriptToolFrameReporter) private var toolFrameReporter

    private var state: StepGroupState { StepGroupState.of(tools.map(\.state)) }
    private var revealedToolId: String? { revealedTool?.toolId }
    private var containsRevealedTool: Bool {
        guard let revealedToolId else { return false }
        return tools.contains { $0.id == revealedToolId }
    }
    private var defaultExpanded: Bool { state == .running || isLatestTurn }
    private var expanded: Bool { userExpanded ?? (defaultExpanded || containsRevealedTool) }

    private var span: TimeInterval? {
        guard let first = tools.compactMap(\.startedAt).min() else { return nil }
        let last = tools.compactMap { $0.state == .running ? Date() : $0.endedAt }.max() ?? first
        return max(0, last.timeIntervalSince(first))
    }

    var body: some View {
        let segments = StepSegment.of(tools)
        let hidden = StepWindow.hiddenCount(segments.count, showAll: showAll || containsRevealedTool)
        VStack(spacing: 0) {
            if case .bare(let tool) = StepCardLayout.of(tools) {
                toolRow(tool)
            } else {
                card(segments: segments, hidden: hidden)
            }
        }
        .padding(.horizontal, 14)
        .card(radius: 18)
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
        if expanded {
            VStack(spacing: 0) {
                if hidden > 0 {
                    Button {
                        layoutIntent?()
                        showAll = true
                    } label: {
                        Text(StepWindow.earlierLabel(hidden))
                            .textStyle(.callout)
                            .foregroundStyle(XumColor.contentLink)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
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
                            ForEach(polls.tools) { toolRow($0).padding(.leading, 16) }
                        }
                    }
                }
            }
            .padding(.bottom, 4)
        }
    }

    private func toolRow(_ tool: ToolCall) -> some View {
        ToolRow(tool: tool, bashSummaryMode: bashSummaryMode) { onTap(tool) }
            .background(
                tool.id == inspectedId ? XumColor.surfaceTertiary : .clear,
                in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius, style: .continuous)
            )
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(TranscriptRowSpace.name)) } action: { frame in
                toolFrameReporter?(tool.id, frameInRow: frame)
            }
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

/// One row of a steps card, plus the live output block of a running bash call.
struct ToolRow: View {
    let tool: ToolCall
    var bashSummaryMode: BashSummaryMode = .intentCommand
    var onTap: () -> Void = {}

    var body: some View {
        VStack(spacing: 0) {
            Button(action: onTap) { row }
                .buttonStyle(.plain)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(ToolMeta.accessibilityLabel(tool, bashSummaryMode: bashSummaryMode))
                .accessibilityHint("Opens the step")
            if tool.name == "bash", tool.state == .running, !tool.liveOutput.isEmpty {
                LiveOutput(text: tool.liveOutput).padding(.bottom, 6)
            }
            // Attachments ride the result (attach_file, code_execution's carrier, screenshot
            // and MCP image tools): the web shows their previews inline, not only in the detail.
            // Cards are computed once when the output arrives (ToolCall.attachmentCards).
            if !tool.attachmentCards.isEmpty {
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
            summary
            Spacer(minLength: 8)
            trailing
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

/// Last lines of a running bash call; RUNS lines in warn, PASS lines in ok.
struct LiveOutput: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line)
                    .textStyle(.codeBlock)
                    .foregroundStyle(color(for: line))
                    .lineLimit(1)
                    .frame(height: 18)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(9)
        .background(XumColor.surfacePrimary, in: RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: XumMetrics.codeRadius, style: .continuous).strokeBorder(XumColor.border))
    }

    private var lines: [String] {
        Array(text.split(separator: "\n", omittingEmptySubsequences: true).suffix(6).map(String.init))
    }

    private func color(for line: String) -> Color {
        if line.contains("RUNS") { return XumColor.warning }
        if line.contains("PASS") { return XumColor.success }
        return XumColor.contentSecondary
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
