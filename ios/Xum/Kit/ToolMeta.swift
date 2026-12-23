import Foundation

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
        if t.name == "bash" { return ChatFormat.firstLine(StepText.command(t)) }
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

    static func activityTitle(_ tool: ToolCall, mode: BashSummaryMode) -> String {
        if tool.name == "bash" {
            switch BashCollapsedSummary.of(tool, mode: mode) {
            case .intent(let title), .intentCommand(let title, _): return title
            case .command(let command): return ChatFormat.firstLine(command)
            }
        }
        return ToolHeadline.of(tool)?.title ?? summary(tool)
    }

    /// Before and after text of a file edit or write; a write's `content` replaces nothing. A
    /// failed call changed nothing, so it has none.
    static func editTexts(_ t: ToolCall) -> (old: String, new: String)? {
        guard StepKind.of(t.name) == .edit, t.state != .failed else { return nil }
        return (t.input["old_string"]?.string ?? "", t.input["new_string"]?.string ?? t.input["content"]?.string ?? "")
    }

    /// The edit's diff: the result's real hunks when it has them, else the snippet's own.
    static func diffLines(_ t: ToolCall) -> [StepDiffLine] {
        guard let texts = editTexts(t) else { return [] }
        if let unified = StepText.unifiedDiff(t) {
            let lines = StepDiff.parseUnified(unified)
            if !lines.isEmpty { return lines }
        }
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

    /// VoiceOver reads a row as "<tool>, <target>, <state>".
    static func accessibilityLabel(_ t: ToolCall, bashSummaryMode: BashSummaryMode = .command) -> String {
        if let h = ToolHeadline.of(t) { return ([h.title] + [h.detail].compactMap { $0 } + [t.state.label]).joined(separator: ", ") }
        guard t.name == "bash" else { return "\(t.name), \(summary(t)), \(t.state.label)" }
        let shown = switch BashCollapsedSummary.of(t, mode: bashSummaryMode) {
        case .intentCommand(let intent, let command): [intent, ChatFormat.firstLine(command)]
        case .intent(let intent): [intent]
        case .command(let command): [ChatFormat.firstLine(command)]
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
