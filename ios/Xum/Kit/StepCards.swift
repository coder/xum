import Foundation

/// The state a steps card's header reads (docs/02 §3.2). Failed only when a tool reported a
/// failure; a group cut short by Stop or a stream abort is Interrupted.
enum StepGroupState: Equatable {
    case running, done, interrupted, failed

    static func of(_ states: [ToolState]) -> StepGroupState {
        if states.contains(.running) { return .running }
        if states.contains(.failed) { return .failed }
        if states.contains(.interrupted) { return .interrupted }
        return .done
    }

    var label: String {
        switch self {
        case .running: "Running"
        case .done: "Done"
        case .interrupted: "Interrupted"
        case .failed: "Failed"
        }
    }
}

extension ToolState {
    var label: String {
        switch self {
        case .running: "Running"
        case .done: "Done"
        case .interrupted: "Interrupted"
        case .failed: "Failed"
        }
    }
}

/// What a step row shows on its right: exactly one value.
enum StepTrailing: Equatable {
    case running(since: Date?)
    case state(ToolState)
    case diff(added: Int, removed: Int)
    case tests(String)
    case read
    case duration(TimeInterval)
    case none
}

enum StepKind: Equatable {
    case command, read, edit, other

    static func of(_ name: String) -> StepKind {
        if name == "bash" { return .command }
        if name == "file_read" { return .read }
        if name.hasPrefix("file_edit") || name.hasPrefix("file_write") || name == "write" { return .edit }
        return .other
    }
}

/// A lone call renders as its row: a header and chevron over one row save nothing (#8440).
enum StepCardLayout: Equatable {
    case bare(ToolCall)
    case card

    static func of(_ tools: [ToolCall]) -> StepCardLayout {
        if tools.count == 1, let only = tools.first { return .bare(only) }
        return .card
    }
}

/// The groups of a turn that collapse into "Show N earlier steps".
enum StepWindow {
    static let shownRows = 5

    /// How many of `count` rows hide behind the "Show N earlier steps" row.
    static func hiddenCount(_ count: Int, showAll: Bool) -> Int {
        showAll ? 0 : max(0, count - shownRows)
    }

    static func earlierLabel(_ hidden: Int) -> String {
        hidden == 1 ? "Show 1 earlier step" : "Show \(hidden) earlier steps"
    }
}

/// Step detail tabs (docs/02 §9); the first is the one the detail opens on.
enum StepTab: String, CaseIterable {
    case output = "Output"
    case command = "Command"
    case diff = "Diff"
    case file = "File"
    case result = "Result"
    case call = "Call"

    static func tabs(for name: String) -> [StepTab] {
        switch StepKind.of(name) {
        case .command: [.output, .command, .call]
        case .edit: [.diff, .file, .call]
        case .read: [.file, .call]
        case .other: [.result, .call]
        }
    }
}

/// One line of a diff. Line numbers are only set when the tool result carried a real hunk:
/// an edit's snippet has no position in the file (docs/02 §9).
struct StepDiffLine: Equatable {
    enum Kind: Equatable { case hunk, context, add, del }
    var kind: Kind
    var text: String
    var oldNumber: Int?
    var newNumber: Int?
}

enum StepDiff {
    /// A unified diff (the edit tools' `diff`), with the numbers its hunk headers give.
    static func parseUnified(_ diff: String) -> [StepDiffLine] {
        var out: [StepDiffLine] = []
        var old = 0, new = 0, inHunk = false
        for line in diff.components(separatedBy: "\n") {
            if let m = line.firstMatch(of: /^@@ -([0-9]+)(?:,[0-9]+)? \+([0-9]+)(?:,[0-9]+)? @@/) {
                old = Int(m.1) ?? 0
                new = Int(m.2) ?? 0
                inHunk = true
                out.append(StepDiffLine(kind: .hunk, text: line))
                continue
            }
            guard inHunk else { continue }
            if line.hasPrefix("+") {
                out.append(StepDiffLine(kind: .add, text: String(line.dropFirst()), newNumber: new))
                new += 1
            } else if line.hasPrefix("-") {
                out.append(StepDiffLine(kind: .del, text: String(line.dropFirst()), oldNumber: old))
                old += 1
            } else if line.hasPrefix(" ") {
                out.append(StepDiffLine(kind: .context, text: String(line.dropFirst()), oldNumber: old, newNumber: new))
                old += 1
                new += 1
            } else if line.hasPrefix("\\") {
                continue
            } else {
                inHunk = false
            }
        }
        return out
    }

