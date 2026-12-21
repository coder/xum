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
            Composer(text: .constant(prompt), focused: $focused, selection: .constant(nil), agent: .constant("exec"),
                     modelId: .constant(AppModel.initialDefaultModel), thinking: .constant(.high),
                     placeholder: "Message", isStreaming: false, contextFraction: nil, onSend: {}, onStop: {})
                .environment(AppModel.shared)
                .environment(\.horizontalSizeClass, .regular)
                .environment(\.dynamicTypeSize, .large)
                .readableBottomColumn()
        }
    }

    @Test func newlineGrowsTheComposerUntilTheLineLimit() {
        func height(_ prompt: String) -> CGFloat {
            let host = UIHostingController(rootView: Host(prompt: prompt).frame(width: 600))
            return host.sizeThatFits(in: CGSize(width: 600, height: CGFloat.infinity)).height
        }
        #expect(height("One\n") > height("One"))
        let sixLines = "One\nTwo\nThree\nFour\nFive\nSix"
        #expect(height(sixLines) > height("One\nTwo"))
        #expect(height(sixLines + "\nSeven") == height(sixLines))
    }

    @Test(arguments: [(466.0, 442.0), (600.0, 576.0), (1006.0, 720.0)])
    func aWidePromptUsesTheSpaceAboveTheControls(pane: CGFloat, column: CGFloat) throws {
        let host = UIHostingController(rootView: Host(prompt: "One\nTwo\nThree").frame(width: pane))
        let size = host.sizeThatFits(in: CGSize(width: pane, height: CGFloat.infinity))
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
        #expect(frame.width > column * 0.9 && frame.width <= column)
        #expect(abs(frame.midX - pane / 2) <= 1)
        #expect(size.height - frame.maxY >= XumMetrics.touchTarget)
    }
}
