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
}/// A bell toggle made before Settings ever opened on the server still takes effect at once:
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

/// A muted workspace alerts nothing and a watched one alerts, whatever the kinds allow.
extension LocalAlertTests {
    @Test func aMutedWorkspaceStaysQuietAndAWatchedOneAlerts() {
        var t = AlertTracker()
        let all = Set(AlertKind.allCases)
        let root = Workspace(json: workspaceJSON("w1", title: "Fix the login"))!
        func obs(_ a: Attention?) -> WorkspaceObservation {
            WorkspaceObservation(attention: a, finalText: nil, wasCompaction: false)
        }
        t.snapshot("w1", nil)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: false) == nil)
        #expect(t.observe("w1", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: all, notify: true)?.kind == .finished)
        // The gate precedes the kinds: a watched workspace with the kind off is still quiet.
        #expect(t.observe("w2", obs(nil), turnEnded: true, workspace: root, onScreen: false, enabled: [], notify: true) == nil)
    }
}