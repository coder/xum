import Foundation
import Testing
@testable import Xum

@MainActor
struct DeferredSendTests {
    private func store(_ server: FakeServer = FakeServer()) -> ChatStore {
        ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                  call: { try await server.call($0, $1) })
    }

    /// A replay that begins and catches up in one go still counts, so the chat sends the Send it
    /// deferred while reconnecting.
    @Test func everyCatchUpCounts() {
        let s = store()
        s.apply(["type": "caught-up"])
        let before = s.catchUps
        s.apply(["type": "message", "id": "u1", "role": "user", "parts": [["type": "text", "text": "hi"]], "metadata": [:]])
        s.apply(["type": "caught-up"])
        #expect(s.caughtUp)
        #expect(s.catchUps == before + 1)
    }

    /// A deferred Send waits for files still being read instead of being dropped.
    @Test func aDeferredSendWaitsForAttachmentsThenGoes() async {
        let s = store()
        s.draft.setText("hello")
        s.deferredSend = .turnEnd
        var finishLoad: CheckedContinuation<Void, Never>?
        s.attachFiles(count: 1) {
            await withCheckedContinuation { finishLoad = $0 }
            return []
        }
        #expect(s.deferredSendToMake() == nil)
        #expect(s.deferredSend == .turnEnd)
        for _ in 0..<20 { await Task.yield() }
        finishLoad?.resume()
        for _ in 0..<20 { await Task.yield() }
        #expect(s.deferredSendToMake() == .turnEnd)
    }

    /// Clearing the composer cancels the deferred Send, so a later draft is not sent unasked.
    @Test func anEmptiedComposerCancelsTheDeferredSend() {
        let s = store()
        s.deferredSend = .toolEnd
        #expect(s.deferredSendToMake() == nil)
        #expect(s.deferredSend == nil)
    }
}
