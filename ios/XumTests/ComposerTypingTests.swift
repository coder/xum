import SwiftUI
import Testing
import UIKit
@testable import Xum

@MainActor
struct ComposerTypingTests {
    private struct Host: View {
        @FocusState private var focused: Bool
        @State private var text = ""
        @State private var selection: TextSelection?

        var body: some View {
            VStack {
                Spacer()
                Composer(text: $text, focused: $focused, selection: $selection, agent: .constant("exec"),
                         modelId: .constant(AppModel.initialDefaultModel), thinking: .constant(.high),
                         placeholder: "Message", isStreaming: false, contextFraction: nil, maxLines: 3, onSend: {}, onStop: {})
                    .environment(AppModel.shared)
            }
        }
    }

    /// The field, focused, in a composer with a limit of three lines.
    private func typing(_ run: (UITextView) async throws -> Void) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 440, height: 660)
        window.rootViewController = UIHostingController(rootView: Host())
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func editor(in view: UIView) -> UITextView? {
            (view as? UITextView) ?? view.subviews.lazy.compactMap(editor).first
        }
        var field: UITextView?
        for _ in 0..<100 {
            field = editor(in: window)
            if field?.becomeFirstResponder() == true, field?.inlinePredictionType == .no { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let ready = try #require(field)
        // A predicted word's grey rest wraps before the typed text does, so the field would grow
        // and shrink with every key near the end of a line.
        #expect(ready.inlinePredictionType == .no)
        try await run(ready)
    }

    @Test func textWithinTheLineLimitNeverScrolls() async throws {
        try await typing { field in
            for c in "Btw when I type this with a fast pace, near the end of a line I see the text jumping up and down." {
                field.insertText(String(c))
                try await Task.sleep(for: .milliseconds(15))
                #expect(field.contentOffset.y == 0)
                #expect(field.contentSize.height <= field.bounds.height)
            }
        }
    }

    @Test func aNewLinePastTheLimitIsShownWholeAtOnce() async throws {
        try await typing { field in
            field.insertText("One\nTwo\nThree")
            try await Task.sleep(for: .milliseconds(200))
            for line in ["\nFour", "\nFive", "\nSix"] {
                field.insertText(line)
                // Shorter than the text view's own scroll animation.
                try await Task.sleep(for: .milliseconds(40))
                let caret = field.caretRect(for: try #require(field.selectedTextRange).end)
                #expect(caret.maxY <= field.contentOffset.y + field.bounds.height + 1)
            }
        }
    }
}
