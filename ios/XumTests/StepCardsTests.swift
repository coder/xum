import Foundation
import SwiftUI
import Testing
@testable import Xum

struct StepCardsTests {
    private func call(_ name: String, _ state: ToolState = .done, input: JSONValue = [:], output: JSONValue? = nil,
                      id: String = UUID().uuidString) -> ToolCall {
        ToolCall(id: id, name: name, input: input, output: output, state: state,
                 startedAt: Date(timeIntervalSince1970: 0), endedAt: state == .running ? nil : Date(timeIntervalSince1970: 42))
    }

    @Test func groupStateFailsOnlyOnAToolFailure() {
        #expect(StepGroupState.of([.done, .interrupted]) == .interrupted)
        #expect(StepGroupState.of([.interrupted, .failed]) == .failed)
        #expect(StepGroupState.of([.failed, .running]) == .running)
        #expect(StepGroupState.of([.done, .done]) == .done)
    }

    @Test func rowShowsOneTrailingValueByPriority() {
        #expect(ToolMeta.trailing(call("bash", .running)) == .running(since: Date(timeIntervalSince1970: 0)))
        #expect(ToolMeta.trailing(call("bash", .interrupted, output: ["output": "13 pass"])) == .state(.interrupted))
        #expect(ToolMeta.trailing(call("bash", output: ["output": " 13 pass\n 0 fail", "exitCode": 0])) == .tests("13 pass"))
        #expect(ToolMeta.trailing(call("bash", output: ["output": "ok"])) == .duration(42))
        #expect(ToolMeta.trailing(call("file_read")) == .read)
        let edit = call("file_edit_replace_string", input: ["path": "a.swift", "old_string": "a\nb", "new_string": "a\nc\nd"])
        #expect(ToolMeta.trailing(edit) == .diff(added: 2, removed: 1))
    }

    @Test func longGroupsHideAllButTheLastFiveRows() {
        #expect(StepWindow.hiddenCount(60, showAll: false) == 55)
        #expect(StepWindow.hiddenCount(60, showAll: true) == 0)
        #expect(StepWindow.hiddenCount(5, showAll: false) == 0)
    }

    @Test func aLoneCallRendersBareAndRunsOfTwoKeepTheCard() {
        let read = call("file_read")
        #expect(StepCardLayout.of([read]) == .bare(read))
        let poll = call("task_await", .running)
        #expect(StepCardLayout.of([poll]) == .bare(poll))
        let run = [call("bash", .running), call("file_read")]
        #expect(StepCardLayout.of(run) == .card)
        #expect(StepCardLayout.of([poll, call("task_await")]) == .card)
    }

    /// A running bash call's live output lives in the step detail sheet, not the card row: a
    /// block opening and closing under a row shifted the whole transcript every step (#8602).
    @MainActor
    @Test func aRunningBashRowShowsNoLiveOutputBlock() {
        func rowHeight(_ tool: ToolCall) -> CGFloat {
            UIHostingController(rootView: ToolRow(tool: tool))
                .sizeThatFits(in: CGSize(width: 370, height: CGFloat.infinity)).height
        }
        var streaming = call("bash", .running, input: ["script": "echo step"])
        streaming.liveOutput = "RUNS 1\nPASS 1\nmore output\n"
        #expect(rowHeight(streaming) == rowHeight(call("bash", .running, input: ["script": "echo step"])))
    }

    @Test func longCommandsKeepOnlyTheFirstLineInTheSummaryAndPreserveTheFullScript() {
        let script = "echo start\n" + String(repeating: "  echo 'a long command'\n", count: 500) + "echo end\n"
        for key in ["script", "command"] {
            let tool = call("bash", input: .object([key: .string(script)]))
            #expect(ToolMeta.summary(tool) == "echo start")
            #expect(StepText.command(tool) == script)
        }
    }

