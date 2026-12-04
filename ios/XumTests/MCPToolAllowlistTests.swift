import Foundation
import Testing
@testable import Xum

/// MCPSettingsSection.tsx ToolAllowlistSection: the allowlist shows the write at once and its
/// controls lock until the save and reload end, so a second toggle builds on the first.
@MainActor
struct MCPToolAllowlistTests {
    @Test func aToggleShowsAtOnceLocksTheListAndAFailureRestoresTheSavedOne() async throws {
        let net = HeldCalls()
        let s = ServerSettingsStore(call: net.call, currentServerID: { net.current })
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
