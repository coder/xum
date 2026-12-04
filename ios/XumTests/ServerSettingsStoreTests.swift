import Foundation
import Testing
@testable import Xum

/// Calls that wait until the test answers them, each tagged with the server it went to.
@MainActor
final class HeldCalls {
    struct Pending {
        var procedure: String
        var body: JSONValue?
        var server: String?
        var reply: CheckedContinuation<JSONValue, Error>
    }

    var current: String? = "A"
    private(set) var pending: [Pending] = []
    private(set) var sent: [(procedure: String, server: String?)] = []

    func call(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        let server = current
        sent.append((procedure, server))
        return try await withCheckedThrowingContinuation { pending.append(Pending(procedure: procedure, body: body, server: server, reply: $0)) }
    }

    func answer(server: String, _ procedure: String, _ value: JSONValue) async throws {
        try await waitFor(server: server, procedure)
        let i = try #require(pending.firstIndex { $0.server == server && $0.procedure == procedure })
        pending.remove(at: i).reply.resume(returning: value)
    }

    func fail(server: String, _ procedure: String, _ error: Error) async throws {
        try await waitFor(server: server, procedure)
        let i = try #require(pending.firstIndex { $0.server == server && $0.procedure == procedure })
        pending.remove(at: i).reply.resume(throwing: error)
    }

    func waitFor(server: String, _ procedure: String) async throws {
        for _ in 0..<200 where !pending.contains(where: { $0.server == server && $0.procedure == procedure }) {
            await Task.yield()
        }
    }
}

@MainActor
struct ServerSettingsStoreSwitchTests {
    private func store(_ net: HeldCalls) -> ServerSettingsStore {
        ServerSettingsStore(call: net.call, currentServerID: { net.current })
    }

    private func settle() async {
        for _ in 0..<50 { await Task.yield() }
    }

    @Test func lateConfigFromThePreviousServerDoesNotReplaceTheNewOne() async throws {
        let net = HeldCalls()
        let s = store(net)
        let a = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        net.current = "B"
        let b = Task { await s.load(serverID: "B") }
        try await net.answer(server: "B", "config/getConfig", ["name": "B"])
        await b.value
        try await net.answer(server: "A", "config/getConfig", ["name": "A"])
        await a.value
        #expect(s.config?["name"] == "B")
        #expect(s.loadedServerID == "B")
    }

    @Test func lateFailureFromThePreviousServerShowsNoError() async throws {
        let net = HeldCalls()
        let s = store(net)
        let a = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        net.current = "B"
        try await net.fail(server: "A", "config/getConfig", APIError.rejected("A is offline"))
        await a.value
        #expect(s.loadError == nil)
    }

    @Test func writeQueuedForThePreviousServerIsNotSentToTheNewOne() async throws {
        let net = HeldCalls()
        let s = store(net)
        let first = Task { await s.send(SettingsCall("config/updateFirst", ["v": 1])) }
        try await net.waitFor(server: "A", "config/updateFirst")
        let second = Task { await s.send(SettingsCall("config/updateSecond", ["v": 2])) }
        await settle()
        net.current = "B"
        try await net.answer(server: "A", "config/updateFirst", .null)
        for _ in 0..<10 {
            await settle()
            for p in net.pending { try await net.answer(server: p.server ?? "", p.procedure, ["name": .string(p.server ?? "")]) }
        }
        await first.value
        await second.value
        #expect(!net.sent.contains { $0.server == "B" })
        #expect(s.config?["name"] != "A")
    }

    @Test func listReadFromThePreviousServerIsCancelled() async throws {
        let net = HeldCalls()
        let s = store(net)
        let read = Task { try await s.perform(SettingsCall("mcp/list", nil)) }
        try await net.waitFor(server: "A", "mcp/list")
        net.current = "B"
        try await net.answer(server: "A", "mcp/list", ["a-server": [:]])
        await #expect(throws: CancellationError.self) { try await read.value }
    }
}
