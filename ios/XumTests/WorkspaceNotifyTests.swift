import Foundation
import Testing
@testable import Xum

/// The web's per-workspace notify-on-response (WorkspaceMenuBar.tsx) and its per-project
/// auto-enable, stored as `config.updateUserPreferences` merge patches.
struct WorkspaceNotifyTests {
    private let config: JSONValue = [
        "userPreferences": [
            "notifications": ["notifyOnResponseByWorkspace": ["ws-on": true, "ws-off": false]],
            "workspaceCreation": ["byProject": ["/p": ["notifyOnResponseAutoEnable": true, "trunkBranch": "main"]]],
        ]
    ]

    @Test func missingOrFalseMeansOff() {
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-on") == true)
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-off") == false)
        #expect(NotifyPreferences.workspaceEnabled(config, "ws-other") == false)
        #expect(NotifyPreferences.workspaceEnabled(nil, "ws-on") == false)
    }

    @Test func autoEnableReadsTheProjectScope() {
        #expect(NotifyPreferences.autoEnable(config, "/p") == true)
        #expect(NotifyPreferences.autoEnable(config, "/other") == false)
        #expect(NotifyPreferences.autoEnable(nil, "/p") == false)
    }

    @Test func enablingWritesOneEntryLeavingTheRest() {
        let patch = NotifyPreferences.setWorkspacePatch("ws-new", true)
        let merged = config.mergePatched(with: ["userPreferences": patch])
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-new") == true)
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-on") == true)
        // The patch itself only names one workspace.
        let entries = patch["notifications"]?["notifyOnResponseByWorkspace"]?.object
        #expect(entries?.count == 1)
    }

    @Test func disablingClearsTheEntryLikeTheWeb() {
        // The web sends `enabled || null` and null removes the key (RFC 7386 merge patch).
        let patch = NotifyPreferences.setWorkspacePatch("ws-on", false)
        #expect(patch["notifications"]?["notifyOnResponseByWorkspace"]?["ws-on"]?.isNull == true)
        let merged = config.mergePatched(with: ["userPreferences": patch])
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-on") == false)
        #expect(NotifyPreferences.workspaceEnabled(merged, "ws-off") == false)
    }

    @Test func autoEnableToggleKeepsSiblingProjectFields() {
        let on = NotifyPreferences.setAutoEnablePatch("/p", true)
        let off = NotifyPreferences.setAutoEnablePatch("/p", false)
        #expect(on["workspaceCreation"]?["byProject"]?["/p"]?["notifyOnResponseAutoEnable"]?.bool == true)
        #expect(off["workspaceCreation"]?["byProject"]?["/p"]?["notifyOnResponseAutoEnable"]?.isNull == true)
        let merged = config.mergePatched(with: ["userPreferences": off])
        #expect(NotifyPreferences.autoEnable(merged, "/p") == false)
        #expect(merged["userPreferences"]?["workspaceCreation"]?["byProject"]?["/p"]?["trunkBranch"]?.string == "main")
    }

    @Test func scratchChatsUseTheScratchScope() {
        let scratch = Workspace(json: ["id": "s", "kind": "scratch", "projectPath": "/home/demo/.xum/scratch/abc"])!
        #expect(NotifyPreferences.autoEnableScope(scratch) == "_scratch")
        let chat = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!
        #expect(NotifyPreferences.autoEnableScope(chat) == chat.projectPath)
    }
}

/// A bell toggle made before Settings ever opened on the server still takes effect at once:
/// the snapshot it patches optimistically must be loaded for the current server first
/// (AppModel.serverConfig ignores a snapshot whose `loadedServerID` does not match).
nonisolated private final class NotifyConfigBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var watched = Set<String>()

    func answer(_ req: URLRequest) -> (Int, String) {
        if req.url?.absoluteString == "http://a.test/api/config/updateUserPreferences" {
            let patch = req.httpBody.flatMap { JSONValue.parse($0) }?["patches"]?.array?.first
            if let id = patch?["notifications"]?["notifyOnResponseByWorkspace"]?.object?.keys.first,
               patch?["notifications"]?["notifyOnResponseByWorkspace"]?[id]?.bool == true {
                lock.withLock { watched.insert(id) }
            }
            return (200, "null")
        }
        guard req.url?.absoluteString == "http://a.test/api/config/getConfig" else { return (404, "{}") }
        let entries = lock.withLock { watched.map { "\"\($0)\":true" }.joined(separator: ",") }
        return (200, #"{"userPreferences":{"notifications":{"notifyOnResponseByWorkspace":{\#(entries)}}}}"#)
    }
}

