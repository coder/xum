import CoreGraphics
import Testing
@testable import Xum

/// A transcript laid out top to bottom from real heights, as the collection view is after
/// `layoutIfNeeded`.
@MainActor
private final class FakeViewport: TranscriptViewport {
    var rows: [(id: String, height: CGFloat)]
    var offset: CGFloat = 0
    var viewportHeight: CGFloat = 800
    var insetTop: CGFloat = 100
    var insetBottom: CGFloat = 120
    var live: Set<String> = []
    private(set) var endSlack: CGFloat = 0
    private(set) var animatedTo: CGFloat?
    static let spacing: CGFloat = 14

    init(_ heights: [CGFloat]) {
        rows = heights.enumerated().map { ("r\($0.offset)", $0.element) }
    }

    var frames: [(id: String, frame: CGRect)] {
        var y: CGFloat = 0
        return rows.map { row in
            defer { y += row.height + Self.spacing }
            return (row.id, CGRect(x: 0, y: y, width: 390, height: row.height))
        }
    }

    var geometry: TranscriptScrollGeometry {
        let content = frames.last.map { $0.frame.maxY } ?? 0
        return TranscriptScrollGeometry(offset: offset, contentHeight: content, viewportHeight: viewportHeight,
                                        insetTop: insetTop, insetBottom: insetBottom + endSlack)
    }

    func setOffset(_ offset: CGFloat, animated: Bool) {
        if animated { animatedTo = offset }
        self.offset = offset
    }

    func layoutNow() {}
    func frame(ofItem id: String) -> CGRect? { frames.first { $0.id == id }?.frame }

    func laidOutItems() -> [(id: String, frame: CGRect)] {
        let g = geometry
        return frames.filter { $0.frame.maxY > g.offset && $0.frame.minY < g.offset + g.viewportHeight }
    }

    func isLiveItem(_ id: String) -> Bool { live.contains(id) }
    func setEndSlack(_ slack: CGFloat) { endSlack = slack }

    func resize(_ id: String, to height: CGFloat) {
        rows = rows.map { $0.id == id ? (id, height) : $0 }
    }

    /// Where a row sits on screen.
    func screenY(_ id: String) -> CGFloat { frame(ofItem: id)!.minY - offset }

    /// Where a row's top sits below the top of the visible area.
    func distanceFromTop(_ id: String) -> CGFloat { frame(ofItem: id)!.minY - geometry.visibleTop }
}

@MainActor
struct TranscriptScrollerTests {
    private func make(_ heights: [CGFloat]) -> (TranscriptScroller, FakeViewport) {
        let viewport = FakeViewport(heights)
        let scroller = TranscriptScroller()
        scroller.viewport = viewport
        scroller.settle()
        return (scroller, viewport)
    }

    @Test func opensAtTheRealEnd() {
        let (scroller, viewport) = make([200, 9_449, 60])
        #expect(scroller.mode == .following)
        #expect(viewport.offset == viewport.geometry.maxOffset)
        #expect(viewport.geometry.distanceToEnd == 0)
    }

    /// The blank-chat case: a short row lands under a reply far taller than the screen. The
    /// end is computed from real heights, so the new row is on screen.
    @Test func followingKeepsANewRowUnderATallReplyInView() throws {
        let (scroller, viewport) = make([200, 9_449])
        viewport.rows.append((id: "user", height: 44))
        scroller.layoutDidChange()
        let frame = try #require(viewport.frame(ofItem: "user"))
        let g = viewport.geometry
        #expect(frame.minY >= g.visibleTop && frame.maxY <= g.visibleTop + g.visibleHeight)
    }

