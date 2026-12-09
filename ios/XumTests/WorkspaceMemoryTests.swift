import Foundation
import Testing
@testable import Xum

/// Workspace Info's Memory tab (web RightSidebar MemoryTab + MemoryBrowser): the chat's global,
/// project, workspace and session memories over the memory/* routes, with the Settings surface
/// staying global-only.
@MainActor
struct WorkspaceMemoryTests {
    private func demoClient() -> APIClient {
        APIClient(baseURL: ServerAddress.demo.url, credential: nil, transport: DemoServer(pace: .instant).transport)
    }

    private func refused(_ client: APIClient, _ procedure: String, _ body: JSONValue? = nil) async -> String? {
        do {
            try await client.call(procedure, body)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    @Test func aChatListsEveryScopeAndItsWritesStayScoped() async throws {
        let client = demoClient()
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": true])
        let ws = "4b1e9a70c2"
        // The demo fixtures seed one memory file per scope; a workspace-scoped list serves them all.
        let files = try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array ?? []
        #expect(Set(files.compactMap { $0["scope"]?.string }) == ["global", "project", "workspace", "session"])
        #expect(files.contains { $0["path"]?.string == "/memories/project/api-limits.md" && $0["scope"]?.string == "project" })

        // A file created through the workspace stays out of the Settings surface, which has no
        // workspace and so only serves global memory (MemoryBrowser with workspaceId: null).
        let path = "/memories/workspace/rate-limiter-notes.md"
        let sha = try await client.call("memory/save", ["workspaceId": .string(ws), "path": .string(path),
                                                        "content": .string("Ship the limiter.\n"), "expectedSha256": .null])["data"]?["sha256"]?.string
        #expect(sha != nil)
        let global = try await client.call("memory/list", ["workspaceId": .null])["data"]?["files"]?.array ?? []
        #expect(global.contains { $0["path"]?.string == path } == false)
        // And the workspace's file cannot be read or pinned without its workspace id.
        #expect(await refused(client, "memory/read", ["workspaceId": .null, "path": .string(path)]) != nil)
        #expect(await refused(client, "memory/setPinned", ["workspaceId": .null, "path": .string(path), "pinned": true]) != nil)
        // Reads, pins and deletes through the workspace reach it.
        #expect(try await client.call("memory/read", ["workspaceId": .string(ws), "path": .string(path)])["data"]?["content"]?.string == "Ship the limiter.\n")
        try await client.call("memory/setPinned", ["workspaceId": .string(ws), "path": .string(path), "pinned": true])
        #expect(try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array?.contains { $0["path"]?.string == path && $0["pinned"]?.bool == true } == true)
        try await client.call("memory/delete", ["workspaceId": .string(ws), "path": .string(path)])
        #expect(try await client.call("memory/list", ["workspaceId": .string(ws)])["data"]?["files"]?.array?.contains { $0["path"]?.string == path } == false)
    }

    @Test func theMemoryTabOffersConsolidation() async throws {
        let client = demoClient()
        try await client.call("experiments/set", ["experimentId": "memory", "enabled": true])
        let ws = "4b1e9a70c2"
        let status = try await client.call("memory/consolidationStatus", ["workspaceId": .string(ws)])
        #expect(status["success"]?.bool == true)
        let run = try await client.call("memory/consolidate", ["workspaceId": .string(ws)])
        #expect(run["data"]?["trigger"]?.string == "manual")
        let after = try await client.call("memory/consolidationStatus", ["workspaceId": .string(ws)])
        #expect(after["data"]?["workspaceRecord"]?["lastRunAt"] != nil)
    }

    @Test func aMemoryFileNamesItselfByItsScope() {
        let file = MemoryFile(json: ["path": "/memories/project/api-limits.md", "scope": "project", "description": "Rate limits"])
        #expect(file?.name == "api-limits.md")
    }
}
