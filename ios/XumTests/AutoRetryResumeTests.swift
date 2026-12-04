import Foundation
import Testing
@testable import Xum

/// Holds the replies of one procedure until `release`.
@MainActor
final class ReplyGate {
    var holding = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    func pass() async { if holding { await withCheckedContinuation { waiting.append($0) } } }
    func release() {
        holding = false
        let w = waiting
        waiting = []
        w.forEach { $0.resume() }
    }
}

@MainActor
struct AutoRetryResumeTests {
    private func store(_ server: FakeServer, gate: ReplyGate) -> ChatStore {
        server.answers["workspace/setAutoRetryEnabled"] = ["success": true, "data": ["previousEnabled": false]]
        server.answers["workspace/resumeStream"] = ["success": true, "data": ["started": true]]
        let s = ChatStore(workspaceId: "ws", client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "t"),
                          call: { p, b in
                              let reply = try await server.call(p, b)
                              if p == "workspace/setAutoRetryEnabled" { await gate.pass() }
                              return reply
                          })
        s.apply(["type": "caught-up"])
        return s
    }

    private func settle() async {
        for _ in 0..<40 { await Task.yield() }
    }

    private func toggles(_ server: FakeServer) -> [Bool] {
        server.bodies("workspace/setAutoRetryEnabled").compactMap { $0["enabled"]?.bool }
    }

    @Test func closingWhileRetryWaitsForTheEnableTurnsAutoRetryBackOff() async {
        let server = FakeServer()
        let gate = ReplyGate()
        gate.holding = true
        let s = store(server, gate: gate)
        let retrying = Task { await s.retry(options: [:]) }
        await settle()
        s.close()
        gate.release()
        await retrying.value
        await settle()
        #expect(toggles(server) == [true, false])
        #expect(server.bodies("workspace/resumeStream").isEmpty)
    }

    @Test func aStartedRetryShowsTheTurnStartingUntilItsFirstEvent() async {
        let server = FakeServer()
        let s = store(server, gate: ReplyGate())
        await s.retry(options: [:])
        // The card offers no second Retry before the attempt shows up.
        #expect(s.isStreaming)
        s.apply(["type": "stream-lifecycle", "phase": "preparing"])
        #expect(s.isStreaming)
    }

    @Test func aRetryWaitsForTheRollbackOfTheAttemptBefore() async {
        let server = FakeServer()
        let gate = ReplyGate()
        let s = store(server, gate: gate)
        await s.retry(options: [:])
        s.apply(["type": "stream-lifecycle", "phase": "streaming"])
        gate.holding = true
        s.apply(["type": "stream-abort", "messageId": "m1"])
        s.apply(["type": "stream-lifecycle", "phase": "failed"])
        await settle()
        let retrying = Task { await s.retry(options: [:]) }
        await settle()
        // The new enable must not reach the server before the old attempt's rollback is answered.
        #expect(toggles(server) == [true, false])
        gate.release()
        await retrying.value
        await settle()
        #expect(toggles(server) == [true, false, true])
    }
}
