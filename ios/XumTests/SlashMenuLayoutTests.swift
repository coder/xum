import SwiftUI
import Testing
import UIKit
@testable import Xum

/// Issue #8279: on the open Duo with the keyboard up, the menu pushed the composer behind the keyboard.
@MainActor
struct SlashMenuLayoutTests {
    private func rows(_ n: Int) -> [SlashSuggestion] {
        (0..<n).map { SlashSuggestion(id: "s\($0)", display: "$skill-\($0)", description: "Does thing \($0)", replacement: "$skill-\($0) ") }
    }

    private func height(_ view: some View) -> CGFloat {
        UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: 600, height: CGFloat.infinity)).height
    }

    @Test func aLongListScrollsInsideTheRoomItIsGiven() {
        #expect(height(SlashMenu(suggestions: rows(40), maxHeight: 180) { _ in }) == 180)
    }

    @Test func aShortListHugsItsRows() {
        let one = height(SlashMenu(suggestions: rows(1), maxHeight: 400) { _ in })
        #expect(one > 0 && one < 100)
    }

    @Test func theMenuNeverChangesTheComposersFootprint() {
        let composer = Color.clear.frame(height: 60)
        #expect(height(composer.menuAbove(focused: true, text: "/") { SlashMenu(suggestions: rows(40), maxHeight: 300) { _ in } }) == 60)
    }
}
