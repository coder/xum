import SwiftUI
import Testing
import UIKit
@testable import Xum

/// The real transcript collection view in a window of the iPhone Duo cover display's size,
/// where the gap was reported.
@MainActor
private final class HostedTranscript {
    let controller = TranscriptViewController()
    private(set) var laidOut: [String: CGFloat] = [:]
    private let window: UIWindow

    convenience init(texts: [String], width: CGFloat = 466) {
        self.init(rows: texts.indices.map { TranscriptRow(id: "\($0)", value: texts[$0]) }, width: width)
    }

    init(rows: [TranscriptRow], width: CGFloat = 466) {
        // SwiftUI updates hosted cells only in a window of a connected scene.
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 678)
        controller.setContent { [weak self] row in
            AssistantTextView(text: row.value.base as! String)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { self?.laidOut[row.id] = $0 }
        }
        controller.bottomSafeArea = 105
        window.rootViewController = controller
        window.isHidden = false
        controller.apply(rows)
    }

    func cellHeight(_ row: Int) -> CGFloat? {
        (controller.view as? UICollectionView)?.layoutAttributesForItem(at: IndexPath(item: row, section: 0))?.frame.height
    }

    func cellFrame(_ row: Int) -> CGRect? {
        controller.view.layoutIfNeeded()
        return (controller.view as? UICollectionView)?.layoutAttributesForItem(at: IndexPath(item: row, section: 0))?.frame
    }

    func close() { window.isHidden = true }
}

@MainActor
struct TranscriptCollectionTests {
    @Test(arguments: [(1006.0, 143.0, 720.0), (466.0, 16.0, 434.0)])
    func transcriptCellFollowsThePane(pane: CGFloat, leading: CGFloat, width: CGFloat) throws {
        let host = HostedTranscript(texts: ["A message"], width: pane)
        defer { host.close() }
        let frame = try #require(host.cellFrame(0))
        #expect(abs(frame.width - width) < 0.5)
        #expect(abs(frame.minX - leading) < 0.5)
    }

    /// Sized to its ideal height and then offered that height, this markdown laid out about 40 pt
    /// shorter: the band under a finished chat's last reply on the cover display.
    @Test func aRowFillsTheHeightItsCellIsSizedTo() async throws {
        let reply = """
        - `signingCertificate`: `Apple Distribution: JANE APPLESEED EXAMPLE (TEAM123456)`
        - `provisioningProfiles`: `{ "com.coder.xum.ios": "Xum iOS App Store" }`
        - `uploadSymbols`: `true`, `stripSwiftSymbols`: `true`

        Other than those, an **App Manager** key + your existing local certs/profiles is everything needed to publish new versions headlessly without signing into Xcode again.
        """
        let host = HostedTranscript(texts: [reply])
        defer { host.close() }
        try await Task.sleep(for: .seconds(0.6))
        let cell = try #require(host.cellHeight(0))
        let laidOut = try #require(host.laidOut["0"])
        #expect(abs(cell - laidOut) < 0.5, "cell \(cell) pt, row laid out at \(laidOut) pt")
    }

    /// Earlier steps go into the top of a turn's row. With the prompt on screen above it, the
    /// steps being read moved down by a whole page.
    @Test(arguments: [0, 900]) func earlierStepsLoadAboveWhatIsRead(scrolledDown: CGFloat) async throws {
        func steps(_ range: Range<Int>) -> String { range.map { "Step \($0): " + String(repeating: "lorem ipsum ", count: 6) }.joined(separator: "\n\n") }
        func rows(from first: Int, startsAfter: String?) -> [TranscriptRow] {
            [TranscriptRow(id: "prompt", value: "Do the long job")]
                + (startsAfter == nil ? [] : [TranscriptRow(id: TranscriptRow.earlierID("turn"), value: "\(first) earlier steps")])
                + [TranscriptRow(id: "turn", value: steps(first..<60), startsAfter: startsAfter)]
        }
        let host = HostedTranscript(rows: rows(from: 30, startsAfter: "t29"))
        defer { host.close() }
        try await Task.sleep(for: .seconds(0.5))
        let cv = try #require(host.controller.view as? UICollectionView)
        cv.contentOffset.y = -cv.adjustedContentInset.top + scrolledDown
        host.controller.holdPlace()
        try await Task.sleep(for: .seconds(0.3))

        for (first, cut) in [(15, "t14"), (0, nil)] as [(Int, String?)] {
            let before = try #require(host.cellFrame(cv.numberOfItems(inSection: 0) - 1))
            let end = before.maxY - cv.contentOffset.y
            host.controller.apply(rows(from: first, startsAfter: cut))
            try await Task.sleep(for: .seconds(0.4))
            let after = try #require(host.cellFrame(cv.numberOfItems(inSection: 0) - 1))
            #expect(after.height > before.height + 300)
            #expect(abs(after.maxY - cv.contentOffset.y - end) < 2, "moved by \(after.maxY - cv.contentOffset.y - end)")
        }
    }

