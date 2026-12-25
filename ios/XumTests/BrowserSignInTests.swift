import Foundation
import Testing
@testable import Xum

/// A sign-in the user finishes in a browser while the app waits for the server's answer.
@MainActor
struct BrowserSignInTests {
    private let wait = MCPCalls.waitForServerFlow("f")

    /// Answers each wait with the next outcome.
    private func store(_ outcomes: [Result<JSONValue, Error>]) -> (store: ServerSettingsStore, waits: () -> Int) {
        var waits = 0
        let s = ServerSettingsStore(callRaw: { _, _ in
            waits += 1
            return try outcomes[min(waits, outcomes.count) - 1].get()
        })
        return (s, { waits })
    }

    private static let lost: Result<JSONValue, Error> = .failure(APIError.transport("The network connection was lost."))
    private static let forgotten: Result<JSONValue, Error> = .success(["success": false, "error": "OAuth flow not found"])

    @Test func aLostWaitAsksAgainAndTakesTheAnswer() async throws {
        let (s, waits) = store([Self.lost, .failure(APIError.http(504, "")), .success(["success": true])])
        try await s.waitForSignIn(wait, retryDelay: .zero) { Issue.record("the server answered"); return false }
        #expect(waits() == 3)
    }

    @Test func aFlowThatEndedWhileTheWaitWasLostGoesByTheSignInStatus() async throws {
        let (finished, _) = store([Self.lost, Self.forgotten])
        try await finished.waitForSignIn(wait, retryDelay: .zero) { true }
        let (unfinished, _) = store([Self.lost, Self.forgotten])
        await #expect(throws: APIError.rejected("The sign-in did not finish. Try again.")) {
            try await unfinished.waitForSignIn(wait, retryDelay: .zero) { false }
        }
    }

    @Test func aRefusalAndALastingOutageAreReported() async {
        let (refused, waits) = store([.success(["success": false, "error": "access_denied"])])
        await #expect(throws: APIError.rejected("access_denied")) {
            try await refused.waitForSignIn(wait, retryDelay: .zero) { true }
        }
        #expect(waits() == 1)
        let (down, _) = store([Self.lost])
        await #expect(throws: APIError.transport("The network connection was lost.")) {
            try await down.waitForSignIn(wait, retryDelay: .zero) { true }
        }
    }

    private static let server = MCPServer.list(["docs": ["transport": "http", "url": "https://docs.test/mcp"]])[0]

    /// The server answers the wait once the browser is done: the page closes by itself, and the
    /// screen shows the new state without leaving it.
    @Test func aFinishedSignInClosesThePageAndShowsTheResult() async throws {
        let net = HeldCalls()
        let s = ServerSettingsStore(callRaw: { procedure, body in
            switch procedure {
            case "mcpOauth/startServerFlow": return ["success": true, "data": ["authorizeUrl": "https://login.test/authorize"]]
            case "mcpOauth/waitForServerFlow": return try await net.call(procedure, body)
            case "mcpOauth/getAuthStatus": return ["isLoggedIn": true]
            case "mcp/list": return ["docs": ["transport": "http", "url": "https://docs.test/mcp"]]
            case "mcp/test": return ["success": true, "tools": ["search"]]
            default: return .null
            }
        }, currentServerID: { net.current })
        let mcp = MCPSettingsModel()
        mcp.actionError = "The network connection was lost."
        var opened: [URL] = []
        var closes = 0
        let signIn = Task { await mcp.signIn(Self.server, s, open: { url, _ in opened.append(url) }, close: { closes += 1 }) }
        try await net.waitFor(server: "A", "mcpOauth/waitForServerFlow")
        #expect(opened == [URL(string: "https://login.test/authorize")!] && closes == 0)
        try await net.answer(server: "A", "mcpOauth/waitForServerFlow", ["success": true])
        await signIn.value
        #expect(closes == 1)
        #expect(mcp.oauth["docs"] == true && mcp.actionError == nil)
        #expect(mcp.tests["docs"] == .ok(tools: ["search"], serverName: nil))
    }

    @Test func closingThePageCancelsTheSignInWithoutAnError() async throws {
        let net = HeldCalls()
        var cancelled = 0
        let s = ServerSettingsStore(callRaw: { procedure, body in
            switch procedure {
            case "mcpOauth/startServerFlow": return ["success": true, "data": ["authorizeUrl": "https://login.test/authorize"]]
            case "mcpOauth/waitForServerFlow": return try await net.call(procedure, body)
            case "mcpOauth/cancelServerFlow": cancelled += 1; return .null
            default: return .null
            }
        }, currentServerID: { net.current })
        let mcp = MCPSettingsModel()
        var userCloses: (@MainActor () -> Void)?
        let signIn = Task { await mcp.signIn(Self.server, s, open: { userCloses = $1 }, close: {}) }
        try await net.waitFor(server: "A", "mcpOauth/waitForServerFlow")
        let close = try #require(userCloses)
        close()
        for _ in 0..<200 where cancelled == 0 { await Task.yield() }
        #expect(cancelled == 1)
        try await net.answer(server: "A", "mcpOauth/waitForServerFlow", ["success": false, "error": "OAuth flow cancelled"])
        await signIn.value
        #expect(mcp.actionError == nil && mcp.tests["docs"] == nil)
    }
}
