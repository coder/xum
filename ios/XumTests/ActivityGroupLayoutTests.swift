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

    @Test(arguments: [false, true])
    func revealOpensTheOwningEventAndEarlierStep(reveal: Bool) async throws {
        let tools = (0..<6).map { ToolCall(id: "step-\($0)", name: "bash", input: ["script": "test"], state: .done) }
        let trigger = SpecialMessage.machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "prompt"))
        let work = ChatMessage(id: "reply", role: .assistant, parts: tools.map(ChatPart.tool))
        let items = TranscriptItem.build([ChatMessage(id: "a", role: .user, parts: [], special: trigger),
                                          ChatMessage(id: "b", role: .user, parts: [], special: trigger), work,
                                          ChatMessage(id: "user", role: .user, parts: [])])
        let group = try #require(items.first?.activity)
        var state = ActivityExpansion()
        #expect(!state.isExpanded(group))
        let match = state.reveal(messageId: work.id, in: items)
        let target = try #require(match)
        #expect(target.row == group.id && target.event == "b")
        #expect(state.isExpanded(group))
        #expect(state.events == ["b"])
        let request = reveal ? ToolRevealRequest(toolId: "step-0", nonce: 1) : nil
        let row = ActivityGroupRow(group: group, expanded: state.isExpanded(group), openEvents: state.events, revealedTool: request)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        var reported: Set<String> = []
        let view = ActivityGroupView(row: row, toggleGroup: {}, toggleEvent: { _ in }, inspect: { _ in }) { event, compact in
            ToolGroupCard(tools: event.tools, revealedTool: request, isLatestTurn: false, activityCompact: compact)
        }
        .environment(\.transcriptToolFrameReporter, TranscriptToolFrameReporter { id, _ in
            if id.hasPrefix("step-") { reported.insert(id) }
        })
        .coordinateSpace(name: TranscriptRowSpace.name)
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        defer { window.isHidden = true }
        let expected = Set(tools.dropFirst(reveal ? 0 : 1).map(\.id))
        await eventually { reported == expected }
        #expect(reported == expected)
    }
}
