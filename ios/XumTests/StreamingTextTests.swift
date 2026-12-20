import Testing
@testable import Xum

@MainActor
struct StreamingTextTests {
    @Test func smoothsBurstsWithoutRestartingOrRetypingHistory() {
        let history = "Already on screen. "
        let reveal = StreamingTextReveal(history, now: 0)
        let burst = history + String(repeating: "word ", count: 16)
        reveal.update(burst, now: 0.1)
        #expect(reveal.visible == history)
        for frame in 1...10 {
            let before = reveal.visible
            if frame == 4 { reveal.update(burst + "more", now: 0.2) }
            reveal.advance(by: 1.0 / 60)
            #expect(reveal.visible.hasPrefix(before))
            #expect(reveal.visible != before)
            #expect(burst.hasPrefix(reveal.visible))
        }
        for _ in 0..<120 { reveal.advance(by: 1.0 / 60) }
        #expect(reveal.caughtUp)
        #expect(reveal.visible == burst + "more")
    }

    @Test func rateFollowsElapsedTimeNotRefreshRate() {
        func shown(_ hz: Int) -> Int {
            let reveal = StreamingTextReveal("", now: 0)
            reveal.update(String(repeating: "a", count: 500), now: 0.1)
            for _ in 0..<hz / 2 { reveal.advance(by: 1 / Double(hz)) }
            return reveal.visible.count
        }
        #expect(abs(shown(60) - shown(120)) <= 2)
        #expect(abs(shown(60) - shown(30)) <= 2)
    }

    @Test func catchesUpWithFastInputAndCapsLongFrames() {
        let reveal = StreamingTextReveal("", now: 0)
        var text = ""
        for frame in 1...180 {
            if frame.isMultiple(of: 6) {
                text += String(repeating: "x", count: 32)
                reveal.update(text, now: Double(frame) / 60)
            }
            reveal.advance(by: 1.0 / 60)
        }
        #expect(text.count - reveal.visible.count < 60)
        text += String(repeating: "y", count: 5000)
        reveal.update(text, now: 4)
        let snapped = reveal.visible.count
        #expect(text.count - snapped <= 1024)
        reveal.advance(by: 1)
        #expect((1...48).contains(reveal.visible.count - snapped))
    }

    @Test func oversizedBlockReturnsToBatchedUpdatesWithoutDrainingOnFrames() {
        let reveal = StreamingTextReveal("", now: 0)
        reveal.update("Still typing a paragraph", now: 0.1)
        #expect(!reveal.caughtUp)
        let paragraph = "Still typing a paragraph" + String(repeating: "x", count: 21_000)
        reveal.update(paragraph, now: 0.2)
        #expect(reveal.caughtUp)
        reveal.update(paragraph + " more", now: 0.25)
        #expect(reveal.caughtUp)
        #expect(reveal.visible == paragraph + " more")
    }

    @Test func wholeGraphemesAndNoBankedIdleTime() {
        let reveal = StreamingTextReveal("", now: 0)
        reveal.advance(by: 20)
        let family = "👨‍👩‍👧‍👦"
        let text = family + "e\u{301}🇺🇸"
        reveal.update(text, now: 20)
        reveal.advance(by: 0.01)
        #expect(reveal.visible.isEmpty)
        reveal.advance(by: 0.02)
        #expect(reveal.visible == family + "é")
        reveal.advance(by: 1.0 / 60)
        #expect(reveal.visible == text)
        #expect(reveal.caughtUp)
    }

    @Test func extendingOrReplacingTheLastGraphemeDoesNotDuplicateIt() {
        let reveal = StreamingTextReveal("Cafe", now: 0)
        reveal.update("Cafe\u{301} ☕", now: 0.1)
        reveal.advance(by: 1)
        #expect(reveal.visible == "Café ☕")
        reveal.update("Café ☕ and tea", now: 0.2)
        reveal.advance(by: 1)
        #expect(reveal.visible == "Café ☕ and tea")
    }

    @Test func rewindDiscardsPendingTextEvenIfVisiblePrefixMatches() {
        let reveal = StreamingTextReveal("Try ", now: 0)
        reveal.update("Try the old response", now: 0.1)
        reveal.update("Try again", now: 0.2)
        reveal.advance(by: 0.5)
        #expect(reveal.visible == "Try again")
        #expect(reveal.caughtUp)
        reveal.update("", now: 0.3)
        #expect(reveal.visible.isEmpty)
    }
}
