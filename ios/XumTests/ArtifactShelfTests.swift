import Foundation
import Testing
@testable import Xum

/// Pinned files, the shelf and artifact state through the web's artifacts routes.
@MainActor
struct ArtifactShelfTests {
    /// Answers each procedure from `replies` and records every request body.
    @MainActor
    final class Server {
        private var calls: [(String, JSONValue)] = []
        private(set) var events: [String] = []
        let replies: [String: String]
        var onFirstWrite: (() -> Void)?

        init(_ replies: [String: String]) { self.replies = replies }

        func bodies(_ procedure: String) -> [JSONValue] { calls.filter { $0.0 == procedure }.map(\.1) }

        func reply(_ req: URLRequest) async throws -> (Data, URLResponse) {
            let procedure = String((req.url?.path() ?? "").split(separator: "/api/").last ?? "")
            calls.append((procedure, JSONValue.parse(req.httpBody ?? Data()) ?? .null))
            events.append("start " + procedure)
            if procedure == "artifacts/setState" {
                onFirstWrite?()
                onFirstWrite = nil
            }
            events.append("end " + procedure)
            let json = replies[procedure] ?? #"{"success":true}"#
            return (Data(json.utf8), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private let writes = ArtifactStateWrites()

    private func store(_ server: Server, workspace: String = "w", base: String = "http://127.0.0.1:9/") -> ArtifactStore {
        let client = APIClient(baseURL: URL(string: base)!, credential: nil, transport: HTTPTransport { try await server.reply($0) })
        return WorkspaceInfoStore(workspaceId: workspace, client: client, artifactWrites: writes).artifacts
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
        await store.load()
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
        await store.load()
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
        let store = WorkspaceInfoStore(workspaceId: "w", client: client).artifacts
        await store.load()
        #expect(store.unavailable == shown)
        #expect(store.pinnedFiles.isEmpty == clearsPins)
    }

    @Test func aMultiProjectWorkspaceHasNoProjectShelf() async {
        let server = Server(["artifacts/listShelf": #"{"success":true,"data":{"project":{"available":false,"reason":"multi"},"global":[]}}"#])
        let store = store(server)
        await store.load()
        #expect(!store.projectShelfAvailable)
        #expect(store.shelfEntries.isEmpty)
    }

    @Test func reopenedPreviewWaitsForWritesAcrossStoresAndCoalescesPendingState() async throws {
        let server = Server(["artifacts/getState": #"{"success":true,"data":{"state":{"n":3}}}"#])
        let previous = store(server)
        let reopened = store(server)
        server.onFirstWrite = {
            previous.setArtifactState("a.html", ["n": 2])
            reopened.setArtifactState("a.html", ["n": 3])
        }
        previous.setArtifactState("a.html", ["n": 1])
        let state = await reopened.artifactState("a.html")
        #expect(state == ["n": 3])
        #expect(server.bodies("artifacts/setState").map { $0["state"] } == [["n": 1], ["n": 3]])
        #expect(server.events == ["start artifacts/setState", "end artifacts/setState", "start artifacts/setState",
                                  "end artifacts/setState", "start artifacts/getState", "end artifacts/getState"])
    }

    @Test func stateWritesNeverCrossToAnotherServer() async throws {
        let a = Server([:])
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
