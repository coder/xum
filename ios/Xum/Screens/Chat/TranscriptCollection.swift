import SwiftUI
import UIKit

/// One transcript row: what its view shows. A row whose value changes is reconfigured; the
/// others keep their cells.
struct TranscriptRow: Equatable {
    /// The older-messages button's row, which never anchors the reader's place.
    static let olderID = "transcript.older"
    /// The same for the steps before the loaded part of a long turn.
    static func earlierID(_ messageId: String) -> String { "transcript.earlier." + messageId }
    static func isLoader(_ id: String) -> Bool { id == olderID || id.hasPrefix("transcript.earlier.") }

    var id: String
    var value: AnyHashable
    /// The streaming answer, which grows only at its end.
    var isLive = false
    /// Where the row's content starts (`EarlierSteps.through`): when it changes, the row grew at its top.
    var startsAfter: String?
    var activity: ActivityGroupRow? { value.base as? ActivityGroupRow }
}

/// ChatView's handle on the transcript's scroll actions.
@MainActor
final class TranscriptController {
    fileprivate weak var viewController: TranscriptViewController?

    func scrollToEnd(animated: Bool) { viewController?.scrollToEnd(animated: animated) }
    /// Stops following and keeps the visible rows in place (before older messages are added).
    func holdPlace() { viewController?.holdPlace() }
    /// Scrolls the transcript so the row with `id` (and optionally a specific tool call inside it)
    /// is visible. If the row is not yet in the collection view's applied snapshot (e.g. just loaded
    /// via `loadOlder()`), retains it as pending and performs the reveal as soon as `apply(_:)` lands it.
    func revealRow(_ id: String, toolCallId: String? = nil, animated: Bool = true) {
        viewController?.revealRow(id, toolCallId: toolCallId, animated: animated)
    }
}

/// Reports a sub-element's vertical frame (in the hosting cell's coordinate space) back to
/// `TranscriptViewController` so tool-anchored reveals can scroll directly to the tool even inside
/// an assistant message taller than the viewport.
struct TranscriptToolFrameReporter {
    let report: @MainActor (_ toolCallId: String, _ frameInRow: CGRect) -> Void

    @MainActor func callAsFunction(_ toolCallId: String, frameInRow: CGRect) {
        report(toolCallId, frameInRow)
    }
}

extension EnvironmentValues {
    @Entry var transcriptToolFrameReporter: TranscriptToolFrameReporter?
}

/// Coordinate space name shared by each transcript cell so tool rows can report their local Y frame.
nonisolated enum TranscriptRowSpace {
    static let name = "xum.transcript.row"
}

struct TranscriptToolFrameModifier: ViewModifier {
    let toolCallId: String
    @Environment(\.transcriptToolFrameReporter) private var reporter

    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGRect.self) { $0.frame(in: .named(TranscriptRowSpace.name)) } action: { frame in
            reporter?(toolCallId, frameInRow: frame)
        }
    }
}

/// The chat transcript: a collection view whose cells host the SwiftUI rows, scrolled by
/// `TranscriptScroller` from real frames. The rows scroll under the bars and the composer; the
/// content is inset by the safe area they leave.
struct TranscriptCollection<Content: View>: UIViewControllerRepresentable {
    let rows: [TranscriptRow]
    let controller: TranscriptController
    /// The SwiftUI safe area's top and bottom (the composer and the keyboard included); UIKit
    /// sees only the bars' and the home indicator's part of it.
    let topSafeArea: CGFloat
    let bottomSafeArea: CGFloat
    /// Any tap in the transcript, alongside what the tapped row does with it.
    let onTap: () -> Void
    var onJumpToEndChange: (Bool) -> Void = { _ in }
    var onUserDrag: () -> Void = {}
    /// The reader scrolled up to a row that loads what is before it.
    var onReachLoader: (String) -> Void = { _ in }
    @ViewBuilder let content: (TranscriptRow) -> Content

    func makeUIViewController(context: Context) -> TranscriptViewController {
        let viewController = TranscriptViewController()
        controller.viewController = viewController
        return viewController
    }

    func updateUIViewController(_ viewController: TranscriptViewController, context: Context) {
        controller.viewController = viewController
        viewController.setContent(content)
        viewController.onTap = onTap
        viewController.onJumpToEndChange = onJumpToEndChange
        viewController.onUserDrag = onUserDrag
        viewController.onReachLoader = onReachLoader
        viewController.topSafeArea = topSafeArea
        viewController.bottomSafeArea = bottomSafeArea
        viewController.apply(rows)
    }
}

