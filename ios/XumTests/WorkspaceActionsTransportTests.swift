import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceActionsTransportTests {
    /// `callResult` goes where the client's other calls go: a client with its own transport
    /// (a test's, the demo's) must not reach the network for `workspace.remove`.
    @Test func aRefusalComesBackThroughTheClientsTransport() async throws {
        let net = fakeNet { req in
            req.url?.path() == "/api/workspace/remove" ? (200, #"{"success":false,"error":"Workspace has uncommitted changes"}"#) : nil
        }
        let client = APIClient(baseURL: URL(string: "https://actions.invalid/")!, credential: nil, transport: net)
        let reply = try await WorkspaceActions(client: client).callResult("workspace/remove", ["workspaceId": "w1"])
        #expect(reply["success"]?.bool == false)
        #expect(reply["error"]?.string == "Workspace has uncommitted changes")
    }
}
