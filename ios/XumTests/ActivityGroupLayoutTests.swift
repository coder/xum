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

    @Test func liveTailIsStillTappableWithHistoryCollapsed() throws {
        let trigger = SpecialMessage.machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "prompt"))
        let tool = ToolCall(id: "run", name: "bash", input: ["script": "build"], state: .running)
        let messages = [ChatMessage(id: "a", role: .user, parts: [], special: trigger),
                        ChatMessage(id: "b", role: .user, parts: [], special: trigger),
                        ChatMessage(id: "live", role: .assistant, parts: [.tool(tool)], isStreaming: true)]
        let group = try #require(TranscriptItem.build(messages).first?.activity)
        let row = ActivityGroupRow(group: group, expanded: false, openEvents: [])
        let view = ActivityGroupView(row: row, toggleGroup: {}, toggleEvent: { _ in }, inspect: { _ in }) { _, _ in EmptyView() }
        let size = UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: 720, height: 678))
        #expect(size.height >= XumMetrics.touchTarget + XumMetrics.rowMinHeight)
    }

    @Test func prependingToTheVisibleGroupKeepsTheOriginalEventsInPlace() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let controller = TranscriptViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        let view = try #require(controller.view as? UICollectionView)
        func render(_ start: Int) throws {
            let messages = (start..<20).map { index in
                ChatMessage(id: "m\(index)", role: .user, parts: [],
                            special: .machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "prompt")))
            }
            let group = try #require(TranscriptItem.build(messages).first?.activity)
            let value = ActivityGroupRow(group: group, expanded: true, openEvents: [])
            controller.content = { _ in AnyView(Color.clear.frame(height: CGFloat(group.events.count) * 64)) }
            controller.apply([TranscriptRow(id: group.id, value: value)])
            view.layoutIfNeeded()
        }
        try render(5)
        await eventually { view.contentSize.height > 950 }
        view.contentOffset.y = 50
        controller.holdPlace()
        let original = view.contentOffset.y
        try render(0)
        await eventually { view.contentSize.height > 1280 }
        #expect(abs(view.contentOffset.y - original - 5 * 64) < 1)
    }

    @Test func expandingAnEventDoesNotConsumeTheShortChatsTopInset() async throws {
        struct CaptureIntent: View {
            @Environment(\.transcriptLayoutIntent) private var intent
            let capture: (TranscriptLayoutIntent?) -> Void
            var body: some View { Color.clear.onAppear { capture(intent) } }
        }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        let controller = TranscriptViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        let view = try #require(controller.view as? UICollectionView)
        let wake = ChatMessage(id: "a", role: .user, parts: [],
                               special: .machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "prompt")))
        let group = try #require(TranscriptItem.build([wake]).first?.activity)
        var intent: TranscriptLayoutIntent?
        func render(height: CGFloat) {
            controller.content = { _ in AnyView(CaptureIntent { intent = $0 }.frame(height: height)) }
            let value = ActivityGroupRow(group: group, expanded: true, openEvents: height > 420 ? [wake.id] : [])
            controller.apply([TranscriptRow(id: group.id, value: value)])
            view.layoutIfNeeded()
        }
        render(height: 420)
        await eventually { intent != nil && view.contentSize.height >= 420 && view.contentOffset.y < 0 }
        try #require(view.contentOffset.y < 0)
        let start = view.contentOffset.y
        let toggle = try #require(intent)
        toggle()
        render(height: 780)
        await eventually { view.contentSize.height >= 780 }
        #expect(view.contentSize.height >= 780)
        #expect(abs(view.contentOffset.y - start) < 1)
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