/// A row tells the transcript the reader is expanding or collapsing something in it, just
/// before the change, so the row holds its place instead of following the end. `revealEnd`
/// then scrolls the row's end into view if it grows past the composer; only a row that is the
/// toggled card itself asks for it, since a message row's end lies past its other parts and
/// revealing it moved the tapped header after all.
struct TranscriptLayoutIntent {
    let action: @MainActor (_ revealEnd: Bool) -> Void

    @MainActor func callAsFunction(revealEnd: Bool = false) { action(revealEnd) }
}

extension EnvironmentValues {
    /// Nil outside the transcript (a sheet showing the same view).
    @Entry var transcriptLayoutIntent: TranscriptLayoutIntent?
}

/// A plain button that expands or collapses something in its transcript row.
struct TranscriptToggle<Label: View>: View {
    let action: () -> Void
    @ViewBuilder let label: Label
    @Environment(\.transcriptLayoutIntent) private var layoutIntent

    var body: some View {
        Button {
            layoutIntent?()
            action()
        } label: { label }
            .buttonStyle(.plain)
    }
}

/// Reports every layout pass, so size, bounds and inset changes are corrected before the frame
/// renders.
final class TranscriptCollectionView: UICollectionView {
    var didLayout: (() -> Void)?
    var isInSizeTransition = false
    /// Offsets reported during a layout pass come from the layout moving content, not from the reader.
    private(set) var isInLayout = false

    override func layoutSubviews() {
        isInLayout = true
        // UIKit animates each self-sizing change, and the hosted SwiftUI content is not laid out
        // at the animating height: a streamed reply's text slid by half of each delta and eased
        // back. Only a rotation keeps the animation.
        if isInSizeTransition {
            super.layoutSubviews()
        } else {
            UIView.performWithoutAnimation { super.layoutSubviews() }
        }
        isInLayout = false
        didLayout?()
    }
}

/// A drag toward older messages collapses the keyboard (Mike: "I should have the ability to
/// collapse the keyboard by scrolling up the chat"); `.interactive` alone hides it only when the
/// finger reaches the keyboard. The decision reads the finger's travel, which programmatic and
/// layout offset changes never move, and a few points of slack keep a tap or jitter from it.
nonisolated enum DragKeyboardDismiss {
    static let threshold: CGFloat = 12

    /// `fingerTravel` is the pan translation: positive moves the finger down, toward older messages.
    static func shouldDismiss(fingerTravel: CGFloat) -> Bool { fingerTravel > threshold }
}

final class TranscriptViewController: UIViewController, UICollectionViewDelegate, TranscriptViewport {
    private var configureCell: (UICollectionViewCell, TranscriptRow) -> Void = { _, _ in }
    var onTap: () -> Void = {}
    var onJumpToEndChange: (Bool) -> Void = { _ in }
    var onUserDrag: () -> Void = {}
    var onReachLoader: (String) -> Void = { _ in }
    var topSafeArea: CGFloat = 0 {
        didSet { if topSafeArea != oldValue { updateInsets() } }
    }
    var bottomSafeArea: CGFloat = 0 {
        didSet { if bottomSafeArea != oldValue { updateInsets() } }
    }

