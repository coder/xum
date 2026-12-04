import Testing
@testable import Xum

struct QuestionFormTests {
    private let questions = [
        PendingQuestion.Question(question: "Where?", header: "Storage",
                                 options: [.init(label: "Disk (Recommended)", description: ""), .init(label: "Memory", description: "")],
                                 multiSelect: false),
        PendingQuestion.Question(question: "Which?", header: "Parts",
                                 options: [.init(label: "A", description: ""), .init(label: "B", description: "")], multiSelect: true),
    ]

    @Test func nothingIsChosenAtFirstAndNextWaitsForAnAnswer() {
        var f = QuestionForm()
        #expect(!f.canAdvance(0))
        f.toggle(0, option: 1, multi: false)
        #expect(f.canAdvance(0))
        #expect(f.answers(questions).answers["Where?"] == "Memory")
    }

    @Test func otherNeedsTextAndReplacesASingleChoice() {
        var f = QuestionForm()
        f.toggle(0, option: 0, multi: false)
        f.toggleOther(0, multi: false)
        #expect(!f.canAdvance(0))
        f.setOther(0, " Redis ")
        #expect(f.canAdvance(0))
        let a = f.answers(questions)
        #expect(a.answers["Where?"] == "Redis")
        #expect(a.selections[0] == .init(optionNumbers: [], otherText: "Redis"))
    }

    @Test func multiSelectJoinsLabelsThenTypedText() {
        var f = QuestionForm()
        f.toggle(1, option: 1, multi: true)
        f.toggle(1, option: 0, multi: true)
        f.toggleOther(1, multi: true)
        f.setOther(1, "C")
        let a = f.answers(questions)
        #expect(a.answers["Which?"] == "A, B, C")
        #expect(a.selections[1].optionNumbers == [1, 2])
    }

    @Test func skipClearsTheQuestionAndStillAllowsNextAfterBack() {
        var f = QuestionForm()
        f.toggle(0, option: 0, multi: false)
        f.skip(0)
        #expect(f.canAdvance(0))
        #expect(f.answers(questions).answers["Where?"] == "")
        f.toggle(0, option: 1, multi: false)
        #expect(f.answers(questions).answers["Where?"] == "Memory")
    }
}
