import CoreGraphics

/// Where the transcript's scroll view stands, in its own coordinates.
struct TranscriptScrollGeometry: Equatable {
    var offset: CGFloat
    var contentHeight: CGFloat
    var viewportHeight: CGFloat
    /// The adjusted insets: the bars, the composer, the keyboard.
    var insetTop: CGFloat
    var insetBottom: CGFloat

    var minOffset: CGFloat { -insetTop }
    var maxOffset: CGFloat { max(minOffset, contentHeight + insetBottom - viewportHeight) }
    /// The top of the area between the bars, in content coordinates.
    var visibleTop: CGFloat { offset + insetTop }
    var visibleHeight: CGFloat { viewportHeight - insetTop - insetBottom }
    var distanceToEnd: CGFloat { maxOffset - offset }
}

enum TranscriptScrollMode: Equatable {
    /// Pinned to the end: every change keeps the last row's bottom edge above the composer.
    case following
    /// The reader's place: this row's top stays this far below the top of the visible area
    /// through every change.
    case reading(anchorID: String, distanceFromTop: CGFloat)
}

/// What the scroller needs from the collection view, so tests can drive it with a fake.
@MainActor
protocol TranscriptViewport: AnyObject {
    var geometry: TranscriptScrollGeometry { get }
    func setOffset(_ offset: CGFloat, animated: Bool)
    /// Runs layout now, so frames and the content height are real.
    func layoutNow()
    func frame(ofItem id: String) -> CGRect?
    /// Items that have frames, top to bottom.
    func laidOutItems() -> [(id: String, frame: CGRect)]
    /// The streaming answer's row, which grows only at its end.
    func isLiveItem(_ id: String) -> Bool
    /// Extra space under the last row, part of `geometry.insetBottom`.
    func setEndSlack(_ slack: CGFloat)
}

/// The transcript's scroll state. A SwiftUI lazy stack estimates the rows it has not laid out,
/// and its bottom anchor followed that estimate to an offset with no rows under it: a reply
/// thousands of points tall moved the estimate by tens of thousands of points when one short
/// row was added, and the chat went blank. Offsets here come from real frames after layout,
/// never from estimates (the reference app's `TranscriptScroller`, after Signal's
/// `ConversationViewController+Scroll`).
@MainActor
final class TranscriptScroller {
    private(set) var mode: TranscriptScrollMode = .following
    weak var viewport: TranscriptViewport?
    /// The anchor row's height when last seen, so a change in it can be told apart from a
    /// change elsewhere.
    private var anchorHeight: (id: String, height: CGFloat)?
    /// The row the reader last expanded or collapsed something in, while it is still the anchor.
    private var toggledID: String?
    /// A row to bring into view once it has grown past this height.
    private var pendingReveal: (id: String, height: CGFloat)?
    /// While a turn runs, its streaming row shrinks and grows back within a few frames: a
    /// finished command's live output closes, then the next command's opens. Pinning the end
    /// through that moved everything above down and back up, so the chat flashed on every
    /// tool call. A streaming row's shrink while following leaves this much space under the
    /// last row instead, and growth uses it up before anything moves.
    private(set) var endSlack: CGFloat = 0
    /// The content height the end was last pinned at, so a change can be measured.
    private var pinnedHeight: CGFloat?
    /// Streaming rows' heights at the last pin. A row is measured from its second pin on: its
    /// first frame may still be the estimate, and correcting that is no shrink.
    private var pinnedLiveHeights: [String: CGFloat] = [:]
    private var pinnedLiveRows: Set<String> = []
    /// How long slack may wait for the growth it is kept for. It bridges a shrink and the
    /// regrowth a few frames later (one command's output closing, the next one's opening); kept
    /// longer it read as a gap of up to half a screen under the last row while the model
    /// thought, which closed with a jump whenever output arrived.
    static let slackLifetime: Double = 0.4
    /// The rows streaming now. One that stops (the turn ended) gives the space back; the inset
    /// change lays out again, and that pass pins the real end.
    var liveRows: Set<String> = [] {
        didSet { if !oldValue.isSubset(of: liveRows) { dropSlack() } }
    }

    /// The end within this distance counts as reaching it.
    static let endTolerance: CGFloat = 2

