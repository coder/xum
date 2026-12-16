import Foundation
import Testing
@testable import Xum

/// Pinned files, the shelf and artifact state through the web's artifacts routes.
@MainActor
struct ArtifactShelfTests {
    /// Answers each procedure from `replies` and records every request body.
    nonisolated final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private var calls: [(String, JSONValue)] = []
        private var log: [String] = []
        var events: [String] { lock.withLock { log } }
        let replies: [String: String]
        let delay: [String: Duration]

        init(_ replies: [String: String], delay: [String: Duration] = [:]) {
            self.replies = replies
            self.delay = delay
        }

        func bodies(_ procedure: String) -> [JSONValue] { lock.withLock { calls.filter { $0.0 == procedure }.map(\.1) } }

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let procedure = String((req.url?.path() ?? "").split(separator: "/api/").last ?? "")
            let body = JSONValue.parse(req.httpBody ?? Data()) ?? .null
            let first = lock.withLock { calls.append((procedure, body)); log.append("start " + procedure); return calls.filter { $0.0 == procedure }.count == 1 }
            if first, let d = delay[procedure] { try await Task.sleep(for: d) }
            lock.withLock { log.append("end " + procedure) }
            let json = replies[procedure] ?? #"{"success":true}"#
            return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func store(_ server: Server, workspace: String = "w", base: String = "http://127.0.0.1:9/") -> WorkspaceInfoStore {
        let client = APIClient(baseURL: URL(string: base)!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        return WorkspaceInfoStore(workspaceId: workspace, client: client)
    }

    private static let shelf = #"""
    {"success":true,"data":{
      "project":{"available":true,"entries":[{"scope":"project","name":"plan.html","file":"plan.html","title":"Plan","kind":"html","size":10,"sourceWorkspaceId":"w0","sourcePath":"plan.html","pinnedAtMs":1700000000000,"pinnedBy":"user"}]},
      "global":[{"scope":"global","name":"notes.md","file":"notes.md","title":"Notes","kind":"markdown","size":4,"sourceWorkspaceId":"w0","sourcePath":"notes.md","pinnedAtMs":5,"pinnedBy":"agent"}]}}
    """#

    @Test func listsPinnedFilesAndBothShelvesAndReadsEachFromItsRoute() async throws {
        let server = Server([
            "artifacts/list": #"{"success":true,"data":{"available":true,"entries":[]}}"#,
            "artifacts/listPinned": #"{"success":true,"data":{"available":true,"files":[{"path":"docs/a.md","kind":"markdown","size":null,"modifiedMs":null}]}}"#,
            "artifacts/listShelf": Self.shelf,
            "artifacts/readShelf": #"{"success":true,"data":{"status":"ok","content":"<p>plan</p>","encoding":"utf8"}}"#,
            "artifacts/readPinned": ##"{"success":true,"data":{"status":"ok","content":"# A","encoding":"utf8"}}"##,
        ])
        let store = store(server)
        await store.loadArtifacts()
        #expect(store.pinnedFiles.map(\.path) == ["docs/a.md"])
        #expect(store.pinnedFiles.first?.size == nil)
        #expect(store.shelfEntries.map(\.path) == ["plan.html", "notes.md"])
        #expect(store.projectShelfAvailable)

        guard case .text(let html) = try await store.read(store.shelfEntries[0]) else { Issue.record("not text"); return }
        #expect(html == "<p>plan</p>")
        #expect(server.bodies("artifacts/readShelf") == [["workspaceId": "w", "scope": "project", "name": "plan.html"]])
        _ = try await store.read(store.pinnedFiles[0])
        #expect(server.bodies("artifacts/readPinned") == [["workspaceId": "w", "path": "docs/a.md"]])
    }

    @Test func pinsAnArtifactToTheChosenShelfAndUnpinsAShelfEntryAtItsPinTime() async throws {
        let server = Server(["artifacts/listShelf": Self.shelf, "artifacts/pinToShelf": #"{"success":true,"data":{"name":"x"}}"#])
        let store = store(server)
        await store.loadArtifacts()
        try await store.pinToShelf("status.html", scope: "global")
        #expect(server.bodies("artifacts/pinToShelf") == [["workspaceId": "w", "path": "status.html", "scope": "global"]])
        try await store.unpinShelf(store.shelfEntries[0])
        #expect(server.bodies("artifacts/unpinShelf") == [["workspaceId": "w", "scope": "project", "name": "plan.html", "expectedPinnedAtMs": .number(1700000000000)]])
        // Both refresh the listing, as the web's refresh tick does.
        #expect(server.bodies("artifacts/listShelf").count == 3)
    }

    @Test(arguments: [
        (#"{"error":"simulated failure"}"#, "simulated failure", false),
        (#"{"message":"Artifacts are disabled"}"#, "Artifacts are turned off on this server. Turn on the Artifacts experiment in Xum's Settings → Experiments.", true),
        (#"{"code":"boom"}"#, "Server error 500", false),
    ])
    func aFailedListingShowsTheServersWordsNotItsBody(body: String, shown: String, clearsPins: Bool) async {
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:9/")!, credential: nil, transport: HTTPTransport { req in
            let failing = req.url?.path().hasSuffix("artifacts/list") == true
            let data = failing ? body : #"{"success":true,"data":{"files":[{"path":"docs/a.md"}]}}"#
            return (Data(data.utf8), HTTPURLResponse(url: req.url!, statusCode: failing ? 500 : 200, httpVersion: nil, headerFields: nil)!)
        })
        let store = WorkspaceInfoStore(workspaceId: "w", client: client)
        await store.loadArtifacts()
        #expect(store.artifactsUnavailable == shown)
        #expect(store.pinnedFiles.isEmpty == clearsPins)
    }

    @Test func aMultiProjectWorkspaceHasNoProjectShelf() async {
        let server = Server(["artifacts/listShelf": #"{"success":true,"data":{"project":{"available":false,"reason":"multi"},"global":[]}}"#])
        let store = store(server)
        await store.loadArtifacts()
        #expect(!store.projectShelfAvailable)
        #expect(store.shelfEntries.isEmpty)
    }

    @Test func stateWritesKeepOrderAndTheLastStateWins() async throws {
        let server = Server(["artifacts/getState": #"{"success":true,"data":{"state":{"n":3}}}"#], delay: ["artifacts/setState": .milliseconds(200)])
        let store = store(server, workspace: "w-state")
        store.setArtifactState("a.html", ["n": .number(1)])
        store.setArtifactState("a.html", ["n": .number(2)])
        store.setArtifactState("a.html", ["n": .number(3)])
        // A fresh frame reads only after this tab's writes have landed.
        let state = await store.artifactState("a.html")
        #expect(state == ["n": .number(3)])
        let written = server.bodies("artifacts/setState").map { $0["state"] }
        #expect(written.last == ["n": .number(3)])
        #expect(!written.contains(["n": .number(2)]), "A queued state is replaced, not sent after a newer one")
        let events = server.events
        #expect(events.lastIndex(of: "end artifacts/setState")! < events.firstIndex(of: "start artifacts/getState")!)
    }

    @Test func stateWritesNeverCrossToAnotherServer() async throws {
        let a = Server([:], delay: ["artifacts/setState": .milliseconds(200)])
        let b = Server([:])
        let storeA = store(a, workspace: "w-same", base: "http://127.0.0.1:9/")
        let storeB = store(b, workspace: "w-same", base: "http://127.0.0.2:9/")
        storeA.setArtifactState("a.html", ["from": "a"])
        storeB.setArtifactState("a.html", ["from": "b"])
        _ = await storeA.artifactState("a.html")
        _ = await storeB.artifactState("a.html")
        #expect(a.bodies("artifacts/setState").map { $0["state"] } == [["from": "a"]])
        #expect(b.bodies("artifacts/setState").map { $0["state"] } == [["from": "b"]])
    }

    @Test func sendInteractionCarriesTheArtifactPathTextAndData() async throws {
        let server = Server(["artifacts/sendInteraction": #"{"success":true,"data":{"id":"i1"}}"#])
        try await store(server).sendInteraction("plan.html", text: "Approve", data: ["ok": .bool(true)])
        #expect(server.bodies("artifacts/sendInteraction") == [["workspaceId": "w", "path": "plan.html", "text": "Approve", "data": ["ok": .bool(true)]]])
    }
}
