import Foundation
import Testing
@testable import Xum

/// MCPSettingsSection.tsx ToolAllowlistSection: the allowlist shows the write at once and its
/// controls lock until the save and reload end, so a second toggle builds on the first.
@MainActor
struct MCPToolAllowlistTests {
    @Test func aToggleShowsAtOnceLocksTheListAndAFailureRestoresTheSavedOne() async throws {
        let net = HeldCalls()
        let s = ServerSettingsStore(callRaw: net.call, currentServerID: { net.current })
        let mcp = MCPSettingsModel()
        let server = try #require(MCPServer.list(["fs": ["transport": "stdio", "command": "x"]]).first)
        mcp.servers = [server]
        let tools = ["read", "write", "list"]
        #expect(mcp.allowlist(server, tools: tools) == tools)

        let first = Task { await mcp.setAllowlist("fs", ["write", "list"], s) }
        try await net.waitFor(server: "A", "mcp/setToolAllowlist")
        #expect(mcp.allowlist(server, tools: tools) == ["write", "list"])
        #expect(mcp.savingAllowlist.contains("fs"))
        // A second toggle while the first saves is refused, as the web's disabled controls do.
        await mcp.setAllowlist("fs", ["list"], s)
        #expect(net.sent.filter { $0.procedure == "mcp/setToolAllowlist" }.count == 1)

        try await net.fail(server: "A", "mcp/setToolAllowlist", APIError.rejected("nope"))
        await first.value
        #expect(!mcp.savingAllowlist.contains("fs"))
        #expect(mcp.allowlist(server, tools: tools) == tools)
    }
}

@MainActor
struct MCPAuthStatusTests {
    @Test func pendingAuthChecksDoNotFollowAServerSwitch() async throws {
        let net = HeldCalls()
        let store = ServerSettingsStore(callRaw: { procedure, body in
            switch procedure {
            case "mcp/list": return .object(Dictionary(uniqueKeysWithValues: (1...10).map { ("server-\($0)", ["transport": "http"]) }))
            case "mcpOauth/getAuthStatus":
                if net.current != "A" { Issue.record("Auth check sent to the next server"); return .null }
                return try await net.call(procedure, body)
            default: return .null
            }
        }, currentServerID: { net.current })
        let reload = Task { await MCPSettingsModel().reload(store) }
        let procedure = "mcpOauth/getAuthStatus"
        try await net.waitFor(server: "A", procedure)
        try #require(!net.pending.isEmpty)
        #expect(net.pending.count < 10)
        net.current = "B"
        for _ in net.pending { try await net.answer(server: "A", procedure, .null) }
        await reload.value
    }

    @Test(arguments: [false, true])
    func concurrentAuthChecksPreserveFailedStatusesAndIgnoreCancelledReplies(cancel: Bool) async throws {
        let net = HeldCalls()
        let store = ServerSettingsStore(callRaw: { procedure, body in
            switch procedure {
            case "mcp/list": return ["a": ["transport": "http"], "b": ["transport": "sse"], "local": ["transport": "stdio"]]
            case "mcpOauth/getAuthStatus":
                let name = body?["serverName"]?.string ?? ""
                guard name == "a" || name == "b" else { Issue.record("Unexpected auth check: \(name)"); return .null }
                return try await net.call(name, body)
            default: return .null
            }
        })
        let model = MCPSettingsModel()
        model.oauth["a"] = true
        let reload = Task { await model.reload(store) }
        try await net.waitFor(server: "A", "a")
        try await net.waitFor(server: "A", "b")
        #expect(net.pending.map(\.procedure).sorted() == ["a", "b"])
        if cancel { reload.cancel() }
        try await net.fail(server: "A", "a", APIError.rejected("offline"))
        try await net.answer(server: "A", "b", ["isLoggedIn": true])
        await reload.value
        #expect(model.oauth["a"] == true)
        #expect(model.oauth["b"] == (cancel ? nil : true))
    }
}