    /// Off the end and not following it, the web's condition for its Jump to bottom button.
    var offersJumpToEnd: Bool {
        guard case .reading = mode, let geometry = viewport?.geometry else { return false }
        return geometry.distanceToEnd > Self.endTolerance
    }

    /// The reader moved the content. Only a drag that moves up leaves following; reaching the
    /// end by hand enters it.
    func userDidScroll(from previousOffset: CGFloat, isDragging: Bool) {
        guard let geometry = viewport?.geometry else { return }
        if geometry.distanceToEnd <= Self.endTolerance {
            mode = .following
        } else if case .following = mode {
            if isDragging, geometry.offset < previousOffset - 0.5 { holdPlace() }
        } else {
            holdPlace()
        }
    }

    /// The reader scrolled by this much while the frames were ahead of the offset (a snapshot
    /// applied, its correction not yet run).
    func readerMoved(by delta: CGFloat) {
        guard case .reading(let anchorID, let distance) = mode else { return }
        mode = .reading(anchorID: anchorID, distanceFromTop: distance - delta)
    }

    /// The content height, the bounds or the insets changed.
    func layoutDidChange() {
        switch mode {
        case .following: pin()
        case .reading(let anchorID, let distance):
            restore(anchorID: anchorID, distance: distance)
            revealIfGrown(anchorID)
        }
    }

    /// The reader expands or collapses something in this row. Following stops, so the row and
    /// the header tapped in it stay where they are while it resizes: following the end moved
    /// everything above by the row's change, so the header jumped away from the finger (the
    /// reference app's `userToggled`). With `revealEnd` (an expand), a row that grows past the
    /// visible area is then scrolled into view.
    func userToggled(_ id: String, revealEnd: Bool) {
        guard let viewport, let frame = viewport.frame(ofItem: id) else { return }
        dropSlack()
        mode = .reading(anchorID: id, distanceFromTop: frame.minY - viewport.geometry.visibleTop)
        anchorHeight = nil
        toggledID = id
        pendingReveal = revealEnd ? (id, frame.height) : nil
    }

    /// The slack outlived `slackLifetime`: the end glides back down to the composer.
    func slackExpired() {
        guard endSlack > 0, case .following = mode else { return }
        scrollToEnd(animated: true)
    }

    /// Repeats layout and correction until the offset holds, so rows that size themselves on
    /// the way are measured before anything shows.
    func settle() {
        guard let viewport else { return }
        for _ in 0..<8 {
            let before = viewport.geometry
            // Rows measuring themselves for the first time are not a shrink to absorb.
            forgetPin()
            layoutDidChange()
            viewport.layoutNow()
            let after = viewport.geometry
            if abs(after.offset - before.offset) < 0.5, abs(after.contentHeight - before.contentHeight) < 0.5 { return }
        }
    }

    func scrollToEnd(animated: Bool) {
        mode = .following
        pendingReveal = nil
        guard let viewport else { return }
        dropSlack()
        guard animated else {
            settle()
            return
        }
        // Lay out the last screen first, so the animation ends on real heights; a long way is
        // covered by a jump.
        let geometry = viewport.geometry
        if geometry.distanceToEnd > geometry.visibleHeight * 2 {
            viewport.setOffset(geometry.maxOffset - geometry.visibleHeight, animated: false)
            viewport.layoutNow()
        }
        viewport.setOffset(viewport.geometry.maxOffset, animated: true)
    }

    private func revealIfGrown(_ anchorID: String) {
        guard let pending = pendingReveal, pending.id == anchorID, let viewport,
              let frame = viewport.frame(ofItem: anchorID), abs(frame.height - pending.height) > 0.25 else { return }
        pendingReveal = nil
        let geometry = viewport.geometry
        let top = geometry.visibleTop
        guard frame.height > pending.height, frame.maxY > top + geometry.visibleHeight, frame.minY > top else { return }
        // Its end at the bottom of the visible area, or its top at the top when it is taller.
        let distance = frame.height <= geometry.visibleHeight ? geometry.visibleHeight - frame.height : 0
        let target = min(frame.minY - distance - geometry.insetTop, geometry.maxOffset)
        mode = target >= geometry.maxOffset - Self.endTolerance
            ? .following : .reading(anchorID: anchorID, distanceFromTop: frame.minY - target - geometry.insetTop)
        viewport.setOffset(target, animated: true)
    }