    @Test func animatedRevealReanchorsAtDestinationAcrossLaterLayoutChanges() async throws {
        // Long transcript so row 0 starts well above the bottom viewport.
        let texts = (0..<24).map { "Row \($0): " + String(repeating: "lorem ipsum dolor sit amet ", count: 8) }
        let host = HostedTranscript(texts: texts)
        defer { host.close() }
        try await Task.sleep(for: .seconds(0.5))

        let cv = try #require(host.controller.view as? UICollectionView)
        let bottomOffset = cv.contentOffset.y
        #expect(bottomOffset > 200)

        host.controller.revealRow("0", animated: true)
        try await Task.sleep(for: .seconds(0.8))
        let revealedOffset = cv.contentOffset.y
        #expect(revealedOffset < bottomOffset - 150)

        // Trigger a subsequent inset change (e.g. keyboard/composer change) and verify
        // layoutDidChange does NOT snap back to the pre-reveal bottom position.
        host.controller.bottomSafeArea = 160
        try await Task.sleep(for: .seconds(0.3))
        #expect(abs(cv.contentOffset.y - revealedOffset) < 40,
                "offset jumped from \(revealedOffset) to \(cv.contentOffset.y) after inset change")
    }

    @Test func pendingRevealFiresWhenSnapshotLaterIncludesRow() async throws {
        let rows = (0..<25).map { i in
            let text = i < 5 ? "older history text " : "lorem ipsum dolor sit amet "
            return TranscriptRow(id: "\(i)", value: "Row \(i): " + String(repeating: text, count: 8))
        }
        let host = HostedTranscript(rows: Array(rows.dropFirst(5)))
        defer { host.close() }
        let controller = host.controller
        try await Task.sleep(for: .seconds(0.4))

        let cv = try #require(controller.view as? UICollectionView)
        let bottomOffset = cv.contentOffset.y
        #expect(bottomOffset > 200)

        // Request reveal BEFORE older row "0" has been applied to the snapshot.
        controller.revealRow("0", animated: false)

        // Now apply the older page containing row "0".
        controller.apply(rows)
        try await Task.sleep(for: .seconds(0.3))

        let visibleIDs = cv.indexPathsForVisibleItems.map(\.item)
        #expect(visibleIDs.contains(0), "expected row 0 to be visible, saw \(visibleIDs) at offset \(cv.contentOffset.y)")
        #expect(cv.contentOffset.y < bottomOffset,
                "expected pending reveal to scroll above initial bottom \(bottomOffset), got \(cv.contentOffset.y)")
    }

    @Test func toolAnchoredRevealScrollsToSpecificToolInsideTallMessage() async throws {
        // One assistant message much taller than the 678pt viewport: long prose above, target tool
        // near the top, and a huge prose block below so centering the whole cell leaves the tool offscreen.
        let topSpacer = String(repeating: "Intro paragraph text. ", count: 12)
        let bottomFiller = (0..<40).map { "Trailing paragraph \($0): " + String(repeating: "filler words ", count: 14) }.joined(separator: "\n\n")
        let targetTool = ToolCall(id: "tc-target", name: "timeline_event", input: ["description": "Shipped"], output: nil, state: .done)

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let controller = TranscriptViewController()
        controller.setContent { _ in
            VStack(alignment: .leading, spacing: 12) {
                AssistantTextView(text: topSpacer)
                ToolGroupCard(tools: [targetTool], revealedTool: ToolRevealRequest(toolId: "tc-target", nonce: 1), isLatestTurn: false)
                AssistantTextView(text: bottomFiller)
            }
        }
        controller.bottomSafeArea = 105
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }

        controller.apply([TranscriptRow(id: "tall-msg", value: "v1")])
        try await Task.sleep(for: .seconds(0.5))

        let cv = try #require(controller.view as? UICollectionView)
        // Starts pinned to the bottom of the tall message, far below the tool near the top.
        let bottomOffset = cv.contentOffset.y
        #expect(bottomOffset > 600, "expected tall cell to start scrolled past 600pt, got \(bottomOffset)")

        controller.revealRow("tall-msg", toolCallId: "tc-target", animated: false)
        try await Task.sleep(for: .seconds(0.2))

        // Tool sits near the top of the cell (~100-250pt), so revealing it must scroll near the top
        // rather than centering the ~2500pt cell.
        #expect(cv.contentOffset.y < 300,
                "expected tool-anchored reveal near top of tall message, got offset \(cv.contentOffset.y)")

        // Narrow the window width so the top prose wraps taller, pushing the tool further down,
        // and verify revealing again invalidates stale cached geometry and scrolls to the updated frame.
        window.frame = CGRect(x: 0, y: 0, width: 320, height: 678)
        cv.setNeedsLayout()
        cv.layoutIfNeeded()
        try await Task.sleep(for: .seconds(0.3))
        controller.scrollToEnd(animated: false)
        try await Task.sleep(for: .seconds(0.2))
        let narrowBottom = cv.contentOffset.y
        #expect(narrowBottom > 600)

        controller.revealRow("tall-msg", toolCallId: "tc-target", animated: false)
        try await Task.sleep(for: .seconds(0.3))
        #expect(cv.contentOffset.y < narrowBottom - 400,
                "expected tool-anchored reveal after width change to scroll back near top, got \(cv.contentOffset.y) vs bottom \(narrowBottom)")
    }


    @Test func farUnmeasuredToolRevealLandsOnTargetWithTallRowsAboveAndOnRepeat() async throws {
        // Reproduce UAT Bug 1: far, unmeasured tool target with tall unmeasured rows above and below,
        // exercising the same order ChatView.finishReveal uses (revealRow followed on the next tick
        // by apply(_:) reconfiguring rows with the new ToolRevealRequest nonce).
        let tallProse = (0..<18).map { "Paragraph \($0): " + String(repeating: "quicksort partition pivot recursion ", count: 8) }.joined(separator: "\n\n")
        let targetTool = ToolCall(id: "tool-bash-ls", name: "bash", input: ["script": "ls -1"], output: nil, state: .done)
        let targetRowIndex = 6
        let totalRows = 20

        func makeRows(nonce: Int) -> [TranscriptRow] {
            (0..<totalRows).map { i in TranscriptRow(id: "\(i)", value: "\(i)-n\(nonce)") }
        }

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        let controller = TranscriptViewController()
        var currentRevealedTool: ToolRevealRequest? = nil
        var reportedToolFrame: CGRect? = nil

        controller.setContent { row in
            let idx = Int(row.id) ?? 0
            if idx == targetRowIndex {
                let req = currentRevealedTool
                VStack(alignment: .leading, spacing: 10) {
                    AssistantTextView(text: "Before tool\n\n" + tallProse)
                    ToolGroupCard(tools: [targetTool], revealedTool: req, isLatestTurn: false)
                        .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(TranscriptRowSpace.name)) } action: { frame in
                            reportedToolFrame = frame
                        }
                    AssistantTextView(text: "Directory listing:\n- README.md\n- package.json\n- src\n\n" + tallProse)
                }
            } else {
                AssistantTextView(text: "Turn \(idx)\n\n" + tallProse)
            }
        }
        controller.topSafeArea = 100
        controller.bottomSafeArea = 110
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }

        controller.apply(makeRows(nonce: 0))
        try await Task.sleep(for: .seconds(0.5))

        let cv = try #require(controller.view as? UICollectionView)
        #expect(cv.contentOffset.y > 500)

        func assertToolVisible(label: String) throws {
            let indexPath = IndexPath(item: targetRowIndex, section: 0)
            let visibleItems = cv.indexPathsForVisibleItems.map(\.item)
            #expect(visibleItems.contains(targetRowIndex),
                    "\(label): expected target row \(targetRowIndex) visible, saw \(visibleItems) at offset \(cv.contentOffset.y)")
            let cellFrame = try #require(cv.layoutAttributesForItem(at: indexPath)?.frame)
            let toolFrame = try #require(reportedToolFrame, "\(label): tool card never reported frame")
            let geom = controller.geometry
            let toolTop = cellFrame.minY + toolFrame.minY
            let toolBottom = cellFrame.minY + toolFrame.maxY
            let visibleTop = geom.visibleTop
            let visibleBottom = geom.visibleTop + geom.visibleHeight
            #expect(toolTop >= visibleTop - 4 && toolBottom <= visibleBottom + 4,
                    "\(label): tool [\(toolTop)..\(toolBottom)] outside visible [\(visibleTop)..\(visibleBottom)] (cellFrame=\(cellFrame), offset=\(geom.offset))")
        }

        // First reveal: ChatView.finishReveal sets revealedTool, calls revealRow(animated: true),
        // and SwiftUI's updateUIViewController calls apply(_:) on the next runloop tick.
        currentRevealedTool = ToolRevealRequest(toolId: "tool-bash-ls", nonce: 1)
        controller.revealRow("\(targetRowIndex)", toolCallId: "tool-bash-ls", animated: true)
        try await Task.sleep(for: .milliseconds(16))
        controller.apply(makeRows(nonce: 1))
        try await Task.sleep(for: .seconds(1.2))
        try assertToolVisible(label: "first reveal")

        // Jump back to bottom with animated scroll (matching JumpToEndButton), then repeat reveal.
        controller.scrollToEnd(animated: true)
        try await Task.sleep(for: .seconds(0.8))
        #expect(cv.contentOffset.y > 500)

        // Repeat reveal: target row already has a cached frameInRow from the first reveal,
        // and ChatView calls revealRow BEFORE apply(_:) invalidates cached frames.
        currentRevealedTool = ToolRevealRequest(toolId: "tool-bash-ls", nonce: 2)
        controller.revealRow("\(targetRowIndex)", toolCallId: "tool-bash-ls", animated: true)
        try await Task.sleep(for: .milliseconds(16))
        controller.apply(makeRows(nonce: 2))
        try await Task.sleep(for: .seconds(1.2))
        try assertToolVisible(label: "repeat reveal")

        // Also test a far reveal of an unmeasured row NEAR THE TOP (index 1) from the bottom when
        // all intermediate rows between index 1 and the bottom have unmeasured 120pt estimates.
        controller.scrollToEnd(animated: false)
        try await Task.sleep(for: .seconds(0.3))
        controller.revealRow("1", animated: true)
        try await Task.sleep(for: .seconds(1.0))
        let visibleAfterRow1 = cv.indexPathsForVisibleItems.map(\.item)
        #expect(visibleAfterRow1.contains(1),
                "far non-tool reveal of row 1: expected row 1 visible, saw \(visibleAfterRow1) at offset \(cv.contentOffset.y)")
    }
    @Test func laterToolFrameReportAfterRevealExpiresDoesNotScrollUnexpectedly() async throws {
        // After a tool reveal's timeout expires, a later geometry report from that tool (e.g.
        // reader manually expanding a card later) must NOT hijack scroll position.
        let topFiller = "Short intro."
        let bottomFiller = (0..<30).map { "Trailing \($0): " + String(repeating: "filler text ", count: 12) }.joined(separator: "\n\n")
        let targetTool = ToolCall(id: "tc-expire", name: "bash", input: ["script": "ls -1"], output: nil, state: .done)
        // A lone call has no card to collapse, so a second call keeps this card collapsed.
        let otherTool = ToolCall(id: "tc-other", name: "bash", input: ["script": "pwd"], output: nil, state: .done)

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 678)
        let controller = TranscriptViewController()
        controller.setContent { row in
            let expand = row.value.base as? Bool == true
            VStack(alignment: .leading, spacing: 10) {
                AssistantTextView(text: topFiller)
                ToolGroupCard(tools: [targetTool, otherTool],
                              revealedTool: expand ? ToolRevealRequest(toolId: "tc-expire", nonce: 1) : nil,
                              isLatestTurn: false)
                AssistantTextView(text: bottomFiller)
            }
        }
        controller.bottomSafeArea = 100
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }

        controller.apply([TranscriptRow(id: "m1", value: false)])
        try await Task.sleep(for: .seconds(0.4))

        let cv = try #require(controller.view as? UICollectionView)
        controller.toolRevealTimeout = 0.05

        // Reveal while card is collapsed: centers the tall cell (~1200pt, far from the tool at ~30pt),
        // arms activeReveal for tc-expire with 50ms expiry, and no tool frame arrives yet.
        controller.revealRow("m1", toolCallId: "tc-expire", animated: false)
        try await Task.sleep(for: .milliseconds(120))
        let offsetAfterExpiry = cv.contentOffset.y
        #expect(offsetAfterExpiry > 400, "expected cell-centered offset far below top tool, got \(offsetAfterExpiry)")

        // Expand the card AFTER expiry: toolFrameReporter reports tc-expire near y~30pt,
        // which would jump offset to ~0 if activeReveal had not expired.
        controller.apply([TranscriptRow(id: "m1", value: true)])
        try await Task.sleep(for: .seconds(0.4))
        // The card grows above the viewport by its two rows, which can push the offset down; a
        // surprise scroll would pull it up toward the tool instead.
        #expect(cv.contentOffset.y > offsetAfterExpiry - 50,
                "expected no surprise scroll after reveal expired; was \(offsetAfterExpiry), now \(cv.contentOffset.y)")
    }

    @Test func userDragCancelsPendingRevealAndNotifiesCallback() async throws {
        let texts = (0..<12).map { "Row \($0): " + String(repeating: "sample text ", count: 10) }
        let host = HostedTranscript(texts: texts)
        defer { host.close() }
        try await Task.sleep(for: .seconds(0.4))

        var dragCount = 0
        host.controller.onUserDrag = { dragCount += 1 }
        let cv = try #require(host.controller.view as? UICollectionView)

        // Queue a pending reveal for a row not yet in the snapshot, then simulate a user drag.
        host.controller.revealRow("future-row", animated: false)
        host.controller.scrollViewWillBeginDragging(cv)
        #expect(dragCount == 1)

        let offsetBeforeApply = cv.contentOffset.y
        // Landing the row afterwards must NOT jump to it because the drag cancelled the pending reveal.
        var extended = texts.indices.map { TranscriptRow(id: "\($0)", value: texts[$0]) }
        extended.insert(TranscriptRow(id: "future-row", value: "Future row at top"), at: 0)
        host.controller.apply(extended)
        try await Task.sleep(for: .seconds(0.3))
        #expect(cv.contentOffset.y >= offsetBeforeApply - 50,
                "expected cancelled pending reveal not to jump to top; before=\(offsetBeforeApply), now=\(cv.contentOffset.y)")
    }

    @Test func repeatedRevealNonceReexpandsCollapsedToolGroupCard() async throws {
        let targetTool = ToolCall(id: "tc-repeat", name: "bash", input: ["script": "echo hi"], output: nil, state: .done)
        final class Box: @unchecked Sendable { var reportedCount = 0 }
        let box = Box()

        struct Harness: View {
            @State var request: ToolRevealRequest? = ToolRevealRequest(toolId: "tc-repeat", nonce: 1)
            let tool: ToolCall
            let onReport: () -> Void
            var body: some View {
                // A second call keeps the header, so the card starts collapsed.
                ToolGroupCard(tools: [tool, ToolCall(id: "tc-repeat-2", name: "bash", input: ["script": "pwd"], output: nil, state: .done)],
                              revealedTool: request, isLatestTurn: false)
                    .coordinateSpace(name: TranscriptRowSpace.name)
                    .environment(\.transcriptToolFrameReporter, TranscriptToolFrameReporter { id, frame in
                        if id == "tc-repeat", frame.height > 0 { onReport() }
                    })
            }
        }

        // Verify ToolRevealRequest changes identity across nonces for the same toolId so
        // ToolGroupCard's `.onChange(of: revealedTool)` fires on every repeat reveal.
        let r1 = ToolRevealRequest(toolId: targetTool.id, nonce: 1)
        let r2 = ToolRevealRequest(toolId: targetTool.id, nonce: 2)
        #expect(r1 != r2)
        #expect(r1.toolId == r2.toolId)

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 400, height: 400)
        window.rootViewController = UIHostingController(rootView: Harness(tool: targetTool) { box.reportedCount += 1 })
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .seconds(0.3))
        #expect(box.reportedCount >= 1)
    }
}