    @MainActor
    @Test(arguments: [375, 660])
    func longCommandsLeaveRoomToReadAndScrollOutput(width: Int) async throws {
        let script = String(repeating: "grep -n error build.log | head -50\n", count: 30)
        let output = String(repeating: String(repeating: "diagnostic ", count: 30) + "\n", count: 50)
        let tool = call("bash", input: ["script": .string(script)], output: ["output": .string(output), "exitCode": 0])
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 600)
        let host = UIHostingController(rootView: ToolDetailSheet(tool: tool).dynamicTypeSize(.large))
        host.safeAreaRegions = []
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        await Task.yield()
        host.view.layoutIfNeeded()
        func scrollView(in view: UIView) -> UIScrollView? {
            if let scroll = view as? UIScrollView { return scroll }
            return view.subviews.lazy.compactMap(scrollView).first
        }
        let scroll = try #require(scrollView(in: host.view))
        #expect(scroll.bounds.height >= window.bounds.height / 2)
        #expect(scroll.contentSize.height > scroll.bounds.height)
        #expect(scroll.contentSize.width <= scroll.bounds.width + 1)
    }

    @Test func detailOpensOnTheTabThatHasContent() {
        #expect(StepTab.tabs(for: "bash") == [.output, .command, .call])
        #expect(StepTab.tabs(for: "file_edit_insert") == [.diff, .file, .call])
        #expect(StepTab.tabs(for: "file_read") == [.file, .call])
        #expect(StepTab.tabs(for: "web_fetch") == [.result, .call])
    }

    @Test func snippetDiffHasNoLineNumbersOrHunk() {
        let edit = call("file_edit_replace_string", input: ["old_string": "x", "new_string": "y"])
        let lines = ToolMeta.diffLines(edit)
        #expect(lines.map(\.kind) == [.del, .add])
        #expect(lines.allSatisfy { $0.oldNumber == nil && $0.newNumber == nil })
    }

    @Test func resultDiffKeepsItsRealNumbers() {
        let diff = "--- a/f\n+++ b/f\n@@ -10,2 +10,2 @@\n ctx\n-old\n+new\n"
        let edit = call("file_edit_replace_string", input: ["old_string": "old", "new_string": "new"],
                        output: ["success": true, "diff": "[diff omitted]", "ui_only": ["file_edit": ["diff": .string(diff)]]])
        let lines = ToolMeta.diffLines(edit)
        #expect(lines.map(\.kind) == [.hunk, .context, .del, .add])
        #expect(lines[1].newNumber == 10)
        #expect(lines[2].oldNumber == 11)
        #expect(lines[3].newNumber == 11)
    }

    @Test func fileReadLinesKeepTheirNumbers() {
        let lines = StepFileLine.parse("12\tlet a = 1\n13\t\tb()\n", numbered: true)
        #expect(lines == [StepFileLine(number: 12, text: "let a = 1"), StepFileLine(number: 13, text: "\tb()")])
        #expect(StepFileLine.parse("12\tx", numbered: false).first?.number == nil)
    }

    @Test func askAboutThisAppendsAfterTheDraft() {
        #expect(StepText.appending("> ref", to: "") == "> ref\n\n")
        #expect(StepText.appending("> ref", to: "Look at this\n") == "Look at this\n\n> ref\n\n")
    }

    @Test func stepGroupMatchesTheCardAroundTheTool() {
        let a = call("bash", id: "a"), b = call("file_read", id: "b"), c = call("bash", id: "c")
        let todo = call("todo_write", id: "t")
        let m = ChatMessage(id: "m", role: .assistant, parts: [.tool(a), .tool(todo), .tool(b), .text(id: "x", "then"), .tool(c)])
        #expect(ToolMeta.stepGroup(containing: "b", in: [m]).map(\.id) == ["a", "b"])
        #expect(ToolMeta.stepGroup(containing: "c", in: [m]).map(\.id) == ["c"])
    }

    @Test func answeredQuestionsComeFromTheToolResult() {
        let questions: JSONValue = [["question": "Where?", "header": "Storage", "options": []], ["question": "When?", "header": "Time", "options": []]]
        let t = call("ask_user_question", input: ["questions": questions],
                     output: ["summary": "s", "ui_only": ["ask_user_question": ["questions": questions, "answers": ["Where?": "Disk", "When?": ""]]]])
        let answered = AnsweredQuestions(tool: t)
        #expect(answered?.items.map(\.header) == ["Storage", "Time"])
        #expect(answered?.items.map(\.answer) == ["Disk", ""])
        let legacy = call("ask_user_question", output: ["questions": questions, "answers": ["Where?": "Disk"]])
        #expect(AnsweredQuestions(tool: legacy)?.items.count == 1)
        #expect(AnsweredQuestions(tool: call("ask_user_question", .running)) == nil)
    }

    @Test func planSummaryReadsTitleAndTopLevelSteps() {
        let md = "# Persist the cursor\n\nIntro.\n\n1. Add it\n   - detail\n2. Write it\n```\n1. not a step\n```\n- [ ] Test it\n\n## Notes\n\n- not a step\n"
        let p = PlanCardSummary(markdown: md, inputTitle: nil, planPath: "/x/plan.md")
        #expect(p.title == "Persist the cursor")
        #expect(p.steps == ["Add it", "Write it", "Test it"])
        #expect(p.meta == "plan.md · 3 steps")
        #expect(PlanCardSummary(markdown: md, inputTitle: "Given", planPath: nil).title == "Given")
    }

    @Test func contextWithoutAKnownWindowHasNoPercentage() {
        #expect(ContextUse(tokens: 318_000, window: 1_000_000).percentLabel == "32% used")
        #expect(ContextUse(tokens: 318_000, window: nil).percentLabel == nil)
    }
}
