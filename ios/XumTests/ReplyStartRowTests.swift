import Foundation
import Testing
@testable import Xum

/// A reply's row takes space in the transcript only once it has something to show (#8337).
@MainActor
struct ReplyStartRowTests {
    private func store() -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"))
        s.apply(["type": "caught-up"])
        s.apply(["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "hi"]],
                 "metadata": ["historySequence": 1]])
        return s
    }

    private func shown(_ s: ChatStore) -> [String] {
        s.messages.filter(ChatView.showsRow).map(\.id)
    }

    @Test func footerRequiresVisibleReplyTextAtATurnBoundary() {
        let wake = ChatMessage(id: "w", role: .user, parts: [],
                               special: .machine(MachineRow(kind: .backgroundWake, summary: "wake", content: "")))
        let tool = ToolCall(id: "b", name: "bash", input: [:], state: .done)
        var reply = ChatMessage(id: "r", role: .assistant, parts: [.tool(tool)])
        #expect(!ChatView.showFooter(at: 0, in: [reply, wake]))
        reply.parts += [.reasoning(id: "thought", "thinking"), .text(id: "gap", " \n")]
        #expect(!ChatView.showFooter(at: 0, in: [reply]))
        reply.parts.append(.text(id: "answer", "done"))
        #expect(ChatView.showFooter(at: 0, in: [reply, wake]))
        #expect(!ChatView.showFooter(at: 0, in: [reply, reply]))
        reply.isStreaming = true
        #expect(!ChatView.showFooter(at: 0, in: [reply]))
    }

    @Test func aStartedReplyShowsNoRowUntilItsFirstContent() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "a1", "model": "m", "historySequence": 2])
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        #expect(shown(s) == ["u1"])
        s.apply(["type": "stream-delta", "messageId": "a1", "delta": "Hel"])
        #expect(shown(s) == ["u1", "a1"])
    }

    @Test func aStartedCompactionShowsItsRowAtOnce() {
        let s = store()
        s.apply(["type": "stream-start", "messageId": "a1", "model": "m", "agentId": "compact", "historySequence": 2])
        #expect(shown(s) == ["u1", "a1"])
    }

    @Test func aPersistedEmptyReplyShowsNoRow() {
        let s = store()
        s.apply(["type": "message", "id": "a1", "role": "assistant", "parts": [], "metadata": ["historySequence": 2]])
        #expect(s.messages.map(\.id) == ["u1", "a1"])
        #expect(shown(s) == ["u1"])
    }
}
