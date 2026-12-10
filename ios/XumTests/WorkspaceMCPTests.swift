import Foundation
import Testing
@testable import Xum

/// The workspace's MCP dialog (WorkspaceMCPModal.tsx): overrides on top of the inherited server
/// state, tool allowlists, and one revision-checked save.
@MainActor
struct WorkspaceMCPTests {
    // MARK: - Overrides

    @Test func switchingBackToTheInheritedStateResetsTheOverride() {
        var o = WorkspaceMCPOverrides()
        o.setEnabled("docs", false, projectDisabled: false)
        #expect(o.disabledServers == ["docs"] && !o.isEnabled("docs", projectDisabled: false) && o.overrides("docs"))
        o.setEnabled("docs", true, projectDisabled: false)
        #expect(o == WorkspaceMCPOverrides() && o.isEnabled("docs", projectDisabled: false))

        // A server the project or global config disables needs an explicit enable.
        o.setEnabled("fs", true, projectDisabled: true)
        #expect(o.enabledServers == ["fs"] && o.isEnabled("fs", projectDisabled: true))
        o.setEnabled("fs", false, projectDisabled: true)
        #expect(o == WorkspaceMCPOverrides())
    }

    @Test func theFirstDisallowedToolListsTheRestAndAFullListIsDropped() {
        let tools = ["read", "write", "list"]
        var o = WorkspaceMCPOverrides()
        o.setTool("read", allowed: true, server: "fs", tools: tools)
        #expect(o.toolAllowlist.isEmpty)
        o.setTool("write", allowed: false, server: "fs", tools: tools)
        #expect(o.allowedTools("fs", tools: tools) == ["read", "list"])
        o.setTool("write", allowed: true, server: "fs", tools: tools)
        #expect(o.toolAllowlist["fs"] == nil && o.allowedTools("fs", tools: tools) == tools)
        o.allowNoTools("fs")
        #expect(o.allowedTools("fs", tools: tools).isEmpty && o.toolAllowlist["fs"] == [])
        o.allowAllTools("fs")
        #expect(o.toolAllowlist["fs"] == nil)
    }

    @Test func aRetiredToolInTheAllowlistDoesNotUnlockACurrentOne() {
        let tools = ["read", "write"]
        var o = WorkspaceMCPOverrides(["toolAllowlist": ["fs": ["retired_tool", "read"]]])
        o.setTool("read", allowed: false, server: "fs", tools: tools)
        o.setTool("read", allowed: true, server: "fs", tools: tools)
        #expect(o.toolAllowlist["fs"] == ["retired_tool", "read"])
        #expect(!o.allowedTools("fs", tools: tools).contains("write"))
    }

    @Test func theSavedFormLeavesEmptyListsOutAndKeepsAnEmptyAllowlist() {
        var o = WorkspaceMCPOverrides(["disabledServers": ["docs"], "enabledServers": [], "toolAllowlist": ["fs": []]])
        #expect(o.json == ["disabledServers": ["docs"], "toolAllowlist": ["fs": []]])
        o.setEnabled("docs", true, projectDisabled: false)
        o.allowAllTools("fs")
        #expect(o.json == .object([:]))
    }

    // MARK: - Editor

    @Test func aSaveSendsTheRevisionAndKeepsAllowlistsOfServersItDidNotTouch() async throws {
        var sent: [(String, JSONValue?)] = []
        let editor = WorkspaceMCPEditor(workspaceId: "w", projectPath: "/p") { procedure, body in
            sent.append((procedure, body))
            switch procedure {
            case "mcp/list": return ["docs": ["transport": "http", "url": "https://x", "disabled": false]]
            case "workspace/mcp/get": return ["overrides": ["toolAllowlist": ["gone": ["a"]]], "revision": "r1"]
            default: return ["success": true]
            }
        }
        await editor.load()
        #expect(sent.first { $0.0 == "mcp/list" }?.1 == ["projectPath": "/p", "workspaceId": "w"])
        let docs = try #require(editor.servers.first)
        editor.setEnabled(docs, false)
        #expect(await editor.save())
        let set = try #require(sent.last)
        #expect(set.0 == "workspace/mcp/set")
        #expect(set.1 == ["workspaceId": "w", "expectedRevision": "r1",
                          "overrides": ["disabledServers": ["docs"], "toolAllowlist": ["gone": ["a"]]]])
    }

    @Test func aFailedReadNeverSaves() async {
        var writes = 0
        let editor = WorkspaceMCPEditor(workspaceId: "w", projectPath: "/p") { procedure, _ in
            if procedure == "workspace/mcp/set" { writes += 1 }
            throw APIError.rejected("offline")
        }
        await editor.load()
        #expect(editor.error == "offline" && !editor.canSave)
        #expect(!(await editor.save()) && writes == 0)
    }

    @Test func fetchToolsScopesTheTestToTheWorkspaceAndReportsAFailure() async {
        var body: JSONValue?
        let editor = WorkspaceMCPEditor(workspaceId: "w", projectPath: "/p") { procedure, b in
            guard procedure == "mcp/test" else { return .null }
            body = b
            if b?["name"]?.string == "bad" { throw APIError.rejected("spawn failed") }
            return ["success": true, "tools": ["read", "write"]]
        }
        await editor.fetchTools("fs")
        #expect(body == ["projectPath": "/p", "workspaceId": "w", "name": "fs"])
        #expect(editor.tools["fs"] == ["read", "write"] && editor.fetching.isEmpty)
        await editor.fetchTools("bad")
        #expect(editor.tools["bad"] == nil && editor.error == "Failed to fetch tools for bad: spawn failed")
    }

    // MARK: - Against the demo

    private func demoClient() -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
    }

    @Test func overridesRoundTripThroughTheDemoAndAStaleSaveIsRefused() async throws {
        let client = demoClient()
        let id = "4b1e9a70c2"
        let call: WorkspaceMCPEditor.Call = { try await client.call($0, $1) }
        let editor = WorkspaceMCPEditor(workspaceId: id, projectPath: "", call: call)
        await editor.load()
        let docs = try #require(editor.servers.first { $0.name == "docs" })
        #expect(editor.error == nil && editor.isEnabled(docs))

        let stale = WorkspaceMCPEditor(workspaceId: id, projectPath: "", call: call)
        await stale.load()

        editor.setEnabled(docs, false)
        editor.overrides.allowNoTools("docs")
        #expect(await editor.save())

        let reread = WorkspaceMCPEditor(workspaceId: id, projectPath: "", call: call)
        await reread.load()
        #expect(!reread.isEnabled(docs) && reread.overrides.toolAllowlist["docs"] == [])

        // The other dialog read before that save: its write would restore the old state.
        stale.setEnabled(docs, true)
        #expect(!(await stale.save()))
        #expect(stale.error?.contains("changed while this dialog was open") == true)
    }
}
