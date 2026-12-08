import Foundation
import Testing
@testable import Xum

struct ComposerFocusRequestsTests {
    @Test func aBlurRequestTakesTheFocusAway() {
        let old = ComposerFocusRequests()
        var new = old
        new.blur += 1
        #expect(ComposerFocusRequests.resolve(from: old, to: new) == false)
    }

    /// A button in the transcript or the side panel that focuses the composer (Revise, Ask
    /// About This) is also a tap there, which asks for a blur in the same update.
    @Test func aFocusRequestWinsOverABlurInTheSameUpdate() {
        let old = ComposerFocusRequests(focus: 2, blur: 5)
        let new = ComposerFocusRequests(focus: 3, blur: 6)
        #expect(ComposerFocusRequests.resolve(from: old, to: new) == true)
    }

    @Test func noNewRequestLeavesTheFocusAlone() {
        let same = ComposerFocusRequests(focus: 1, blur: 1)
        #expect(ComposerFocusRequests.resolve(from: same, to: same) == nil)
    }
}

struct ChatPanelContentTests {
    @Test func openingAToolStepTakesTheFocus() {
        #expect(ChatPanelContent(toolId: "a").takesFocus(from: ChatPanelContent()))
    }

    /// The side panel stays open on regular width while another row swaps its step.
    @Test func swappingTheShownStepTakesTheFocus() {
        #expect(ChatPanelContent(toolId: "b").takesFocus(from: ChatPanelContent(toolId: "a")))
    }

    @Test func openingTheActivityOrInfoPanelTakesTheFocus() {
        #expect(ChatPanelContent(activity: .todo).takesFocus(from: ChatPanelContent()))
        #expect(ChatPanelContent(activity: .bashes).takesFocus(from: ChatPanelContent(activity: .todo)))
        #expect(ChatPanelContent(info: true).takesFocus(from: ChatPanelContent()))
    }

    @Test func closingAPanelLeavesTheFocusAlone() {
        #expect(!ChatPanelContent().takesFocus(from: ChatPanelContent(toolId: "a")))
        #expect(!ChatPanelContent().takesFocus(from: ChatPanelContent(activity: .todo, info: true)))
        #expect(!ChatPanelContent(toolId: "a").takesFocus(from: ChatPanelContent(toolId: "a", info: true)))
    }

    @Test func anOpenPanelBecomingASheetTakesTheFocus() {
        #expect(ChatPanelContent(toolId: "a", sheet: true).takesFocus(from: ChatPanelContent(toolId: "a")))
        #expect(ChatPanelContent(info: true, sheet: true).takesFocus(from: ChatPanelContent(info: true)))
        #expect(!ChatPanelContent(sheet: true).takesFocus(from: ChatPanelContent()))
        #expect(!ChatPanelContent(toolId: "a").takesFocus(from: ChatPanelContent(toolId: "a", sheet: true)))
    }
}

@MainActor
struct ComposerFocusRequesterTests {
    private func afterTheTap() async {
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
    }

    @Test func aBlurLandsAfterTheTapThatAskedForIt() async {
        let requester = ComposerFocusRequester()
        requester.blur()
        #expect(requester.requests.blur == 0)
        await afterTheTap()
        #expect(requester.requests == ComposerFocusRequests(focus: 0, blur: 1))
    }

    /// Ask About This in the side panel focuses the composer from a tap that also blurs it.
    @Test func aFocusFromTheSameTapCancelsItsBlur() async {
        let requester = ComposerFocusRequester()
        requester.blur()
        requester.focus()
        await afterTheTap()
        #expect(requester.requests == ComposerFocusRequests(focus: 1, blur: 0))
    }
}
