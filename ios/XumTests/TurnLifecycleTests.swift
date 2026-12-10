import Foundation
import Testing
@testable import Xum

@MainActor
struct TurnLifecycleTests {
    private struct Refused: Error {}

    private func store(_ server: FakeServer, refuseBeginSend: @escaping () -> Bool = { false }) -> ChatStore {
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              if p == "drafts/beginSend", refuseBeginSend() { throw Refused() }
                              return try await server.call(p, b)
                          })
        s.draft.retryDelay = { _ in .milliseconds(1) }
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func send(_ s: ChatStore, _ text: String) -> Task<Void, Error> {
        s.draft.setText(text)
        return Task { try await s.send(text, model: "m", agentId: "exec", thinking: nil) }
    }

    @Test func stopTappedBeforeTheSendReachesTheServerIsFencedAtItsReceiverFirst() async throws {
        let server = FakeServer()
        server.holdLookups = true
        let s = store(server)
        s.apply(["type": "caught-up"])
        let sending = send(s, "hi")
        await settle()
        #expect(s.isStreaming)
        let stopping = Task { try await s.interrupt() }
        await settle()
        server.releaseLookups()
        await settle()
        _ = try? await sending.value
        _ = try? await stopping.value
        let sendId = try #require(server.bodies("drafts/beginSend").first?["pendingSend"]?["sendId"])
        let stopAt = try #require(server.procedures().firstIndex(of: "workspace/interruptStream"))
        let fenceAt = server.calls.firstIndex {
            $0.procedure == "workspace/getSendStatus" && ($0.body?["sendIds"]?.array ?? []).contains(sendId)
        }
        // The interrupt must not overtake the send: the send is looked up (refused if it has not
        // arrived) before the interrupt goes out.
        #expect(fenceAt.map { $0 < stopAt } == true)
        server.finishSend()
    }

    @Test func aRefusedSecondMessageKeepsStopWhileTheFirstIsStillStarting() async throws {
        let server = FakeServer()
        var refuse = false
        let s = store(server, refuseBeginSend: { refuse })
        s.apply(["type": "caught-up"])
        let first = send(s, "one")
        await settle()
        try await first.value
        #expect(s.isStreaming)
        refuse = true
        let second = send(s, "two")
        await settle()
        _ = try? await second.value
        #expect(s.notSent != nil)
        // Message one is still on its way to start a turn: Stop stays.
        #expect(s.isStreaming)
        server.finishSend()
    }

    @Test func aReconnectDuringASendKeepsStopUntilTheSendsTurnShowsUp() async throws {
        let server = FakeServer()
        server.holdLookups = true
        let s = store(server)
        s.apply(["type": "caught-up"])
        let sending = send(s, "hi")
        await settle()
        // The stream drops and replays: its snapshot predates the send.
        s.beginReplay()
        s.apply(["type": "stream-lifecycle", "phase": "idle"])
        s.apply(["type": "caught-up"])
        #expect(s.isStreaming)
        server.releaseLookups()
        await settle()
        try await sending.value
        #expect(s.isStreaming)
        s.apply(["type": "stream-lifecycle", "phase": "preparing"])
        s.apply(["type": "stream-lifecycle", "phase": "idle"])
        #expect(!s.isStreaming)
        server.finishSend()
    }
}
