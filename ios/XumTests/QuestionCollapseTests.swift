import Foundation
import Testing
@testable import Xum

/// The question card's collapse decision (web `useChainExpansion` parity): the user collapses it
/// over the rows open then, the same rows keep it collapsed, a new row re-opens it, and once
/// nothing is open the collapse resets. Draft answers survive both directions of the toggle.
@MainActor
struct QuestionCollapseTests {
    private func store() -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
    }

    private func askStart(_ id: String, question: String, at ms: Double) -> JSONValue {
        .object([
            "type": "tool-call-start", "messageId": "m", "toolCallId": .string(id),
            "toolName": "ask_user_question",
            "args": .object([
                "questions": .array([.object([
                    "question": .string(question), "header": .string("Setup"),
                    "options": .array([.object(["label": .string("Postgres"), "description": .string("")])]),
                    "multiSelect": .bool(false),
                ])])]),
            "timestamp": .number(ms),
        ])
    }

    private func openStore(_ id: String, question: String = "Which database?") -> ChatStore {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "m", "model": "x", "startTime": 0, "historySequence": 1])
        s.apply(askStart(id, question: question, at: 1000))
        s.apply(["type": "caught-up"])
        return s
    }

    @Test func theCardStartsExpandedAndCollapsesOverTheOpenRows() {
        #expect(QuestionCardExpansion.isExpanded(collapsedOver: nil, openRowIds: ["q1"]))
        #expect(!QuestionCardExpansion.isExpanded(collapsedOver: ["q1"], openRowIds: ["q1"]))
    }

    @Test func theSameRowsKeepTheCardCollapsed() {
        let s = openStore("q1")
        s.toggleQuestionCollapse()
        #expect(s.questionCollapsedOver == ["q1"])
        #expect(s.pendingQuestion != nil)
        #expect(!QuestionCardExpansion.isExpanded(collapsedOver: s.questionCollapsedOver, openRowIds: s.openQuestionIds))
        // Toggling again re-expands.
        s.toggleQuestionCollapse()
        #expect(s.questionCollapsedOver == nil)
    }

    @Test func aNewQuestionRowReopensTheCard() {
        let s = openStore("q1")
        s.toggleQuestionCollapse()
        s.apply(askStart("q2", question: "Which host?", at: 2000))
        s.apply(["type": "caught-up"])
        #expect(s.openQuestionIds == ["q1", "q2"])
        #expect(QuestionCardExpansion.isExpanded(collapsedOver: s.questionCollapsedOver, openRowIds: s.openQuestionIds))
        // Collapsing again records the rows open now.
        s.toggleQuestionCollapse()
        #expect(s.questionCollapsedOver == ["q1", "q2"])
    }

    @Test func goingToTheComposerCollapsesTheCardOnlyWhileAQuestionIsOpen() {
        let s = openStore("q1")
        s.collapseQuestion()
        s.collapseQuestion()
        #expect(!s.questionExpanded)
        s.apply(askStart("q2", question: "Which host?", at: 2000))
        #expect(s.questionExpanded)
        let quiet = store()
        quiet.collapseQuestion()
        #expect(quiet.questionCollapsedOver == nil)
    }

    @Test func allRowsAnsweredResetsTheCollapse() {
        #expect(QuestionCardExpansion.pruned(collapsedOver: ["q1"], openRowIds: ["q1"]) == ["q1"])
        #expect(QuestionCardExpansion.pruned(collapsedOver: ["q1"], openRowIds: []) == nil)
        #expect(QuestionCardExpansion.isExpanded(collapsedOver: nil, openRowIds: ["q2"]))
    }

    @Test func draftAnswersSurviveTheCollapse() {
        let s = openStore("q1")
        var form = s.questionForms["q1"] ?? QuestionForm()
        form.toggle(0, option: 0, multi: false)
        s.questionForms["q1"] = form
        s.toggleQuestionCollapse()
        #expect(s.questionForms["q1"]?.hasAnswer(0) == true)
        s.toggleQuestionCollapse()
        #expect(s.questionForms["q1"]?.hasAnswer(0) == true)
    }
}