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

    /// Issue #8351: the own answer is typed straight into the card, with no Other row to pick first.
    @Test func typedTextAnswersAndReplacesASingleChoice() {
        var f = QuestionForm()
        f.toggle(0, option: 0, multi: false)
        f.setOther(0, "  ", multi: false)
        #expect(f.answers(questions).answers["Where?"] == "Disk (Recommended)")
        f.setOther(0, " Redis ", multi: false)
        #expect(f.canAdvance(0))
        let a = f.answers(questions)
        #expect(a.answers["Where?"] == "Redis")
        #expect(a.selections[0] == .init(optionNumbers: [], otherText: "Redis"))
    }

    @Test func pickingASingleChoiceClearsTheTypedText() {
        var f = QuestionForm()
        f.setOther(0, "Redis", multi: false)
        f.toggle(0, option: 1, multi: false)
        #expect(f.otherText[0] ?? "" == "")
        #expect(f.answers(questions).selections[0] == .init(optionNumbers: [2], otherText: ""))
    }

    @Test func multiSelectJoinsLabelsThenTypedText() {
        var f = QuestionForm()
        f.toggle(1, option: 1, multi: true)
        f.setOther(1, "C", multi: true)
        f.toggle(1, option: 0, multi: true)
        let a = f.answers(questions)
        #expect(a.answers["Which?"] == "A, B, C")
        #expect(a.selections[1] == .init(optionNumbers: [1, 2], otherText: "C"))
    }

    @Test func skipClearsTheQuestionAndStillAllowsNextAfterBack() {
        var f = QuestionForm()
        f.toggle(0, option: 0, multi: false)
        f.setOther(1, "C", multi: true)
        f.skip(0)
        f.skip(1)
        #expect(f.canAdvance(0))
        #expect(f.answers(questions).answers["Where?"] == "")
        #expect(f.answers(questions).answers["Which?"] == "")
        #expect(f.otherText[1] ?? "" == "")
        f.toggle(0, option: 1, multi: false)
        #expect(f.answers(questions).answers["Where?"] == "Memory")
    }
}