@MainActor
struct AppModelNotifyTests {
    private static let one = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#
    private static let two = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000},{"id":"b","name":"B","baseURL":"http://b.test/","tokenLast4":"oken","addedAt":786000001}]"#

    private func model(_ backend: NotifyConfigBackend) -> AppModel {
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.one.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let net = HTTPTransport { req in
            let (code, body) = backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    @Test func aBellToggleBeforeSettingsOpenedTakesEffectAtOnce() async {
        let backend = NotifyConfigBackend()
        let m = model(backend)
        #expect(m.serverSettings.loadedServerID != m.servers.currentID)

        await m.setNotifyOnResponse("w1", true)
        #expect(m.notifyOnResponse("w1") == true)
        #expect(m.serverSettings.loadedServerID == m.servers.currentID)
    }
}

/// Refuses every preference write, as a server that cannot save them would.
nonisolated private final class RefusingPreferencesBackend: @unchecked Sendable {
    func answer(_ req: URLRequest) -> (Int, String) {
        switch req.url?.path {
        case "/api/config/updateUserPreferences": (500, #"{"error":"simulated failure"}"#)
        case "/api/config/getConfig": (200, #"{"userPreferences":{}}"#)
        default: (404, "{}")
        }
    }
}

extension AppModelNotifyTests {
    /// A model whose server refuses every preference write, or with `dropsWrites` cuts each one
    /// off before an answer comes back.
    private func refusingModel(dropsWrites: Bool = false) -> AppModel {
        let backend = RefusingPreferencesBackend()
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.one.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let net = HTTPTransport { req in
            if dropsWrites, req.url?.path == "/api/config/updateUserPreferences" { throw URLError(.networkConnectionLost) }
            let (code, body) = backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        return AppModel(servers: store)
    }

    @Test func aFailedBellWriteShowsInTheChatNotOnTheSettingsPages() async {
        let m = refusingModel()

        await m.setNotifyOnResponse("w1", true)
        let first = m.serverSettings.chatSaveFailure(in: "w1")
        #expect(first?.text == "Settings could not be saved")
        await m.setNotifyAutoEnable("/p", true, from: "w1")
        let second = m.serverSettings.chatSaveFailure(in: "w1")
        #expect(second?.text == "Settings could not be saved")
        #expect(second?.id != first?.id, "A repeated failure shows again")
        #expect(m.notifyOnResponse("w1") == false)
        #expect(m.serverSettings.saveError == nil)

        // A write made on a Settings page reports its failure there, not in the chat.
        await m.serverSettings.setPreference(["ui", "x"], .bool(true))
        #expect(m.serverSettings.saveError == "simulated failure")
        #expect(m.serverSettings.chatSaveFailure(in: "w1")?.id == second?.id)

        m.serverSettings.dismissChatSaveFailure(first?.id ?? -1)
        #expect(m.serverSettings.chatSaveFailure(in: "w1") != nil, "Dismissing an older notice keeps the newer one")
        m.serverSettings.dismissChatSaveFailure(second?.id ?? -1)
        #expect(m.serverSettings.chatSaveFailure(in: "w1") == nil)
    }

    @Test func aFailedBellWriteShowsOnlyInTheChatThatMadeIt() async {
        let m = refusingModel()

        await m.setNotifyOnResponse("w1", true)
        #expect(m.serverSettings.chatSaveFailure(in: "w1") != nil)
        #expect(m.serverSettings.chatSaveFailure(in: "w2") == nil, "Another chat opened within the notice's 4 s shows nothing")

        await m.setNotifyAutoEnable("/p", true, from: "w2")
        #expect(m.serverSettings.chatSaveFailure(in: "w2") != nil)
        #expect(m.serverSettings.chatSaveFailure(in: "w1") == nil, "The newer failure replaces the older chat's notice")
    }

    @Test func aChatSaveFailureTimesOutFromWhenItFailedNotWhenTheChatShowsIt() async {
        let m = refusingModel()

        await m.setNotifyOnResponse("w1", true)
        let failure = m.serverSettings.chatSaveFailure(in: "w1")
        #expect(failure != nil)
        let later = Date().addingTimeInterval(ChatSaveFailure.shownFor + 1)
        #expect(m.serverSettings.chatSaveFailure(in: "w1", at: later) == nil,
                "Returning to the chat after the notice's time shows nothing")
        #expect(failure.map { $0.expiresAt.timeIntervalSinceNow <= ChatSaveFailure.shownFor } == true)
    }

    @Test func aBellWriteCutOffByALostConnectionMayHaveBeenSaved() async {
        let m = refusingModel(dropsWrites: true)

        await m.setNotifyOnResponse("w1", true)
        #expect(m.serverSettings.chatSaveFailure(in: "w1")?.text == "Connection lost: settings may not have been saved")
    }
}

/// A notify write must land on the server it was made for: a server switch while the initial
/// settings load is pending must not redirect the patch to the server switched to.
nonisolated private final class TwoServerNotifyBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var writes: [String: Set<String>] = [:]
    private var holding = false

    /// Holds a.test's getConfig responses until `release`, so the test can switch servers
    /// while the load is pending.
    func hold() { lock.withLock { holding = true } }
    func release() { lock.withLock { holding = false } }
    private func waitWhileHeld() {
        let deadline = Date().addingTimeInterval(5)
        while lock.withLock({ holding }), Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
    }

    func writes(to host: String) -> Set<String> { lock.withLock { writes[host] ?? [] } }

    func answer(_ req: URLRequest) -> (Int, String) {
        let host = req.url?.host ?? ""
        if req.url?.path == "/api/config/updateUserPreferences" {
            let patch = req.httpBody.flatMap { JSONValue.parse($0) }?["patches"]?.array?.first
            if let id = patch?["notifications"]?["notifyOnResponseByWorkspace"]?.object?.keys.first,
               patch?["notifications"]?["notifyOnResponseByWorkspace"]?[id]?.bool == true {
                lock.withLock { writes[host, default: []].insert(id) }
            }
            return (200, "null")
        }
        guard req.url?.path == "/api/config/getConfig" else { return (404, "{}") }
        if host == "a.test" { waitWhileHeld() }
        return (200, #"{"userPreferences":{"notifications":{"notifyOnResponseByWorkspace":{}}}}"#)
    }
}

extension AppModelNotifyTests {
    @Test func aServerSwitchDuringTheSettingsLoadDoesNotRedirectTheWrite() async {
        let backend = TwoServerNotifyBackend()
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.two.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        secrets.items["b"] = "token"
        let net = HTTPTransport { req in
            // Detached: a held answer must block a pool thread, not the actor the call runs on.
            let (code, body) = try await Task.detached { backend.answer(req) }.value
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        let m = AppModel(servers: store)
        #expect(m.serverSettings.loadedServerID != m.servers.currentID)
        backend.hold()

        let toggle = Task { await m.setNotifyOnResponse("w1", true) }
        // The app's connect machinery loads config too; hold until the load is pending, then switch.
        try? await Task.sleep(nanoseconds: 300_000_000)
        store.currentID = "b"
        backend.release()
        await toggle.value

        // The write neither lands on the server switched to nor anywhere else: it is dropped.
        #expect(backend.writes(to: "b.test").isEmpty)
    }
}

/// The creator's server: auto-enable true for the project and the scratch scope, a settings
/// read that can be held, and a record of whether the notify write preceded the first send.
nonisolated private final class AutoEnableBackend: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [String] = []
    private var holding = false
    private var heldSeen = false
    private var sendSeen = false
    private var writePrecededSend = false
    private var watched: Set<String> = []

    func hold() { lock.withLock { holding = true } }
    func release() { lock.withLock { holding = false } }
    var heldGetConfig: Bool { lock.withLock { heldSeen } }
    var firstSendSeen: Bool { lock.withLock { sendSeen } }
    /// Captured when the first send arrives: had the notify write already landed?
    var notifyWritePrecededSend: Bool { lock.withLock { writePrecededSend } }

    private func config() -> String {
        let entries = lock.withLock { watched.map { "\"\($0)\":true" }.joined(separator: ",") }
        return #"{"userPreferences":{"notifications":{"notifyOnResponseByWorkspace":{\#(entries)}},"workspaceCreation":{"byProject":{"/p/app":{"notifyOnResponseAutoEnable":true},"_scratch":{"notifyOnResponseAutoEnable":true}}}}}"#
    }

    func answer(_ req: URLRequest) async -> (Int, String) {
        let path = req.url?.path ?? ""
        lock.withLock { calls.append(path) }
        switch path {
        case "/api/config/getConfig":
            lock.withLock { heldSeen = true }
            let deadline = Date().addingTimeInterval(5)
            while lock.withLock({ holding }), Date() < deadline {
                try? await Task.sleep(nanoseconds: 10_000_000)
            }
            return (200, config())
        case "/api/providers/getConfig":
            return (200, #"{"models":[]}"#)
        case "/api/workspace/create":
            return (200, #"{"success":true,"metadata":{"id":"ws-auto","name":"ws","projectPath":"/p/app","projectName":"app"}}"#)
        case "/api/workspace/createScratch":
            return (200, #"{"success":true,"metadata":{"id":"ws-scratch"}}"#)
        case "/api/config/updateUserPreferences":
            let patch = req.httpBody.flatMap { JSONValue.parse($0) }?["patches"]?.array?.first
            if let id = patch?["notifications"]?["notifyOnResponseByWorkspace"]?.object?.keys.first,
               patch?["notifications"]?["notifyOnResponseByWorkspace"]?[id]?.bool == true {
                lock.withLock { watched.insert(id) }
            }
            return (200, "null")
        case "/api/workspace/sendMessage":
            lock.withLock {
                sendSeen = true
                writePrecededSend = calls.contains("/api/config/updateUserPreferences")
            }
            return (200, #"{"success":true}"#)
        default:
            return (404, "{}")
        }
    }
}

extension AppModelNotifyTests {
    /// The auto-enabled workspace is watched before its first send starts: the write's settings
    /// load is awaited, so the first turn's end can already alert (useCreationWorkspace
    /// syncCreationPreferences, AGENTS.md's no-fire-and-forget rule).
    private func awaitAutoEnabledCreation(_ run: @escaping (AppModel, AutoEnableBackend) async throws -> String) async throws {
        let backend = AutoEnableBackend()
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        try? Data(Self.one.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let net = HTTPTransport(stream: { req in
            (AsyncThrowingStream { _ in }, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!)
        }, send: { req in
            let (code, body) = await backend.answer(req)
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        })
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: net, routeClients: true)
        store.currentID = "a"
        let m = AppModel(servers: store)
        // The connect load settles first, so the project's auto-enable preference is known.
        let settled = Date().addingTimeInterval(5)
        while m.serverConfig == nil, Date() < settled { try? await Task.sleep(nanoseconds: 10_000_000) }
        #expect(m.serverConfig != nil)

        backend.hold()
        let createTask = Task { try await run(m, backend) }
        // Either the creation returned while its notify write was still pending (the bug), or
        // the awaited settings load is what holds it up.
        let deadline = Date().addingTimeInterval(5)
        while !backend.firstSendSeen || !backend.heldGetConfig, Date() < deadline {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        backend.release()
        let id = try await createTask.value
        #expect(backend.notifyWritePrecededSend == true)
        #expect(m.notifyOnResponse(id) == true)
    }

    @Test func aCreatedWorkspaceIsWatchedBeforeItsFirstSendStarts() async throws {
        try await awaitAutoEnabledCreation { m, _ in
            try await m.createWorkspace(projectPath: "/p/app", runtimeConfig: nil, trunk: nil, message: "Fix the flaky test",
                                        model: "m", agentId: "exec", thinking: .medium)
        }
    }

    @Test func aCreatedScratchChatIsWatchedBeforeItsFirstSendStarts() async throws {
        try await awaitAutoEnabledCreation { m, _ in
            try await m.createScratch(projectPath: nil, message: "Explain token buckets", model: "m", agentId: "exec", thinking: .medium)
        }
    }
}

/// A muted workspace keeps needsYou and failed alerts; the bell only silences response-complete.
extension LocalAlertTests {
    @Test func aMutedWorkspaceStaysQuietAndAWatchedOneAlerts() {
        var t = AlertTracker()
        let all = Set(AlertKind.allCases)
        let root = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!
        func obs(_ a: Attention?) -> WorkspaceObservation {
            WorkspaceObservation(attention: a, finalText: nil, wasCompaction: false)
        }
        // The web gates only the response-complete notification (App.tsx): an unwatched
        // workspace still raises needsYou and failed alerts.
        t.snapshot("w1", nil)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: false) == nil)
        #expect(t.observe("w1", obs(.question("Which DB?")), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: false)?.kind == .needsYou)
        #expect(t.observe("w1", obs(.error("Rate limited")), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: false)?.kind == .failed)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: true)?.kind == .finished)
        // The gate precedes the kinds: a watched workspace with the kind off is still quiet.
        #expect(t.observe("w2", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: [], notify: true) == nil)
    }
}