    /// The snippet diff of an edit's own before and after text: no numbers and no hunk header.
    static func snippet(old: String, new: String) -> [StepDiffLine] {
        Diff.build(old: old, new: new).map { l in
            let kind: StepDiffLine.Kind = switch l.kind {
            case .context: .context
            case .add: .add
            case .del: .del
            }
            return StepDiffLine(kind: kind, text: l.text)
        }
    }

    static func text(_ lines: [StepDiffLine]) -> String {
        lines.map { l in
            switch l.kind {
            case .hunk: l.text
            case .context: " " + l.text
            case .add: "+" + l.text
            case .del: "-" + l.text
            }
        }.joined(separator: "\n")
    }
}

/// One line of a file shown in the File tab, with its line number when the tool gave one.
struct StepFileLine: Equatable {
    var number: Int?
    var text: String

    /// file_read prefixes every line with `<line_number>\t`; other text has no numbers.
    static func parse(_ text: String, numbered: Bool) -> [StepFileLine] {
        var lines = text.components(separatedBy: "\n")
        if lines.last?.isEmpty == true { lines.removeLast() }
        return lines.map { line in
            if numbered, let tab = line.firstIndex(of: "\t"), let n = Int(line[..<tab]) {
                return StepFileLine(number: n, text: String(line[line.index(after: tab)...]))
            }
            return StepFileLine(number: nil, text: line)
        }
    }
}

enum StepText {
    static func command(_ t: ToolCall) -> String {
        t.input["script"]?.string ?? t.input["command"]?.string ?? ""
    }

    /// A tool result's main text: bash `output`, a read's `content`, else the shared fallback.
    static func output(_ output: JSONValue?) -> String {
        guard let output, !output.isNull else { return "" }
        if let s = output.string { return s }
        if let o = output["output"]?.string {
            if let e = output["error"]?.string, !e.isEmpty, !o.contains(e) { return o.isEmpty ? e : o + "\n" + e }
            return o
        }
        if let e = output["error"]?.string { return e }
        return ChatFormat.outputText(output)
    }

    static func exitCode(_ t: ToolCall) -> Int? {
        guard t.name == "bash" else { return nil }
        return t.output?["exitCode"]?.int
    }

    /// The edit tools' real unified diff: the UI copy (`ui_only.file_edit.diff`) survives when
    /// the model's copy was omitted from context.
    static func unifiedDiff(_ t: ToolCall) -> String? {
        let candidates = [t.output?["ui_only"]?["file_edit"]?["diff"]?.string, t.output?["diff"]?.string]
        return candidates.compactMap { $0 }.first { $0.contains("@@ -") }
    }

    /// The quoted reference Ask About This adds to the composer.
    static func askReference(_ t: ToolCall) -> String {
        let target = ToolMeta.summary(t)
        return "> \(t.name) `\(target.replacingOccurrences(of: "`", with: "'"))`"
    }

    /// Appends, never replaces: what the user already typed stays first (docs/02 §9).
    static func appending(_ reference: String, to draft: String) -> String {
        let kept = draft.replacing(/\s+$/, with: "")
        return kept.isEmpty ? reference + "\n\n" : kept + "\n\n" + reference + "\n\n"
    }
}

/// `ask_user_question` calls that have their answers: the transcript's "You answered" line.
struct AnsweredQuestions: Equatable {
    struct Item: Equatable {
        var header: String
        var question: String
        var answer: String
    }
    var items: [Item]

