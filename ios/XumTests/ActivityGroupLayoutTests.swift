import SwiftUI
import Testing
import UIKit
@testable import Xum

@MainActor
struct ActivityGroupLayoutTests {
    @Test(arguments: [720, 600, 530, 466, 402, 375])
    func groupUsesTheMeasuredColumn(width: Int) async throws {
        func wake(_ title: String) -> ChatMessage {
            ChatMessage(id: title, role: .user, parts: [], timestamp: Date(timeIntervalSince1970: 0),
                        special: .machine(MachineRow(kind: .backgroundWake, summary: title, content: "prompt")))
        }
        let long = String(repeating: "Test selection replacement with a hardware keyboard ", count: 3)
        let group = try #require(TranscriptItem.build([wake("Build"), wake(long)]).first?.activity)
        let row = ActivityGroupRow(group: group, expanded: true, openEvents: [])
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 678)
        var heights: [String: CGFloat] = [:]
        let view = ActivityGroupView(row: row, toggleGroup: {}, toggleEvent: { _ in }, inspect: { _ in }) { _, _ in EmptyView() }
            .environment(\.transcriptToolFrameReporter, TranscriptToolFrameReporter { heights[$0] = $1.height })
            .coordinateSpace(name: TranscriptRowSpace.name)
            .dynamicTypeSize(.large)
            .frame(width: CGFloat(width))
            .fixedSize(horizontal: false, vertical: true)
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        defer { window.isHidden = true }
        let compact = width < 600
        await eventually { heights.count == 2 && (!compact || (heights["event." + long] ?? 0) > 60) }
        let shortHeight = try #require(heights["event.Build"])
        let longHeight = try #require(heights["event." + long])
        #expect(abs(shortHeight - (compact ? 64 : 56)) < 1)
        #expect(abs(longHeight - (compact ? 84 : 56)) < 1, "height: \(longHeight)")
    }
}
