import Foundation
import Testing
@testable import Xum

/// Server a's draft and fork procedures; any other request is refused.
private final class Backend: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = "old"
    private var storedAttachments = "[]"
    private var revision = 1
    private var down = false
    private var forks = 0
    private var isolation: JSONValue = .null
    private var projectsDown = false
    private var creates: [JSONValue] = []
    private var sideChats = 0
    private var removes: [JSONValue] = []
    private var removeFails = false

    var text: String { lock.withLock { stored } }
    var attachments: JSONValue? { lock.withLock { JSONValue.parse(Data(storedAttachments.utf8)) } }
    var forkRequests: Int { lock.withLock { forks } }
    var createRequests: [JSONValue] { lock.withLock { creates } }
    var sideChatRequests: Int { lock.withLock { sideChats } }
    var removeRequests: [JSONValue] { lock.withLock { removes } }
    func setDefaultIsolation(_ value: JSONValue) { lock.withLock { isolation = value } }
    func setProjectsDown(_ value: Bool) { lock.withLock { projectsDown = value } }
    func setDown(_ value: Bool) { lock.withLock { down = value } }
    func setRemoveFails(_ value: Bool) { lock.withLock { removeFails = value } }

    private func view() -> String {
        let t = String(decoding: (try? JSONEncoder().encode(stored)) ?? Data(), as: UTF8.self)
        return #"{"revision":\#(revision),"text":\#(t),"attachments":\#(storedAttachments),"pendingSends":[]}"#
    }

    func answer(_ req: URLRequest) async -> (Int, String) {
        let url = req.url?.absoluteString ?? ""
        if url == "http://a.test/api/workspace/fork" {
            lock.withLock { forks += 1 }
            try? await Task.sleep(nanoseconds: 300_000_000)
            return (200, #"{"success":true,"metadata":{"id":"fork1","name":"fork1","projectPath":"/p/app","projectName":"app"}}"#)
        }
        if url == "http://a.test/api/workspace/createSideChat" {
            lock.withLock { sideChats += 1 }
            try? await Task.sleep(nanoseconds: 300_000_000)
            return (200, #"{"success":true,"metadata":{"id":"side1","name":"side1","projectPath":"/p/app","projectName":"app"}}"#)
        }
        return lock.withLock {
            switch url {
            case "http://a.test/api/projects/listBranches":
                return (200, #"{"branches":["main"],"recommendedTrunk":"main"}"#)
            case "http://a.test/api/projects/list":
                if projectsDown { return (503, "{}") }
                let config = (try? JSONEncoder().encode(JSONValue.object(["defaultIsolation": isolation]))) ?? Data()
                return (200, #"[["/p/app",\#(String(decoding: config, as: UTF8.self))]]"#)
            case "http://a.test/api/workspace/create":
                creates.append(req.httpBody.flatMap { JSONValue.parse($0) } ?? .null)
                return (200, #"{"success":true,"metadata":{"id":"new1","name":"new1","projectPath":"/p/app","projectName":"app"}}"#)
            case "http://a.test/api/workspace/remove":
                removes.append(req.httpBody.flatMap { JSONValue.parse($0) } ?? .null)
                return (200, removeFails ? #"{"success":false,"error":"busy"}"# : #"{"success":true}"#)
            case "http://a.test/api/drafts/get":
                return (200, view())
            case "http://a.test/api/drafts/update":
                if down { return (503, "{}") }
                let body = req.httpBody.flatMap { JSONValue.parse($0) }
                if let t = body?["text"]?.string { stored = t }
                if let a = body?["attachments"], let data = try? JSONEncoder().encode(a) { storedAttachments = String(decoding: data, as: UTF8.self) }
                revision += 1
                return (200, view())
            default:
                return (404, "{}")
            }
        }
    }
}

@MainActor
struct AppModelChatLifetimeTests {
    private static let two = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},{"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]"#

    private func model(_ backend: Backend) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.two.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        let net = HTTPTransport { req in
            let (code, body) = await backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    private func wait(_ until: () -> Bool) async {
        let end = Date().addingTimeInterval(5)
        while !until(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    private func openLoaded(_ m: AppModel, _ id: String) async throws -> ChatStore {
        let s = try #require(m.chatStore(id))
        await wait { s.draft.loaded }
        #expect(s.draft.loaded)
        return s
    }

    /// The old address is down during a reconnect, so only the next store can save the edit; the web
    /// keeps an unsaved edit (an emptied composer too) and writes it over the stored draft.
    @Test(arguments: ["old and new", ""])
    func anEditTheServerLacksSurvivesAReconnect(typed: String) async throws {
        let backend = Backend()
        let m = model(backend)
        let first = try await openLoaded(m, "w1")
        backend.setDown(true)
        first.draft.setText(typed)
        await first.draft.flush()
        m.connectCurrent()
        backend.setDown(false)
        let next = try await openLoaded(m, "w1")
        #expect(next.draft.text == typed)
        await next.draft.flush()
        #expect(backend.text == typed)
    }

    @Test func anEditTheServerLacksSurvivesAnEviction() async throws {
        let backend = Backend()
        let m = model(backend)
        let first = try await openLoaded(m, "w1")
        backend.setDown(true)
        first.draft.setText("typed")
        await first.draft.flush()
        for id in ["w2", "w3", "w4"] { _ = m.chatStore(id) }
        backend.setDown(false)
        let next = try await openLoaded(m, "w1")
        #expect(next !== first)
        #expect(next.draft.text == "typed")
    }

    @Test func anAttachmentTheServerLacksSurvivesAnEviction() async throws {
        let backend = Backend()
        let m = model(backend)
        let first = try await openLoaded(m, "w1")
        backend.setDown(true)
        let image = DraftAttachment(kind: .pendingFile(dataBase64: "aGk=", sizeBytes: 2), mediaType: "image/png", filename: "a.png")
        first.draft.addAttachments([image])
        await first.draft.flush()
        for id in ["w2", "w3", "w4"] { _ = m.chatStore(id) }
        backend.setDown(false)
        let next = try await openLoaded(m, "w1")
        #expect(next !== first)
        #expect(next.draft.visibleAttachments.map(\.id) == [image.id])
        await next.draft.flush()
        #expect(backend.attachments?.array?.compactMap { $0["id"]?.string } == [image.id])
    }

    @Test func aForkOpensOnlyOnTheServerItWasMadeOn() async throws {
        let backend = Backend()
        let m = model(backend)
        try await m.forkAndOpen("w1")
        #expect(m.path == ["fork1"])

        m.path = []
        let forking = Task { try await m.forkAndOpen("w1") }
        await wait { backend.forkRequests == 2 }
        m.switchServer("b")
        try await forking.value
        #expect(m.path.isEmpty)
    }

    /// A side chat the old server made after a switch has no sheet to close it, so it goes at once.
    @Test func aSideChatMadeBeforeAServerSwitchIsDiscarded() async throws {
        let backend = Backend()
        let m = model(backend)
        let opening = Task { try await m.openSideChat(from: "w1") }
        await wait { backend.sideChatRequests == 1 }
        m.switchServer("b")
        await #expect(throws: APIError.self) { try await opening.value }
        #expect(backend.removeRequests.map { $0["workspaceId"]?.string } == ["side1"])
    }

    /// A side chat that left the list on its own (the web closed its tab) keeps no local traces and
    /// sends no second forced remove: the server already dropped it.
    @Test func aSideChatGoneElsewhereClosesItsLocalTracesWithoutARemove() async throws {
        let backend = Backend()
        let m = model(backend)
        ComposerChoiceMemory.picks["w1"] = ComposerChoiceMemory.Choice(agent: "exec", model: nil, thinking: .medium)
        defer { ComposerChoiceMemory.picks = [:] }
        let side = try await m.openSideChat(from: "w1")
        #expect(ComposerChoiceMemory.picks["side1"] != nil)
        let opened = try #require(m.chatStore("side1"))
        // The server dropped it, as the web's tab close does: a metadata event without one.
        m.list?.applyMetadata(["type": "update", "workspaceId": "side1"])
        #expect(m.list?.workspace("side1") == nil)

        m.sideChatDropped(side)
        #expect(backend.removeRequests.isEmpty)
        #expect(ComposerChoiceMemory.picks["side1"] == nil)
        #expect(m.chatStore("side1") !== opened)
    }

    /// useDiscardSideChatOnLeave: closing a side chat is not a delete the user asked for, so a
    /// refused removal opens no dialog.
    @Test func aRefusedSideChatDiscardShowsNoDialog() async throws {
        let backend = Backend()
        backend.setRemoveFails(true)
        let m = model(backend)
        let side = try await m.openSideChat(from: "w1")
        await m.discardSideChat(side)
        #expect(backend.removeRequests.map { $0["workspaceId"]?.string } == ["side1"])
        #expect(m.workspaceDialog == nil)
    }

    @Test func newKeepsALocalDefaultAndRefusesOneItCannotCreate() async throws {
        let backend = Backend()
        let m = model(backend)
        backend.setDefaultIsolation(["project": "local", "workspace": "none"])
        try await m.createFromTrunk(projectPath: "/p/app", message: nil, model: "anthropic:claude-opus-4-5", agentId: "exec", thinking: .medium)
        #expect(backend.createRequests.last?["runtimeConfig"] == ["type": "local"])
        #expect(m.path == ["new1"])

        backend.setDefaultIsolation(["project": "local", "workspace": "docker"])
        await #expect(throws: APIError.self) {
            try await m.createFromTrunk(projectPath: "/p/app", message: nil, model: "anthropic:claude-opus-4-5", agentId: "exec", thinking: .medium)
        }
        #expect(backend.createRequests.count == 1)

        // An inherited default is unknown until the server's config loads.
        backend.setDefaultIsolation(.null)
        await #expect(throws: APIError.self) {
            try await m.createFromTrunk(projectPath: "/p/app", message: nil, model: "anthropic:claude-opus-4-5", agentId: "exec", thinking: .medium)
        }
        #expect(backend.createRequests.count == 1)

        backend.setProjectsDown(true)
        await #expect(throws: APIError.self) {
            try await m.createFromTrunk(projectPath: "/p/app", message: nil, model: "anthropic:claude-opus-4-5", agentId: "exec", thinking: .medium)
        }
        #expect(backend.createRequests.count == 1)
    }
}
