import SwiftUI
import Testing
import UIKit
@testable import Xum

/// Issue #8351: the own answer hid behind an "Other" row, and once picked that row and a one-line
/// field were all a short docked card had room for.
@MainActor
struct QuestionCardOwnAnswerTests {
    @Observable final class Host {
        var form = QuestionForm()
    }

    private struct Card: View {
        let question: PendingQuestion
        @Bindable var host: Host
        let room: CGFloat
        var body: some View {
            VStack {
                Spacer(minLength: 0)
                QuestionCard(question: question, form: $host.form, maxHeight: room)
            }
        }
    }

    private let question = PendingQuestion(tool: ToolCall(id: "ask", name: "ask_user_question", input: [
        "questions": [[
            "question": "Where should the counter live?", "header": "Storage",
            "options": [["label": "Disk", "description": "Survives a restart."], ["label": "Memory", "description": "Gone on restart."]],
        ]],
    ], output: nil, state: .running))!

    private func views<T: UIView>(_ type: T.Type, in view: UIView) -> [T] {
        ((view as? T).map { [$0] } ?? []) + view.subviews.flatMap { views(type, in: $0) }
    }

    private func settle() async throws {
        try await Task.sleep(for: .milliseconds(400))
    }

    /// The room the chat leaves the docked card: a phone with the keyboard up, and the Duo cover's.
    @Test(arguments: [260, 200] as [CGFloat])
    func theFieldShowsAtFirstAndGrowsWithItsTextInView(room: CGFloat) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let host = Host()
        window.rootViewController = UIHostingController(rootView: Card(question: question, host: host, room: room))
        window.isHidden = false
        defer { window.isHidden = true }
        try await settle()

        let field = try #require(views(UITextView.self, in: window).first, "the own-answer field is in the card from the start")
        let scroll = try #require(views(UIScrollView.self, in: window).first { !($0 is UITextView) })
        let oneLine = field.bounds.height

        field.becomeFirstResponder()
        field.insertText(String(repeating: "every instance shares one count ", count: 8))
        try await settle()

        #expect(field.bounds.height > oneLine + 10, "the field grows with its text")
        let shown = scroll.convert(scroll.bounds, to: window)
        let frame = field.convert(field.bounds, to: window)
        #expect(frame.minY >= shown.minY - 1 && frame.maxY <= shown.maxY + 1, "the whole field is in view while typing")
    }
}
