import Testing
@testable import Xum

/// Issue #8502 follow-ups to #8492, matched against the web composer: the thinking label stays
/// visible while the model name truncates first (web ThinkingSelector.tsx:245+252 keeps the
/// thinking trigger `shrink-0` with a `min-w-[3ch]` label; web ModelSelector.tsx:442 truncates
/// the model label with `min-w-0 truncate`).
@MainActor
struct ComposerChipTests {
    @Test func theChipLadderAlwaysKeepsTheLevelAndTruncatesTheNameWhenTight() {
        let ladder = Composer.chipLadder
        // The first variant shows the whole chip: full name, loose gaps, level.
        #expect(ladder.first == .init(full: true, tight: false, showsLevel: true))
        // No rung drops the level: the web chip never loses the thinking label; a too-narrow
        // row falls back to the last rung, whose compressible name truncates under the real
        // proposal while the level (fixedSize) survives.
        #expect(ladder.allSatisfy { $0.showsLevel })
        // The fallback rung is tight and its name is compressible (full == false), so the
        // fallback render truncates the name instead of overflowing.
        #expect(ladder.last == .init(full: false, tight: true, showsLevel: true))
        // Every variant is distinct: ViewThatFits would otherwise always pick the first twin.
        #expect(Set(ladder).count == ladder.count)
    }
}