    private let scroller = TranscriptScroller()
    private var collectionView: TranscriptCollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, String>!
    private var rows: [String: TranscriptRow] = [:]
    private var itemIDs: [String] = []
    private var lastLayout: LayoutSignature?
    private var lastOffset: CGFloat = 0
    private var isRevealed = false
    private var isHandlingLayout = false
    private var isAnimatingToEnd = false
    /// An animated `revealRow` scroll: layout passes along the way must not pull it back to the
    /// pre-reveal anchor, and once it finishes (or times out) the scroller re-anchors at the destination.
    private var isAnimatingReveal = false
    /// Active reveal target kept through animation and self-sizing so late cell-height changes or
    /// tool geometry reports re-center onto real frames, then cleared on settle, expiry, or user interaction.
    private var activeReveal: (rowId: String, toolCallId: String?, animated: Bool, deadline: CFTimeInterval)?
    /// A row reveal waiting for `apply(_:)` to land that row in the diffable snapshot (no sleep).
    private var pendingReveal: (id: String, toolCallId: String?, animated: Bool)?
    /// Latest reported tool frames inside their owning message row, keyed by `rowId` -> `toolCallId`.
    private var toolFramesInRow: [String: [String: CGRect]] = [:]
    /// The status bar tap's scroll: rows measured on the way must not pull it back.
    private var isScrollingToTop = false
    /// When an animated scroll that has not reported its end counts as over. UIKit drops
    /// `scrollViewDidEndScrollingAnimation` when another offset change cuts the animation
    /// short, and `scrollViewDidScrollToTop` when the view is already at the top; a flag left
    /// set skipped every later correction, so the end stayed under the composer.
    private var programmaticScrollDeadline: CFTimeInterval = 0
    private static let programmaticScrollTimeout: CFTimeInterval = 1
    /// Upper bound on waiting for a revealed cell/tool to mount and report its geometry.
    var toolRevealTimeout: CFTimeInterval = 1.5
    /// This drag already checked out the keyboard, so it ends editing at most once.
    private var dragDismissed = false
    /// From a snapshot apply until the next layout pass corrects the offset, frames already
    /// include the change while the offset does not.
    private var awaitsCorrection = false
    private var isApplying = false
    private var offersJumpToEnd = false
    private var endSlack: CGFloat = 0
    private var slackRelease: DispatchWorkItem?

    private struct LayoutSignature: Equatable {
        var contentSize: CGSize
        var boundsSize: CGSize
        var insets: UIEdgeInsets
    }