    /// The answers the tool result carries (`ui_only.ask_user_question`, or the legacy result
    /// shape), as the web's AskUserQuestionToolCall reads them.
    init?(tool: ToolCall) {
        guard tool.name == "ask_user_question", let output = tool.output else { return nil }
        let unwrapped = output["type"]?.string == "json" ? (output["value"] ?? output) : output
        guard let payload = unwrapped["ui_only"]?["ask_user_question"] ?? (unwrapped["questions"] != nil ? unwrapped : nil),
              let answers = payload["answers"]?.object, !answers.isEmpty else { return nil }
        let questions = payload["questions"]?.array ?? tool.input["questions"]?.array ?? []
        var items: [Item] = []
        for q in questions {
            guard let text = q["question"]?.string, let answer = answers[text]?.string else { continue }
            items.append(Item(header: q["header"]?.string ?? "", question: text, answer: answer))
        }
        for (text, value) in answers.sorted(by: { $0.key < $1.key }) where !items.contains(where: { $0.question == text }) {
            items.append(Item(header: "", question: text, answer: value.string ?? ""))
        }
        guard !items.isEmpty else { return nil }
        self.items = items
    }

    var summary: String { items.count == 1 ? "You answered 1 question" : "You answered \(items.count) questions" }
}

/// The plan card's reading of a plan: title, the steps it lists, its file name.
struct PlanCardSummary: Equatable {
    var title: String
    var steps: [String]
    var fileName: String?

    init(markdown: String, inputTitle: String?, planPath: String?) {
        fileName = planPath.map { URL(fileURLWithPath: $0).lastPathComponent }
        var heading: String?
        var steps: [String] = []
        var inFence = false
        for raw in markdown.components(separatedBy: "\n") {
            let t = raw.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") { inFence.toggle(); continue }
            if inFence { continue }
            if heading == nil, t.hasPrefix("# ") {
                heading = String(t.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                continue
            }
            // The steps are the plan's first list: a later section's list is notes, not steps.
            if t.hasPrefix("#"), !steps.isEmpty { break }
            // Top-level list items only: nested ones are details of a step.
            guard raw.first.map({ !$0.isWhitespace }) ?? false else { continue }
            if let m = t.firstMatch(of: /^[0-9]+[.)]\s+(.*)$/) {
                steps.append(String(m.1))
            } else if t.hasPrefix("- ") || t.hasPrefix("* ") {
                let item = String(t.dropFirst(2))
                steps.append(item.replacing(/^\[[ xX]\]\s+/, with: ""))
            }
        }
        if let inputTitle, !inputTitle.isEmpty {
            title = inputTitle
        } else {
            title = heading ?? fileName ?? "Plan"
        }
        self.steps = steps
    }

    var meta: String? {
        var parts: [String] = []
        if let fileName { parts.append(fileName) }
        if !steps.isEmpty { parts.append(steps.count == 1 ? "1 step" : "\(steps.count) steps") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// Workspace info's "Runs on": where it runs, then its isolation (docs/03 §3's two axes).
enum RunsOn {
    static func label(_ runtime: RuntimeKind) -> String {
        switch runtime {
        case .worktree: "Local · Worktree"
        case .local: "Local"
        case .docker: "Local · Docker"
        case .devcontainer: "Local · Dev container"
        case .ssh: "SSH"
        case .coder: "Coder"
        case .unknown: "Unknown"
        }
    }
}

/// The context card: a percentage only when the model's window is known (docs/02 §10).
struct ContextUse: Equatable {
    var tokens: Int
    var window: Int?

    var fraction: Double? { window.map { min(1, Double(tokens) / Double(max($0, 1))) } }
    var percentLabel: String? { fraction.map { "\(Int(($0 * 100).rounded()))% used" } }
}

extension Array where Element == ToolCall {
    var stepSpan: TimeInterval? {
        guard let first = compactMap(\.startedAt).min(),
              let last = compactMap({ $0.state == .running ? Date() : $0.endedAt }).max() else { return nil }
        return Swift.max(0, last.timeIntervalSince(first))
    }
}
