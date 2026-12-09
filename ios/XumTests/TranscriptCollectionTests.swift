import SwiftUI
import Testing
import UIKit
@testable import Xum

/// The heights rows laid out at, by row ID.
@MainActor
private final class LaidOutHeights {
    var byID: [String: CGFloat] = [:]
}

/// The real transcript collection view in a window of the iPhone Duo cover display's size,
/// where the gap was reported.
@MainActor
private final class HostedTranscript {
    let controller = TranscriptViewController()
    let laidOut = LaidOutHeights()
    private let window: UIWindow

    init(texts: [String]) {
        // SwiftUI updates hosted cells only in a window of a connected scene.
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let laidOut = laidOut
        controller.content = { id in
            AnyView(AssistantTextView(text: texts[Int(id)!])
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { laidOut.byID[id] = $0 })
        }
        controller.bottomSafeArea = 105
        window.rootViewController = controller
        window.isHidden = false
        controller.apply(texts.indices.map { TranscriptRow(id: "\($0)", value: texts[$0]) })
    }

    func cellHeight(_ row: Int) -> CGFloat? {
        (controller.view as? UICollectionView)?.layoutAttributesForItem(at: IndexPath(item: row, section: 0))?.frame.height
    }

    func close() { window.isHidden = true }
}

@MainActor
struct TranscriptCollectionTests {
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
        let laidOut = try #require(host.laidOut.byID["0"])
        #expect(abs(cell - laidOut) < 0.5, "cell \(cell) pt, row laid out at \(laidOut) pt")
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
        let initial = (5..<25).map { "Row \($0): " + String(repeating: "lorem ipsum dolor sit amet ", count: 8) }
        var texts = Dictionary(uniqueKeysWithValues: (5..<25).map { ("\($0)", initial[$0 - 5]) })
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let controller = TranscriptViewController()
        controller.content = { id in AnyView(AssistantTextView(text: texts[id] ?? "")) }
        controller.bottomSafeArea = 105
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }

        let initialRows = (5..<25).map { TranscriptRow(id: "\($0)", value: texts["\($0)"]!) }
        controller.apply(initialRows)
        try await Task.sleep(for: .seconds(0.4))

        let cv = try #require(controller.view as? UICollectionView)
        let bottomOffset = cv.contentOffset.y
        #expect(bottomOffset > 200)

        // Request reveal BEFORE older row "0" has been applied to the snapshot.
        controller.revealRow("0", animated: false)

        // Now apply the older page containing row "0".
        for i in 0..<5 { texts["\(i)"] = "Row \(i): " + String(repeating: "older history text ", count: 8) }
        let expandedRows = (0..<25).map { TranscriptRow(id: "\($0)", value: texts["\($0)"]!) }
        controller.apply(expandedRows)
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
        controller.content = { _ in
            AnyView(
                VStack(alignment: .leading, spacing: 12) {
                    AssistantTextView(text: topSpacer)
                    ToolGroupCard(tools: [targetTool], revealedTool: ToolRevealRequest(toolId: "tc-target", nonce: 1), isLatestTurn: false)
                    AssistantTextView(text: bottomFiller)
                }
            )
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

    @Test func repeatedRevealNonceReexpandsCollapsedToolGroupCard() async throws {
        let targetTool = ToolCall(id: "tc-repeat", name: "bash", input: ["script": "echo hi"], output: nil, state: .done)
        final class Box: @unchecked Sendable { var reportedCount = 0 }
        let box = Box()

        struct Harness: View {
            @State var request: ToolRevealRequest? = ToolRevealRequest(toolId: "tc-repeat", nonce: 1)
            let tool: ToolCall
            let onReport: () -> Void
            var body: some View {
                ToolGroupCard(tools: [tool], revealedTool: request, isLatestTurn: false)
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