    override func loadView() {
        let layout = UICollectionViewCompositionalLayout { _, environment in
            // The readable column (IPAD-02): centred at regular width, the list margin on narrow panes.
            let inset = XumMetrics.readableInset(in: environment.container.effectiveContentSize.width)
            let size = NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .estimated(120))
            let section = NSCollectionLayoutSection(group: .vertical(layoutSize: size, subitems: [NSCollectionLayoutItem(layoutSize: size)]))
            section.interGroupSpacing = 14
            section.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: inset, bottom: 8, trailing: inset)
            return section
        }
        let collectionView = TranscriptCollectionView(frame: .zero, collectionViewLayout: layout)
        collectionView.backgroundColor = .clear
        collectionView.allowsSelection = false
        collectionView.contentInsetAdjustmentBehavior = .always
        collectionView.keyboardDismissMode = .interactive
        // A transcript shorter than the screen does not scroll, so without the bounce a drag can't hide the keyboard.
        collectionView.alwaysBounceVertical = true
        collectionView.delegate = self
        // Hidden until the first layout is pinned to the end, so opening never shows a jump.
        collectionView.alpha = 0
        collectionView.didLayout = { [weak self] in self?.handleLayout() }
        self.collectionView = collectionView
        scroller.viewport = self
        let tap = TapObservingRecognizer()
        tap.onTap = { [weak self] in self?.onTap() }
        collectionView.addGestureRecognizer(tap)

        let registration = UICollectionView.CellRegistration<UICollectionViewCell, String> { [weak self] cell, _, id in
            cell.backgroundConfiguration = .clear()
            guard let self, let row = self.rows[id] else {
                cell.contentConfiguration = nil
                return
            }
            self.configureCell(cell, row)
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { collectionView, indexPath, id in
            collectionView.dequeueConfiguredReusableCell(using: registration, for: indexPath, item: id)
        }
        view = collectionView
    }

    override func viewWillTransition(to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        collectionView.isInSizeTransition = true
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in self?.collectionView.isInSizeTransition = false }
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        updateInsets()
    }

    /// The composer and the keyboard go into the bottom inset. A transcript shorter than the
    /// visible area sits at its bottom, above the composer: the top inset takes the rest.
    private func updateInsets() {
        guard let collectionView else { return }
        let bottom = max(0, bottomSafeArea - view.safeAreaInsets.bottom) + endSlack
        let top = max(0, topSafeArea - view.safeAreaInsets.top)
        let systemTop = collectionView.adjustedContentInset.top - collectionView.contentInset.top
        let systemBottom = collectionView.adjustedContentInset.bottom - collectionView.contentInset.bottom
        let visible = collectionView.bounds.height - systemTop - top - systemBottom - bottom
        var fill = itemIDs.isEmpty ? 0 : max(0, visible - collectionView.contentSize.height)
        if case .reading(let id, _) = scroller.mode, rows[id]?.activity != nil {
            let remaining = -collectionView.contentOffset.y - systemTop - top
            fill = max(fill, min(remaining, collectionView.contentInset.top - top))
        }
        if collectionView.contentInset.bottom != bottom { collectionView.contentInset.bottom = bottom }
        if abs(collectionView.contentInset.top - (top + fill)) > 0.25 { collectionView.contentInset.top = top + fill }
    }

    // MARK: Content

    func setContent<Content: View>(@ViewBuilder _ content: @escaping (TranscriptRow) -> Content) {
        configureCell = { [weak self] cell, row in
            let id = row.id
            cell.contentConfiguration = UIHostingConfiguration {
                // A reused cell must not carry another row's view state.
                content(row).id(id)
                    // The cell is sized to the row's ideal height, but offered that height the
                    // same row could lay out shorter (markdown lists with long inline code), and
                    // the difference showed as a blank band under the last row.
                    .fixedSize(horizontal: false, vertical: true)
                    // A row whose content changed size draws in its old height for a frame
                    // before the cell resizes; centered, it shifted by half the change.
                    .frame(maxHeight: .infinity, alignment: .top)
                    .coordinateSpace(name: TranscriptRowSpace.name)
                    .environment(\.transcriptLayoutIntent, TranscriptLayoutIntent { [weak self] revealEnd in
                        self?.userToggled(id, revealEnd: revealEnd)
                    })
                    .environment(\.transcriptToolFrameReporter, TranscriptToolFrameReporter { [weak self] toolCallId, frame in
                        self?.recordToolFrame(rowId: id, toolCallId: toolCallId, frameInRow: frame)
                    })
            }
            .margins(.all, 0)
        }
    }

    func apply(_ newRows: [TranscriptRow]) {
        var byID: [String: TranscriptRow] = [:]
        var ids: [String] = []
        // A repeated ID would crash the data source; the first row with it is shown.
        for row in newRows where byID[row.id] == nil {
            byID[row.id] = row
            ids.append(row.id)
        }
        var prepended: (id: String, bottom: CGFloat)?
        if case .reading(let id, _) = scroller.mode, byID[id] == nil, rows[id]?.activity != nil,
           let frame = frame(ofItem: id),
           let replacement = newRows.first(where: { $0.activity?.group.triggerRowIDs.contains(id) == true }) {
            prepended = (replacement.id, frame.maxY - geometry.offset)
        } else if case .reading = scroller.mode,
                  let id = ids.first(where: { id in rows[id]?.startsAfter.map { $0 != byID[id]?.startsAfter } ?? false }),
                  let frame = frame(ofItem: id), frame.minY < geometry.visibleTop + geometry.visibleHeight {
            // It grew at its top, on screen or above: what the reader sees of it is held by its end,
            // also when the row that keeps the place is one before it.
            prepended = (id, frame.maxY - geometry.offset)
        }
        let changed = ids.filter { id in rows[id].map { $0 != byID[id] } ?? false }
        for id in changed { toolFramesInRow.removeValue(forKey: id) }
        rows = byID
        scroller.liveRows = Set(byID.values.filter(\.isLive).map(\.id))
        guard ids != itemIDs || !changed.isEmpty else { return }
        if ids != itemIDs {
            toolFramesInRow = toolFramesInRow.filter { byID[$0.key] != nil }
        }
        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(ids)
        if !changed.isEmpty { snapshot.reconfigureItems(changed) }
        itemIDs = ids
        awaitsCorrection = true
        isApplying = true
        dataSource.apply(snapshot, animatingDifferences: false)
        isApplying = false
        if let pending = pendingReveal, dataSource.indexPath(for: pending.id) != nil {
            pendingReveal = nil
            // Lay out the new snapshot while holding place (or pinning) first so `lastLayout`
            // reflects the new content size and `performReveal` scrolls against settled geometry
            // rather than being undone by the immediately following layout pass.
            collectionView.layoutIfNeeded()
            performReveal(pending.id, toolCallId: pending.toolCallId, animated: pending.animated)
        } else if let prepended, let index = dataSource.indexPath(for: prepended.id) {
            settleAround(index, toolCallId: nil)
            if let frame = frame(ofItem: prepended.id) {
                let offset = frame.maxY - prepended.bottom
                setOffset(min(max(offset, geometry.minOffset), geometry.maxOffset), animated: false)
                scroller.holdPlace()
            }
        } else if let active = activeReveal, CACurrentMediaTime() <= active.deadline,
                  changed.contains(active.rowId),
                  let indexPath = dataSource.indexPath(for: active.rowId) {
            // Reconfiguring the active reveal row (e.g. expanding its steps card right after
            // `revealRow` ran) invalidated its cached tool frame; keep the target row in view
            // so the expanded tool row mounts and reports its fresh geometry.
            collectionView.layoutIfNeeded()
            if !collectionView.indexPathsForVisibleItems.contains(indexPath) {
                settleAround(indexPath, toolCallId: active.toolCallId)
                scroller.holdPlace()
            }
        }
    }

    // MARK: Commands

    func scrollToEnd(animated: Bool) {
        isAnimatingToEnd = false
        isAnimatingReveal = false
        activeReveal = nil
        pendingReveal = nil
        // Stops a fling, so the jump does not race the deceleration.
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        scroller.scrollToEnd(animated: animated)
        reportScrolled()
    }

    func holdPlace() {
        isAnimatingToEnd = false
        isAnimatingReveal = false
        activeReveal = nil
        scroller.holdPlace()
        reportScrolled()
    }

    func revealRow(_ id: String, toolCallId: String? = nil, animated: Bool) {
        if dataSource.indexPath(for: id) != nil {
            pendingReveal = nil
            performReveal(id, toolCallId: toolCallId, animated: animated)
        } else {
            activeReveal = nil
            pendingReveal = (id, toolCallId, animated)
        }
    }

    private func recordToolFrame(rowId: String, toolCallId: String, frameInRow: CGRect) {
        guard frameInRow.height > 0 else { return }
        toolFramesInRow[rowId, default: [:]][toolCallId] = frameInRow
        guard let active = activeReveal else { return }
        if CACurrentMediaTime() > active.deadline {
            activeReveal = nil
            return
        }
        guard active.rowId == rowId, active.toolCallId == toolCallId else { return }
        scrollToToolFrame(rowId: rowId, toolCallId: toolCallId, frameInRow: frameInRow,
                          animated: active.animated, clearOnImmediateSettle: true)
    }

    /// Computes the clamped vertical scroll offset that centers `targetMidY` in the visible transcript.
    private func centeredOffset(forMidY targetMidY: CGFloat) -> CGFloat {
        let geom = geometry
        let centeredY = targetMidY - geom.insetTop - geom.visibleHeight / 2
        return min(max(centeredY, geom.minOffset), geom.maxOffset)
    }

    /// Runs bounded non-animated scroll + layout passes around `indexPath` so cells near the target
    /// materialize and self-size to their real heights before anchoring (mirrors `TranscriptScroller.settle`).
    private func settleAround(_ indexPath: IndexPath, toolCallId: String?) {
        let wasHandling = isHandlingLayout
        isHandlingLayout = true
        defer {
            isHandlingLayout = wasHandling
            lastOffset = collectionView.contentOffset.y
        }
        for _ in 0..<8 {
            let beforeOffset = collectionView.contentOffset.y
            let beforeHeight = collectionView.contentSize.height
            let beforeCell = collectionView.layoutAttributesForItem(at: indexPath)?.frame
            if let toolCallId, let rowId = dataSource.itemIdentifier(for: indexPath),
               let frameInRow = toolFramesInRow[rowId]?[toolCallId],
               let cellFrame = beforeCell {
                let targetY = centeredOffset(forMidY: cellFrame.minY + frameInRow.midY)
                collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: targetY), animated: false)
            } else {
                collectionView.scrollToItem(at: indexPath, at: .centeredVertically, animated: false)
            }
            collectionView.layoutIfNeeded()
            let afterCell = collectionView.layoutAttributesForItem(at: indexPath)?.frame
            let cellStable = beforeCell.map { prev in
                guard let next = afterCell else { return false }
                return abs(next.minY - prev.minY) < 0.5 && abs(next.height - prev.height) < 0.5
            } ?? false
            if cellStable,
               abs(collectionView.contentOffset.y - beforeOffset) < 0.5,
               abs(collectionView.contentSize.height - beforeHeight) < 0.5 {
                return
            }
        }
    }

    private func scrollToToolFrame(rowId: String, toolCallId: String, frameInRow: CGRect,
                                   animated: Bool, clearOnImmediateSettle: Bool = false) {
        guard let indexPath = dataSource.indexPath(for: rowId),
              let cellFrame = collectionView.layoutAttributesForItem(at: indexPath)?.frame else { return }
        let targetY = centeredOffset(forMidY: cellFrame.minY + frameInRow.midY)
        let geom = geometry
        let farAway = abs(targetY - collectionView.contentOffset.y) > max(geom.visibleHeight * 2, 1)
        isAnimatingToEnd = false
        isScrollingToTop = false
        if farAway {
            // Far jump: settle around the target on real heights first so unmeasured cells above do
            // not shift `cellFrame.minY` after an animated scroll already picked its destination.
            settleAround(indexPath, toolCallId: toolCallId)
            guard let settledFrame = collectionView.layoutAttributesForItem(at: indexPath)?.frame else {
                activeReveal = nil
                isAnimatingReveal = false
                scroller.holdPlace()
                reportScrolled()
                return
            }
            let latestToolFrame = toolFramesInRow[rowId]?[toolCallId] ?? frameInRow
            let settledY = centeredOffset(forMidY: settledFrame.minY + latestToolFrame.midY)
            collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: settledY), animated: false)
            collectionView.layoutIfNeeded()
            isAnimatingReveal = false
            if clearOnImmediateSettle || (activeReveal?.deadline ?? 0) <= CACurrentMediaTime() {
                activeReveal = nil
            }
            scroller.holdPlace()
            reportScrolled()
            return
        }
        if abs(targetY - collectionView.contentOffset.y) <= 0.5 {
            isAnimatingReveal = false
            if clearOnImmediateSettle || (activeReveal?.deadline ?? 0) <= CACurrentMediaTime() {
                activeReveal = nil
            }
            scroller.holdPlace()
        } else if animated {
            isAnimatingReveal = true
            programmaticScrollDeadline = CACurrentMediaTime() + Self.programmaticScrollTimeout
            scroller.holdPlace()
            collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: targetY), animated: true)
        } else {
            isAnimatingReveal = true
            programmaticScrollDeadline = CACurrentMediaTime() + Self.programmaticScrollTimeout
            collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: targetY), animated: false)
            collectionView.layoutIfNeeded()
            isAnimatingReveal = false
            if clearOnImmediateSettle { activeReveal = nil }
            scroller.holdPlace()
        }
        reportScrolled()
    }

    private func performReveal(_ id: String, toolCallId: String?, animated: Bool) {
        guard let indexPath = dataSource.indexPath(for: id) else { return }
        isAnimatingToEnd = false
        isScrollingToTop = false
        isAnimatingReveal = false
        let deadline = CACurrentMediaTime() + toolRevealTimeout
        activeReveal = (id, toolCallId, animated, deadline)
        // Stop any in-flight deceleration before scrolling to the target.
        collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        // Leave `.following` immediately before scrolling: otherwise a layout pass that runs
        // synchronously inside `scrollToItem` (or right after while self-sizing) pins back to the end.
        scroller.holdPlace()

        let geom = geometry
        let currentCellFrame = collectionView.layoutAttributesForItem(at: indexPath)?.frame
        let estimatedMidY: CGFloat? = currentCellFrame.map { frame in
            if let toolCallId, let frameInRow = toolFramesInRow[id]?[toolCallId] {
                return frame.minY + frameInRow.midY
            }
            return frame.midY
        }
        let estimatedTargetY = estimatedMidY.map(centeredOffset(forMidY:))
        let isCellVisible = collectionView.indexPathsForVisibleItems.contains(indexPath)
        let farAway = !isCellVisible
            && (estimatedTargetY.map { abs($0 - collectionView.contentOffset.y) > max(geom.visibleHeight * 2, 1) } ?? true)

        if farAway || !animated {
            settleAround(indexPath, toolCallId: toolCallId)
            if let toolCallId, let frameInRow = toolFramesInRow[id]?[toolCallId] {
                // Re-center directly on the measured tool frame now that surrounding rows have real heights.
                if let settledFrame = collectionView.layoutAttributesForItem(at: indexPath)?.frame {
                    let targetY = centeredOffset(forMidY: settledFrame.minY + frameInRow.midY)
                    collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: targetY), animated: false)
                    collectionView.layoutIfNeeded()
                }
                if !animated { activeReveal = nil }
            } else if toolCallId == nil {
                activeReveal = nil
            }
            isAnimatingReveal = false
            scroller.holdPlace()
            reportScrolled()
            return
        }

        if let toolCallId, let frameInRow = toolFramesInRow[id]?[toolCallId] {
            scrollToToolFrame(rowId: id, toolCallId: toolCallId, frameInRow: frameInRow, animated: true)
            return
        }

        let beforeY = collectionView.contentOffset.y
        isAnimatingReveal = true
        programmaticScrollDeadline = CACurrentMediaTime() + Self.programmaticScrollTimeout
        collectionView.scrollToItem(at: indexPath, at: .centeredVertically, animated: true)
        // If the target is already centered, UIKit starts no animation and will not call
        // scrollViewDidEndScrollingAnimation; anchor immediately in that case.
        if let attrs = collectionView.layoutAttributesForItem(at: indexPath) {
            let clampedY = centeredOffset(forMidY: attrs.frame.midY)
            if abs(clampedY - beforeY) <= 0.5 {
                isAnimatingReveal = false
                if toolCallId == nil { activeReveal = nil }
                scroller.holdPlace()
            }
        }
        reportScrolled()
    }

    /// Re-verifies the active reveal target once an animated scroll finishes (or times out), settling
    /// onto its post-layout cell/tool frame if self-sizing shifted it mid-animation.
    private func finishAnimatedReveal() {
        isAnimatingReveal = false
        guard let active = activeReveal else {
            scroller.holdPlace()
            return
        }
        guard CACurrentMediaTime() <= active.deadline,
              let indexPath = dataSource.indexPath(for: active.rowId) else {
            activeReveal = nil
            scroller.holdPlace()
            return
        }
        settleAround(indexPath, toolCallId: active.toolCallId)
        if active.toolCallId == nil || toolFramesInRow[active.rowId]?[active.toolCallId!] != nil {
            activeReveal = nil
        }
        scroller.holdPlace()
    }

    private func userToggled(_ id: String, revealEnd: Bool) {
        activeReveal = nil
        if isAnimatingToEnd || isAnimatingReveal {
            isAnimatingToEnd = false
            isAnimatingReveal = false
            collectionView.setContentOffset(collectionView.contentOffset, animated: false)
        }
        scroller.userToggled(id, revealEnd: revealEnd)
    }

    // MARK: Layout

    private func handleLayout() {
        guard !isHandlingLayout else { return }
        defer { awaitsCorrection = false }
        updateInsets()
        let signature = LayoutSignature(
            contentSize: collectionView.contentSize,
            boundsSize: collectionView.bounds.size,
            insets: collectionView.adjustedContentInset
        )
        guard signature != lastLayout else { return }
        if let previous = lastLayout, abs(previous.boundsSize.width - signature.boundsSize.width) > 0.5 {
            // Width changes rewrap text and shift tool Y positions inside every offscreen cell.
            toolFramesInRow.removeAll()
        }
        lastLayout = signature
        isHandlingLayout = true
        defer { isHandlingLayout = false }
        if !isRevealed {
            guard collectionView.bounds.height > 0, !itemIDs.isEmpty else { return }
            isRevealed = true
            scroller.settle()
            collectionView.alpha = 1
        } else if isAnimatingToEnd || isAnimatingReveal || isScrollingToTop, CACurrentMediaTime() < programmaticScrollDeadline {
            return
        } else if isAnimatingToEnd {
            isAnimatingToEnd = false
            scroller.settle()
        } else if isAnimatingReveal {
            finishAnimatedReveal()
        } else if isScrollingToTop {
            isScrollingToTop = false
            scroller.holdPlace()
        } else if case .following = scroller.mode, collectionView.isTracking {
            return
        } else {
            scroller.layoutDidChange()
        }
        lastOffset = collectionView.contentOffset.y
        reportScrolled()
    }

    private func reportScrolled() {
        let offers = scroller.offersJumpToEnd
        if offers != offersJumpToEnd {
            offersJumpToEnd = offers
            onJumpToEndChange(offers)
        }
    }

    // MARK: TranscriptViewport

    var geometry: TranscriptScrollGeometry {
        TranscriptScrollGeometry(
            offset: collectionView.contentOffset.y,
            contentHeight: collectionView.contentSize.height,
            viewportHeight: collectionView.bounds.height,
            insetTop: collectionView.adjustedContentInset.top,
            insetBottom: collectionView.adjustedContentInset.bottom
        )
    }

    func setOffset(_ offset: CGFloat, animated: Bool) {
        let animates = animated && abs(offset - collectionView.contentOffset.y) > 0.5
        if animates {
            isAnimatingToEnd = true
            programmaticScrollDeadline = CACurrentMediaTime() + Self.programmaticScrollTimeout
        }
        collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: offset), animated: animates)
    }

    func layoutNow() {
        collectionView.layoutIfNeeded()
    }

    func frame(ofItem id: String) -> CGRect? {
        guard let indexPath = dataSource.indexPath(for: id) else { return nil }
        return collectionView.layoutAttributesForItem(at: indexPath)?.frame
    }

    func laidOutItems() -> [(id: String, frame: CGRect)] {
        collectionView.indexPathsForVisibleItems
            .compactMap { indexPath -> (id: String, frame: CGRect)? in
                guard let id = dataSource.itemIdentifier(for: indexPath), !TranscriptRow.isLoader(id),
                      let frame = collectionView.layoutAttributesForItem(at: indexPath)?.frame else { return nil }
                return (id, frame)
            }
            .sorted { $0.frame.minY < $1.frame.minY }
    }

    func isLiveItem(_ id: String) -> Bool { rows[id]?.isLive ?? false }

    func setEndSlack(_ slack: CGFloat) {
        endSlack = slack
        updateInsets()
        if slack == 0 {
            slackRelease?.cancel()
            slackRelease = nil
        } else if slackRelease == nil {
            // Timed from when the slack opened: growth that keeps it open does not extend it.
            let release = DispatchWorkItem { [weak self] in
                self?.slackRelease = nil
                self?.scroller.slackExpired()
            }
            slackRelease = release
            DispatchQueue.main.asyncAfter(deadline: .now() + TranscriptScroller.slackLifetime, execute: release)
        }
    }

    // MARK: UIScrollViewDelegate

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        let isReader = !isApplying && !isHandlingLayout && !collectionView.isInLayout
            && (scrollView.isTracking || scrollView.isDecelerating)
        if isReader {
            if awaitsCorrection {
                // Frames already include the change, so the reader's movement until the
                // correction goes into the anchor directly.
                scroller.readerMoved(by: scrollView.contentOffset.y - lastOffset)
            } else {
                scroller.userDidScroll(from: lastOffset, isDragging: scrollView.isTracking)
            }
            if scrollView.contentOffset.y < lastOffset { reportReachedLoader() }
        }
        lastOffset = scrollView.contentOffset.y
        reportScrolled()
        dismissKeyboardIfDraggingToOlder(scrollView)
    }

    /// The lowest one on screen: what is before it comes next.
    private func reportReachedLoader() {
        let top = geometry.visibleTop
        let reached = collectionView.indexPathsForVisibleItems.sorted().reversed().lazy
            .compactMap { self.dataSource.itemIdentifier(for: $0) }
            .first { TranscriptRow.isLoader($0) && (self.frame(ofItem: $0)?.maxY ?? 0) > top }
        if let reached { onReachLoader(reached) }
    }

    private func dismissKeyboardIfDraggingToOlder(_ scrollView: UIScrollView) {
        guard !dragDismissed, scrollView.isDragging, scrollView.isTracking,
              DragKeyboardDismiss.shouldDismiss(fingerTravel: scrollView.panGestureRecognizer.translation(in: scrollView).y)
        else { return }
        dragDismissed = true
        // Ends a hardware-keyboard focus too, where no keyboard frame is on screen to drag into.
        view.window?.endEditing(true)
    }

    /// An inset change does not always lay out again; the correction for the composer and the
    /// keyboard runs in the layout pass.
    func scrollViewDidChangeAdjustedContentInset(_ scrollView: UIScrollView) {
        scrollView.setNeedsLayout()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        dragDismissed = false
        isAnimatingToEnd = false
        isAnimatingReveal = false
        pendingReveal = nil
        activeReveal = nil
        isScrollingToTop = false
        onUserDrag()
    }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
        if isAnimatingToEnd {
            isAnimatingToEnd = false
            scroller.settle()
            reportScrolled()
        } else if isAnimatingReveal {
            finishAnimatedReveal()
            reportScrolled()
        }
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        isAnimatingToEnd = false
        isAnimatingReveal = false
        pendingReveal = nil
        activeReveal = nil
        isScrollingToTop = true
        programmaticScrollDeadline = CACurrentMediaTime() + Self.programmaticScrollTimeout
        return true
    }

    /// The status bar tap is the reader leaving the end.
    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        isScrollingToTop = false
        scroller.holdPlace()
        reportScrolled()
    }
}
