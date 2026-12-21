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
        ServerSettingsStore(callRaw: net.call, currentServerID: { net.current })
    }

    private func settle() async {
        for _ in 0..<50 { await Task.yield() }
    }

    @Test func aReadStartedBeforeAWriteCannotUndoItsReconciledSnapshot() async throws {
        let net = HeldCalls()
        let s = ServerSettingsStore(callRaw: { procedure, body in
            guard procedure == "config/getConfig" else { return .null }
            if net.sent.isEmpty { return try await net.call(procedure, body) }
            return ["enabled": true]
        }, currentServerID: { net.current })
        let read = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        try #require(!net.pending.isEmpty)
        #expect(await s.send(SettingsCall("config/update", ["enabled": true])))
        try await net.answer(server: "A", "config/getConfig", ["enabled": false])
        await read.value
        #expect(s.config?["enabled"] == true)
    }

    @Test func cancelledScreenRefreshDoesNotSuppressTheInitialSnapshot() async throws {
        let net = HeldCalls()
        let s = ServerSettingsStore(callRaw: { procedure, body in
            if net.sent.isEmpty { return try await net.call(procedure, body) }
            throw CancellationError()
        }, currentServerID: { net.current })
        let initial = Task { await s.load(serverID: "A", reportFailure: false) }
        try await net.waitFor(server: "A", "config/getConfig")
        try #require(!net.pending.isEmpty)
        await s.load(serverID: "A")
        try await net.answer(server: "A", "config/getConfig", ["enabled": true])
        await initial.value
        #expect(s.config?["enabled"] == true)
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
        net.current = "A"
        #expect(s.config == nil)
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

/// A failed settings write surfaces as an alert on the page that made it, and a write the
/// server rejects as unknown input (experiments/set on an older server) names the fix.
@MainActor
struct SettingsSaveErrorTests {
    /// The exact body an older server sends for experiments/set with an id its zod enum lacks
    /// (reproduced through the oRPC OpenAPIHandler chain; coder/xum#8624).
    private static let experiment400Body = """
    {"defined":false,"inferable":false,"code":"BAD_REQUEST","message":"Input validation failed",
     "data":{"issues":[{"code":"invalid_value","values":["memory","bash-only"],
       "path":["experimentId"],"message":"Invalid option: expected one of \\"memory\\"|\\"bash-only\\""}]}}
    """

    private func validation400(path: [String]) -> APIError {
        let jsonPath = path.map { "\"\($0)\"" }.joined(separator: ",")
        return .http(400, """
        {"code":"BAD_REQUEST","message":"Input validation failed",
         "data":{"issues":[{"code":"invalid_type","path":[\(jsonPath)],"message":"Invalid input"}]}}
        """)
    }

    @Test func theReproBodyMatchesTheExperimentIdIssue() {
        let error = APIError.http(400, Self.experiment400Body)
        #expect(APIError.validationIssue(error, path: ["experimentId"]))
        #expect(!APIError.validationIssue(error, path: ["enabled"]))
    }

    @Test func aWrongPathOrCodeDoesNotMatch() {
        #expect(!APIError.validationIssue(validation400(path: ["experimentId", "nested"]), path: ["experimentId"]))
        #expect(APIError.validationIssue(validation400(path: ["experimentId"]), path: ["experimentId"]))
        #expect(!APIError.validationIssue(APIError.http(400, "{\"code\":\"FORBIDDEN\"}"), path: ["experimentId"]))
        #expect(!APIError.validationIssue(APIError.http(400, "{\"message\":\"Input validation failed\"}"), path: ["experimentId"]),
                "No structured issues: nothing to match, the localized text stays")
    }

    private func store(_ net: HeldCalls) -> ServerSettingsStore {
        ServerSettingsStore(callRaw: net.call, currentServerID: { net.current })
    }

    private func settle() async {
        for _ in 0..<50 { await Task.yield() }
    }

    @Test func anUnknownExperimentNamesTheServerUpdate() async throws {
        let net = HeldCalls()
        let s = store(net)
        let load = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", ["experiments": ["memory": true]])
        await load.value

        let write = Task { await s.send(SettingsCalls.experiment("bash-only", true), optimistic: { c in
            c = c.mergePatched(with: ["experiments": ["bash-only": true]])
        }) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.fail(server: "A", "experiments/set", APIError.http(400, Self.experiment400Body))
        // The failed write re-reads the config before it settles.
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", ["experiments": ["memory": true]])
        await write.value
        await settle()

        #expect(s.saveError == ServerSettingsStore.experimentMissingText)
        #expect(s.experiment("bash-only") == false, "The optimistic toggle reverts to the saved config")
        #expect(s.experiment("memory") == true)
    }

    @Test func aGenericValidationFailureKeepsTheServerText() async throws {
        let net = HeldCalls()
        let s = store(net)
        let load = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await load.value

        let write = Task { await s.send(SettingsCall("experiments/set", ["experimentId": "bash-only", "enabled": true])) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.fail(server: "A", "experiments/set", APIError.http(400, "{\"message\":\"Input validation failed\"}"))
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await write.value
        await settle()
        #expect(s.saveError == "Input validation failed")
    }

    /// The write result, not the dismissible presentation state, tells a caller the write landed
    /// (Codex #8643: OK clears `saveError` while the settling write is still in flight).
    @Test func aFailedWriteReturnsFalseAndASuccessReturnsTrue() async throws {
        let net = HeldCalls()
        let s = store(net)
        let load = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await load.value

        let failed = Task { await s.send(SettingsCall("experiments/set", ["experimentId": "bash-only", "enabled": true])) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.fail(server: "A", "experiments/set", APIError.http(400, "{\"message\":\"Input validation failed\"}"))
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        let failedSaved = await failed.value
        await settle()
        #expect(!failedSaved, "A failed write reports false even after the alert is dismissed")
        s.saveError = nil
        #expect(!failedSaved, "Dismissing the alert must not turn the settled write into a success")

        let ok = Task { await s.send(SettingsCalls.experiment("memory", true)) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.answer(server: "A", "experiments/set", .null)
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        let okSaved = await ok.value
        await settle()
        #expect(okSaved)
    }

    @Test func aSuccessfulWriteClearsAPreviousFailure() async throws {
        let net = HeldCalls()
        let s = store(net)
        let load = Task { await s.load(serverID: "A") }
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await load.value

        let failed = Task { await s.send(SettingsCall("experiments/set", ["experimentId": "bash-only", "enabled": true])) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.fail(server: "A", "experiments/set", APIError.http(400, "{\"message\":\"Input validation failed\"}"))
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await failed.value
        await settle()
        #expect(s.saveError != nil)

        let ok = Task { await s.send(SettingsCalls.experiment("memory", true)) }
        try await net.waitFor(server: "A", "experiments/set")
        try await net.answer(server: "A", "experiments/set", .null)
        try await net.waitFor(server: "A", "config/getConfig")
        try await net.answer(server: "A", "config/getConfig", [:])
        await ok.value
        await settle()
        #expect(s.saveError == nil)
    }
}
