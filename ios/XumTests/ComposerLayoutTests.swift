import SwiftUI
import Testing
import UIKit
@testable import Xum

@MainActor
struct ComposerLayoutTests {
    private struct Host: View {
        @FocusState private var focused: Bool
        let prompt: String

        var body: some View {
            Composer(text: .constant(prompt), focused: $focused, agent: .constant("exec"),
                     modelId: .constant(AppModel.initialDefaultModel), thinking: .constant(.high),
                     placeholder: "Message", isStreaming: false, contextFraction: nil, onSend: {}, onStop: {})
                .environment(AppModel.shared)
                .environment(\.horizontalSizeClass, .regular)
                .environment(\.dynamicTypeSize, .large)
                .frame(width: 600)
        }
    }

    @Test func aWidePromptUsesTheSpaceAboveTheControls() throws {
        let host = UIHostingController(rootView: Host(prompt: "One\nTwo\nThree"))
        let size = host.sizeThatFits(in: CGSize(width: 600, height: CGFloat.infinity))
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: size)
        host.safeAreaRegions = []
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        func editor(in view: UIView) -> UITextView? {
            if let editor = view as? UITextView { return editor }
            return view.subviews.lazy.compactMap(editor).first
        }
        let input = try #require(editor(in: host.view))
        let frame = input.convert(input.bounds, to: host.view)
        #expect(frame.width > size.width * 0.9)
        #expect(size.height - frame.maxY >= XumMetrics.touchTarget)
    }
}
