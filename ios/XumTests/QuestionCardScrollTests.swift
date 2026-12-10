import SwiftUI
import Testing
import UIKit
@testable import Xum

/// Issue #8350: the docked card scrolls its options inside itself, and moving to another question
/// kept that offset, so the next question opened at its last options with its text out of view.
@MainActor
struct QuestionCardScrollTests {
    @Observable final class Host {
        var form = QuestionForm()
    }

    private struct Card: View {
        let question: PendingQuestion
        @Bindable var host: Host
        var body: some View {
            VStack {
                Spacer(minLength: 0)
                QuestionCard(question: question, form: $host.form)
            }
        }
    }

    private nonisolated static func question(_ n: Int) -> JSONValue {
        let options: [JSONValue] = (1...6).map {
            ["label": .string("Option \($0) of question \(n)"),
             "description": "A description long enough to wrap over two or three lines, so six of them outgrow the card."]
        }
        return ["question": .string("Question \(n): which way should this go?"), "header": .string("Step \(n)"), "options": .array(options)]
    }

    private let question = PendingQuestion(tool: ToolCall(id: "ask", name: "ask_user_question",
                                                          input: ["questions": .array((1...3).map(question))], output: nil, state: .running))!

    private func scrollView(in view: UIView) -> UIScrollView? {
        if let s = view as? UIScrollView { return s }
        return view.subviews.lazy.compactMap(scrollView).first
    }

    private func settle() async throws {
        try await Task.sleep(for: .milliseconds(400))
    }

    /// Next and Skip step forward, Back steps back.
    @Test(arguments: [1, -1])
    func anotherQuestionOpensAtItsTop(step: Int) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let host = Host()
        host.form.index = 1
        window.rootViewController = UIHostingController(rootView: Card(question: question, host: host))
        window.isHidden = false
        defer { window.isHidden = true }
        try await settle()

        let scroll = try #require(scrollView(in: window))
        let top = -scroll.adjustedContentInset.top
        let bottom = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
        try #require(bottom - top > 100, "the options must outgrow the card")
        scroll.setContentOffset(CGPoint(x: 0, y: bottom), animated: false)
        try await settle()

        host.form.index += step
        try await settle()
        #expect(abs(scroll.contentOffset.y - top) < 1)
    }
}