    /// Reads from where the view is: the first row whose top is in the visible area keeps its
    /// place, so a row cut off at the top that grows (a late image) grows upward, out of
    /// sight. A row taller than the visible area anchors itself.
    func holdPlace() {
        guard let viewport else { return }
        let geometry = viewport.geometry
        let top = geometry.visibleTop
        let bottom = top + geometry.visibleHeight
        let items = viewport.laidOutItems()
        guard let item = items.first(where: { $0.frame.minY >= top - 0.5 && $0.frame.minY < bottom })
            ?? items.first(where: { $0.frame.maxY > top }) else { return }
        mode = .reading(anchorID: item.id, distanceFromTop: item.frame.minY - top)
        anchorHeight = (item.id, item.frame.height)
        toggledID = nil
        pendingReveal = nil
        forgetPin()
    }

    private func pin() {
        guard let viewport else { return }
        absorbHeightChange()
        let geometry = viewport.geometry
        if abs(geometry.offset - geometry.maxOffset) > 0.25 {
            viewport.setOffset(geometry.maxOffset, animated: false)
        }
    }

    private func absorbHeightChange() {
        guard let viewport else { return }
        let geometry = viewport.geometry
        let height = geometry.contentHeight
        let liveFrames = liveRows.compactMap { id in viewport.frame(ofItem: id).map { (id, $0.height) } }
        defer {
            pinnedHeight = height
            pinnedLiveHeights = Dictionary(uniqueKeysWithValues: liveFrames.filter { pinnedLiveRows.contains($0.0) })
            pinnedLiveRows = Set(liveFrames.map(\.0))
        }
        var slack = endSlack
        if let pinned = pinnedHeight {
            let liveShrink = liveFrames.reduce(CGFloat(0)) { sum, row in
                sum + max(0, (pinnedLiveHeights[row.0] ?? row.1) - row.1)
            }
            slack = max(0, slack - max(0, height - pinned)) + min(max(0, pinned - height), liveShrink)
        }
        // At most half the visible area, also after the keyboard shrinks it: a gap that size
        // reads as the chat having ended, and a larger one could push the last row off screen.
        slack = max(0, min(slack, (geometry.visibleHeight + endSlack) / 2))
        setSlack(slack)
    }

    private func dropSlack() {
        setSlack(0)
        forgetPin()
    }

    private func forgetPin() {
        pinnedHeight = nil
        pinnedLiveHeights = [:]
        pinnedLiveRows = []
    }

    private func setSlack(_ slack: CGFloat) {
        guard slack != endSlack else { return }
        endSlack = slack
        viewport?.setEndSlack(slack)
    }

    private func restore(anchorID: String, distance: CGFloat) {
        guard let viewport else { return }
        guard let frame = viewport.frame(ofItem: anchorID) else {
            holdPlace()
            return
        }
        let geometry = viewport.geometry
        var distance = distance
        if let seen = anchorHeight, seen.id == anchorID, abs(frame.height - seen.height) > 0.25, !viewport.isLiveItem(anchorID) {
            // Where a row taller than the screen changed is unknown, so the edge nearer to what
            // is read stays put: keeping a top thousands of points up would move everything
            // visible by the whole change. The streaming answer grows at its end, so its top stays.
            let topAbove = -distance
            let bottomBelow = distance + seen.height - geometry.visibleHeight
            if topAbove > 0, bottomBelow < topAbove {
                distance -= frame.height - seen.height
                mode = .reading(anchorID: anchorID, distanceFromTop: distance)
            }
        }
        anchorHeight = (anchorID, frame.height)
        // A row that cannot keep its place (the content below it shrank) stays where the end
        // or the start leaves it; a programmatic offset past either is not corrected by UIKit.
        let unclamped = frame.minY - distance - geometry.insetTop
        let target = min(max(unclamped, geometry.minOffset), geometry.maxOffset)
        if anchorID == toggledID, unclamped > geometry.maxOffset {
            // A collapse near the end cannot hold the row, so it follows the end it leaves, as
            // reaching the end by hand does. Held in reading mode, the keyboard covered the last
            // rows and new output arrived out of sight.
            mode = .following
        }
        if abs(geometry.offset - target) > 0.25 {
            viewport.setOffset(target, animated: false)
        }
    }
}