    @Test func aDragUpStopsFollowingAndHoldsTheRowBeingRead() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        let before = viewport.offset
        viewport.offset -= 400
        scroller.userDidScroll(from: before, isDragging: true)
        guard case .reading(let id, _) = scroller.mode else {
            Issue.record("still following")
            return
        }
        let distance = viewport.distanceFromTop(id)
        // A streamed reply grows below: the row being read does not move.
        viewport.rows[9].height += 500
        scroller.layoutDidChange()
        #expect(viewport.distanceFromTop(id) == distance)
    }

    /// Away from the end (an animation on its way there), only a drag that moves up leaves
    /// following: a drag down or a fling does not.
    @Test func onlyADragUpLeavesFollowing() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        viewport.offset -= 300
        scroller.userDidScroll(from: viewport.offset - 50, isDragging: true)
        #expect(scroller.mode == .following)
        scroller.userDidScroll(from: viewport.offset + 50, isDragging: false)
        #expect(scroller.mode == .following)
        scroller.userDidScroll(from: viewport.offset + 50, isDragging: true)
        #expect(scroller.mode != .following)
    }

    @Test func jumpToEndIsOfferedOnlyWhileOffTheEnd() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        #expect(!scroller.offersJumpToEnd)
        let end = viewport.offset
        viewport.offset -= 600
        scroller.userDidScroll(from: end, isDragging: true)
        #expect(scroller.offersJumpToEnd)
        scroller.scrollToEnd(animated: true)
        #expect(!scroller.offersJumpToEnd)
        #expect(viewport.animatedTo == viewport.geometry.maxOffset)
    }

    /// A toggle at the end stops following without leaving the end; output arriving below the
    /// held row then puts the end out of sight.
    @Test func jumpToEndIsOfferedOnceContentGrowsBelowAHeldRow() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        scroller.userToggled("r9", revealEnd: false)
        #expect(scroller.mode != .following)
        #expect(!scroller.offersJumpToEnd)
        viewport.rows.append(("r10", 500))
        scroller.layoutDidChange()
        #expect(scroller.offersJumpToEnd)
    }

    @Test func reachingTheEndByHandResumesFollowing() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        let end = viewport.offset
        viewport.offset -= 600
        scroller.userDidScroll(from: end, isDragging: true)
        #expect(scroller.mode != .following)
        viewport.offset = end - 1
        scroller.userDidScroll(from: end - 600, isDragging: true)
        #expect(scroller.mode == .following)
    }

    /// Load older: the page lands above the row being read, which stays put.
    @Test func olderMessagesPrependedAboveKeepTheReadersPlace() {
        let (scroller, viewport) = make([120, 300, 300])
        scroller.holdPlace()
        guard case .reading(let id, _) = scroller.mode else {
            Issue.record("still following")
            return
        }
        let distance = viewport.distanceFromTop(id)
        viewport.rows.insert(contentsOf: [(id: "old0", height: CGFloat(400)), (id: "old1", height: CGFloat(2_000))], at: 0)
        scroller.layoutDidChange()
        #expect(viewport.distanceFromTop(id) == distance)
    }

    /// The keyboard (or a taller composer) raises the bottom inset.
    @Test func aLargerBottomInsetKeepsTheEndOrTheRowInPlace() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        viewport.insetBottom = 420
        scroller.layoutDidChange()
        #expect(viewport.geometry.distanceToEnd == 0)

        viewport.offset -= 900
        scroller.userDidScroll(from: viewport.offset + 900, isDragging: true)
        guard case .reading(let id, _) = scroller.mode else {
            Issue.record("still following")
            return
        }
        let distance = viewport.distanceFromTop(id)
        viewport.insetBottom = 120
        scroller.layoutDidChange()
        #expect(viewport.distanceFromTop(id) == distance)
    }

    /// Rotation: every row reflows to a new height and the viewport changes size.
    @Test func aBoundsChangeWhileFollowingStaysAtTheEnd() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 10))
        viewport.viewportHeight = 390
        viewport.rows = viewport.rows.map { ($0.id, $0.height * 0.6) }
        scroller.layoutDidChange()
        #expect(viewport.geometry.distanceToEnd == 0)
    }

    /// A row taller than the screen that changes height (a late image near its end): the edge
    /// nearer to what is read stays put, unless it is the streaming answer, whose top stays.
    @Test func aTallAnchorRowKeepsTheNearerEdge() {
        let (scroller, viewport) = make([200, 3_000, 200])
        // Read the tall row's lower part: its top is far above, its bottom near.
        viewport.offset = 2_300
        scroller.userDidScroll(from: 2_400, isDragging: true)
        guard case .reading("r1", _) = scroller.mode else {
            Issue.record("expected the tall row as the anchor, got \(scroller.mode)")
            return
        }
        let bottom = viewport.frame(ofItem: "r1")!.maxY - viewport.geometry.visibleTop
        viewport.rows[1].height += 250
        scroller.layoutDidChange()
        #expect(viewport.frame(ofItem: "r1")!.maxY - viewport.geometry.visibleTop == bottom)

        viewport.live = ["r1"]
        let top = viewport.distanceFromTop("r1")
        viewport.rows[1].height += 250
        scroller.layoutDidChange()
        #expect(viewport.distanceFromTop("r1") == top)
    }

    @Test func contentShrinkingBelowTheAnchorClampsAtTheEnd() {
        let (scroller, viewport) = make([300, 300, 300, 2_000])
        viewport.offset = 900
        scroller.userDidScroll(from: 1_000, isDragging: true)
        #expect(scroller.mode == .reading(anchorID: "r3", distanceFromTop: -58))
        // A collapsed card: the row being read cannot keep its top where it was.
        viewport.rows[3].height = 100
        scroller.layoutDidChange()
        #expect(viewport.offset == viewport.geometry.maxOffset)
    }

    @Test func scrollToEndJumpsALongWayThenAnimatesTheLastScreen() {
        let (scroller, viewport) = make(Array(repeating: 300, count: 40))
        viewport.offset = 0
        scroller.userDidScroll(from: 100, isDragging: true)
        scroller.scrollToEnd(animated: true)
        #expect(scroller.mode == .following)
        #expect(viewport.animatedTo == viewport.geometry.maxOffset)
    }

    /// A row is measured from its second pin on, so it streams for two passes first.
    private func stream(_ id: String, _ scroller: TranscriptScroller, _ viewport: FakeViewport) {
        viewport.live = [id]
        scroller.liveRows = [id]
        scroller.layoutDidChange()
        scroller.layoutDidChange()
    }

    /// The tool-call flash: a finished command's output closes and the next one's opens a frame
    /// later. The rows above stay where they are through both.
    @Test func aStreamingRowThatShrinksAndGrowsBackLeavesTheRowsAboveInPlace() {
        let (scroller, viewport) = make([200, 900, 300])
        stream("r2", scroller, viewport)
        let above = viewport.screenY("r1")

        viewport.resize("r2", to: 250)
        scroller.layoutDidChange()
        #expect(viewport.screenY("r1") == above)
        #expect(viewport.geometry.distanceToEnd == 0)

        viewport.resize("r2", to: 320)
        scroller.layoutDidChange()
        #expect(viewport.screenY("r1") == above - 20)
        #expect(scroller.endSlack == 0)
        #expect(viewport.offset == viewport.geometry.maxOffset)
    }

    @Test func aShrinkOutsideTheStreamingRowKeepsTheLastRowAtTheEnd() {
        let (scroller, viewport) = make([200, 900, 300, 40])
        stream("r2", scroller, viewport)
        let above = viewport.screenY("r1")
        // The status line under the answer goes away while it still streams.
        viewport.rows.removeLast()
        scroller.layoutDidChange()
        #expect(scroller.endSlack == 0)
        #expect(viewport.screenY("r1") == above + 54)
    }

    @Test func theTurnEndingPinsTheLastRow() {
        let (scroller, viewport) = make([200, 900, 300])
        stream("r2", scroller, viewport)
        viewport.resize("r2", to: 250)
        scroller.layoutDidChange()
        #expect(scroller.endSlack == 50)

        scroller.liveRows = []
        scroller.layoutDidChange()
        #expect(viewport.endSlack == 0)
        #expect(viewport.offset == viewport.geometry.maxOffset)
    }

    @Test func aShrinkTallerThanHalfTheScreenMovesTheEndTheRestOfTheWay() {
        let (scroller, viewport) = make([200, 900, 700])
        stream("r2", scroller, viewport)
        viewport.resize("r2", to: 50)
        scroller.layoutDidChange()
        let visible = viewport.viewportHeight - viewport.insetTop - viewport.insetBottom
        #expect(scroller.endSlack == visible / 2)
        #expect(viewport.offset == viewport.geometry.maxOffset)
    }

    @Test func theKeyboardOpeningShrinksTheSpaceSoTheLastRowStaysOnScreen() {
        let (scroller, viewport) = make([200, 900, 700])
        stream("r2", scroller, viewport)
        viewport.resize("r2", to: 50)
        scroller.layoutDidChange()
        viewport.insetBottom = 450
        scroller.layoutDidChange()
        let g = viewport.geometry
        #expect(scroller.endSlack == (g.visibleHeight + scroller.endSlack) / 2)
        #expect(viewport.frame(ofItem: "r2")!.maxY > g.visibleTop)
        #expect(viewport.offset == g.maxOffset)
    }

    /// A new streaming row's first frame can be the estimate; correcting it is no shrink.
    @Test func aNewStreamingRowsFirstHeightIsNotMeasured() {
        let (scroller, viewport) = make([200, 900])
        viewport.rows.append((id: "reply", height: 120))
        viewport.live = ["reply"]
        scroller.liveRows = ["reply"]
        scroller.layoutDidChange()
        viewport.resize("reply", to: 30)
        scroller.layoutDidChange()
        #expect(scroller.endSlack == 0)
        #expect(viewport.offset == viewport.geometry.maxOffset)
    }
}

