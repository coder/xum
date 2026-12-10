import Foundation
import Testing
@testable import Xum

@MainActor
struct WorkspaceInfoChangesTests {
    /// Counts calls per procedure and records every bash script sent.
    nonisolated final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private var bashCalls = 0
        private(set) var scripts: [String] = []

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let path = req.url?.path() ?? ""
            var body = "{}"
            if path.hasSuffix("executeBash") {
                let script = (try? JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any])?["script"] as? String ?? ""
                let n = lock.withLock { bashCalls += 1; scripts.append(script); return bashCalls }
                // The first load's list answers last.
                if n == 1 { try await Task.sleep(for: .milliseconds(300)) }
                let base = script.contains("'old'") ? "aaaaaaaa" : "bbbbbbbb"
                let file = script.contains("'old'") ? "old.txt" : "new.txt"
                let out = "BASE \(base)\u{0}1\t0\t\(file)\u{0}UNTRACKED\u{0}"
                body = String(data: try JSONSerialization.data(withJSONObject: ["success": true, "output": out]), encoding: .utf8) ?? "{}"
            }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    @Test func overlappingLoadsKeepTheListAndItsDiffBaseTogether() async throws {
        let server = Server()
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        let defaults = try #require(UserDefaults(suiteName: "WorkspaceInfoChangesTests-\(UUID().uuidString)"))
        defaults.set("old", forKey: "review.diffBase.w")
        let store = WorkspaceInfoStore(workspaceId: "w", client: client, defaults: defaults)
        async let first: Void = store.loadChanges()
        try await Task.sleep(for: .milliseconds(100))
        // A new base picked while the first list is on its way.
        await store.setDiffBase("new")
        await first
        #expect(store.changes.map(\.path) == ["new.txt"])
        #expect(store.changesBase == "bbbbbbbb")
        let file = try #require(store.changes.first)
        _ = try await store.diff(file)
        #expect(server.scripts.last?.contains("'new'") == true)
    }
}
