import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceActionsTransportTests {
    /// `callRaw` goes where the client's other calls go: a client with its own transport
    /// (a test's, the demo's) must not reach the network for `workspace.remove`.
    @Test func aRefusalComesBackThroughTheClientsTransport() async throws {
        let net = fakeNet { req in
            req.url?.path() == "/api/workspace/remove" ? (200, #"{"success":false,"error":"Workspace has uncommitted changes"}"#) : nil
        }
        let client = APIClient(baseURL: URL(string: "https://actions.invalid/")!, credential: nil, transport: net)
        let reply = try await WorkspaceActions(client: client).callRaw("workspace/remove", ["workspaceId": "w1"])
        #expect(reply["success"]?.bool == false)
        #expect(reply["error"]?.string == "Workspace has uncommitted changes")
    }

    @Test func rawAndCheckedCallsShareTransportFailureAndEmptyBodyHandling() async throws {
        let net = fakeNet { req in req.url?.lastPathComponent == "empty" ? (204, "") : nil }
        var client = APIClient(baseURL: URL(string: "https://actions.invalid/")!, credential: nil, transport: net)
        var failures = 0
        client.onTransportFailure = { failures += 1 }
        let settings = ServerSettingsStore(callRaw: client.callRaw)
        #expect(try await settings.performResult(SettingsCall("empty")) == .null)
        await #expect(throws: APIError.self) { try await settings.performResult(SettingsCall("backup/preview")) }
        #expect(failures == 1)
        #expect(try await settings.perform(SettingsCall("empty")) == .null)
        await #expect(throws: APIError.self) { try await settings.perform(SettingsCall("backup/preview")) }
        #expect(failures == 2)
    }

    @Test func onlyAnExplicitResultReadPreservesRefusalDetails() async throws {
        let refusal: JSONValue = ["success": false, "error": "Login required", "oauth": true]
        let settings = ServerSettingsStore { _, _ in refusal }
        let request = MCPCalls.test(name: "remote")
        #expect(try await settings.performResult(request) == refusal)
        await #expect(throws: APIError.rejected("Login required")) { try await settings.perform(request) }
    }
}