/// The reader's expand and collapse, and how long the end's slack lasts.
@MainActor
struct TranscriptToggleTests {
    private func make(_ heights: [CGFloat]) -> (TranscriptScroller, FakeViewport) {
        let viewport = FakeViewport(heights)
        let scroller = TranscriptScroller()
        scroller.viewport = viewport
        scroller.settle()
        return (scroller, viewport)
    }

    /// Following the end through an expand moved the tapped header up by the row's growth.
    @Test func expandingARowAboveTheEndKeepsItsHeaderUnderTheFinger() {
        let (scroller, viewport) = make([900, 60, 200, 100])
        let header = viewport.screenY("r2")
        scroller.userToggled("r2", revealEnd: false)
        viewport.resize("r2", to: 260)
        scroller.layoutDidChange()
        #expect(viewport.screenY("r2") == header)
        #expect(viewport.animatedTo == nil)
    }

    /// A collapse near the end cannot hold its row, and the end it leaves is followed again: the
    /// keyboard coming up and new output keep the last row above the composer.
    @Test func collapsingNearTheEndFollowsTheEndAgain() {
        let (scroller, viewport) = make([900, 60, 400, 100])
        scroller.userToggled("r2", revealEnd: false)
        viewport.resize("r2", to: 60)
        scroller.layoutDidChange()
        #expect(viewport.offset == viewport.geometry.maxOffset)

        viewport.insetBottom = 420
        scroller.layoutDidChange()
        #expect(viewport.geometry.distanceToEnd == 0)
        viewport.rows.append((id: "more", height: 300))
        scroller.layoutDidChange()
        #expect(viewport.geometry.distanceToEnd == 0)
        #expect(!scroller.offersJumpToEnd)
    }

