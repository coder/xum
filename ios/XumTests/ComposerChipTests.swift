import Testing
@testable import Xum

/// Issue #8502 follow-ups to #8492, matched against the web composer: the thinking label stays
/// visible while the model name truncates first (web ThinkingSelector.tsx:245+252 keeps the
/// thinking trigger `shrink-0` with a `min-w-[3ch]` label; web ModelSelector.tsx:442 truncates
/// the model label with `min-w-0 truncate`).
@MainActor
struct ComposerChipTests {
    @Test func theChipLadderTruncatesTheNameBeforeItDropsTheThinkingLevel() {
        let ladder = Composer.chipLadder
        // The first variant shows the whole chip: full name, loose gaps, level.
        #expect(ladder.first == .init(full: true, tight: false, showsLevel: true))
        // The name truncates while the level is still shown, before the level is dropped.
        let levelDroppedAt = ladder.firstIndex { !$0.showsLevel } ?? ladder.count
        #expect(ladder[..<levelDroppedAt].contains { !$0.full },
                "a truncated-name variant with the level shown comes before any level-less one")
        // The last resort still truncates.
        #expect(ladder.last?.showsLevel == false)
        #expect(ladder.last?.full == false)
        // Every variant is distinct: ViewThatFits would otherwise always pick the first twin.
        #expect(Set(ladder).count == ladder.count)
    }
}
