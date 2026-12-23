import Foundation

/// The question card's choices across pages; nothing is chosen until the user picks.
struct QuestionForm: Equatable {
    var index = 0
    var chosen: [Int: Set<Int>] = [:]
    var otherText: [Int: String] = [:]
    var skipped: Set<Int> = []

    func isChosen(_ q: Int, _ option: Int) -> Bool { chosen[q]?.contains(option) == true }

    private func typed(_ q: Int) -> String { (otherText[q] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    func hasAnswer(_ q: Int) -> Bool { !(chosen[q] ?? []).isEmpty || !typed(q).isEmpty }
    func canAdvance(_ q: Int) -> Bool { hasAnswer(q) || skipped.contains(q) }

    mutating func toggle(_ q: Int, option: Int, multi: Bool) {
        skipped.remove(q)
        if multi {
            chosen[q, default: []].formSymmetricDifference([option])
        } else {
            chosen[q] = [option]
            otherText[q] = nil
        }
    }

    /// In a single-select question the typed answer replaces the picked option, as on the web.
    mutating func setOther(_ q: Int, _ text: String, multi: Bool) {
        otherText[q] = text
        guard !typed(q).isEmpty else { return }
        skipped.remove(q)
        if !multi { chosen[q] = [] }
    }

    mutating func skip(_ q: Int) {
        chosen[q] = []
        otherText[q] = nil
        skipped.insert(q)
    }

    /// The answers in the web's shape: chosen labels joined with ", ", then the typed text; a
    /// skipped question answers "".
    func answers(_ questions: [PendingQuestion.Question]) -> QuestionAnswers {
        var out = QuestionAnswers()
        for (i, q) in questions.enumerated() {
            let picked = (chosen[i] ?? []).sorted().filter(q.options.indices.contains)
            let typedText = typed(i)
            var parts = picked.map { q.options[$0].label }
            if !typedText.isEmpty { parts.append(typedText) }
            out.answers[q.question] = parts.joined(separator: ", ")
            out.selections.append(.init(optionNumbers: picked.map { $0 + 1 }, otherText: typedText))
        }
        return out
    }

    static func isRecommended(_ label: String) -> Bool { label.contains("(Recommended)") }

    /// Hide the marker in the option row, but submit the original label.
    static func displayLabel(_ label: String) -> String {
        label
            .replacingOccurrences(of: " (Recommended)", with: "")
            .replacingOccurrences(of: "(Recommended)", with: "")
            .trimmingCharacters(in: .whitespaces)
    }
}

/// A submitted question card: the answers by question text (the tool result and metadata), and
/// per question the picked 1-based option numbers plus the user's own text, which a
/// message-delivered answer is built from (the web's buildAnswerSelections).
struct QuestionAnswers: Hashable, Sendable {
    struct Selection: Hashable, Sendable {
        var optionNumbers: [Int]
        var otherText: String
    }
    var answers: [String: String] = [:]
    var selections: [Selection] = []

    /// The web's buildAskUserQuestionAnswerMessage. SECURITY: question text and option labels are
    /// model-authored, so they never go into the user message: it names questions and options by
    /// number and carries only the text the user typed.
    func message(toolCallId: String) -> String {
        let lines = selections.enumerated().map { i, s -> String in
            var parts: [String] = []
            if !s.optionNumbers.isEmpty {
                parts.append("\(s.optionNumbers.count > 1 ? "options" : "option") \(s.optionNumbers.map(String.init).joined(separator: ", "))")
            }
            let other = s.otherText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !other.isEmpty { parts.append("other: \(JSONValue.string(other).prettyString)") }
            return "- Question \(i + 1): \(parts.isEmpty ? "skipped" : parts.joined(separator: "; "))"
        }
        return (["The user answered your ask_user_question (tool call \(toolCallId)). Questions and options are numbered as in that call:"]
                + lines + ["Revisit any work that assumed differently."]).joined(separator: "\n")
    }
}

/// The question card's collapse decision, web `useChainExpansion` parity: the header collapses the
/// card to one bar, and a question that arrives after the collapse re-opens it, so new questions
/// never stay hidden.
enum QuestionCardExpansion {
    static func isExpanded(collapsedOver: Set<String>?, openRowIds: Set<String>) -> Bool {
        guard let collapsedOver else { return true }
        return !openRowIds.isSubset(of: collapsedOver)
    }

    /// The collapse state after the open rows change: once nothing is open any more the collapse
    /// resets, so a later question starts expanded.
    static func pruned(collapsedOver: Set<String>?, openRowIds: Set<String>) -> Set<String>? {
        openRowIds.isEmpty ? nil : collapsedOver
    }
}