    /// Away from the end, a collapse still holds the tapped header in place.
    @Test func collapsingAboveTheEndKeepsItsHeaderUnderTheFinger() {
        let (scroller, viewport) = make([900, 60, 400, 900, 900])
        viewport.offset = 800
        scroller.userDidScroll(from: 900, isDragging: true)
        let header = viewport.screenY("r2")
        scroller.userToggled("r2", revealEnd: false)
        viewport.resize("r2", to: 60)
        scroller.layoutDidChange()
        #expect(viewport.screenY("r2") == header)
        #expect(scroller.mode != .following)
    }

    /// An expand that runs past the composer scrolls the opened content into view.
    @Test func anExpandPastTheVisibleAreaRevealsTheRow() throws {
        let (scroller, viewport) = make([900, 60, 100])
        scroller.userToggled("r2", revealEnd: true)
        viewport.resize("r2", to: 300)
        scroller.layoutDidChange()
        let target = try #require(viewport.animatedTo)
        #expect(target == viewport.geometry.maxOffset)
        #expect(scroller.mode == .following)
    }

    /// A row that opens taller than the screen shows its top, not its end.
    @Test func aTallExpandRevealsItsTop() throws {
        let (scroller, viewport) = make([900, 60, 100, 40])
        scroller.userToggled("r2", revealEnd: true)
        viewport.resize("r2", to: 2_000)
        scroller.layoutDidChange()
        let target = try #require(viewport.animatedTo)
        #expect(target == viewport.frame(ofItem: "r2")!.minY - viewport.insetTop)
        #expect(scroller.mode == .reading(anchorID: "r2", distanceFromTop: 0))
    }

    /// The slack under a streaming row that shrank does not outlive the regrowth it waits for:
    /// left in place it showed as a gap under "Thinking…" until output arrived.
    @Test func expiredSlackGlidesTheEndBackDown() {
        let (scroller, viewport) = make([200, 900, 300])
        viewport.live = ["r2"]
        scroller.liveRows = ["r2"]
        scroller.layoutDidChange()
        scroller.layoutDidChange()
        viewport.resize("r2", to: 250)
        scroller.layoutDidChange()
        #expect(scroller.endSlack == 50)

        scroller.slackExpired()
        #expect(scroller.endSlack == 0)
        #expect(viewport.animatedTo == viewport.geometry.maxOffset)
        #expect(scroller.mode == .following)
    }

    @Test func slackExpiringWhileReadingMovesNothing() {
        let (scroller, viewport) = make([200, 900, 300])
        viewport.live = ["r2"]
        scroller.liveRows = ["r2"]
        scroller.layoutDidChange()
        scroller.layoutDidChange()
        viewport.resize("r2", to: 250)
        scroller.layoutDidChange()
        viewport.offset -= 300
        scroller.userDidScroll(from: viewport.offset + 300, isDragging: true)
        let offset = viewport.offset
        scroller.slackExpired()
        #expect(viewport.offset == offset)
        #expect(viewport.animatedTo == nil)
    }
}

struct DragKeyboardDismissTests {
    /// Only a finger moving down (toward older messages) past the slack collapses the keyboard.
    @Test(arguments: [(CGFloat(0), false), (-40, false), (DragKeyboardDismiss.threshold, false), (DragKeyboardDismiss.threshold + 1, true), (200, true)])
    func dismissesOnlyOnADragTowardOlderMessages(travel: CGFloat, dismisses: Bool) {
        #expect(DragKeyboardDismiss.shouldDismiss(fingerTravel: travel) == dismisses)
    }
}
