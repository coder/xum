import Foundation
import Testing
@testable import Xum

func runtimeWorkspaceJSON(_ id: String, type: String) -> JSONValue {
    var o = workspaceJSON(id).object!
    o["runtimeConfig"] = ["type": .string(type)]
    return .object(o)
}

@MainActor
struct WorkspaceStopRuntimeTests {
    /// The web's workspace menu shows "Stop container" only while a devcontainer's probed
    /// runtime is "running" (WorkspaceMenuBar.tsx isDevcontainerRuntime && runtimeStatus),
    /// placed in the lifecycle group before Archive; the workspace-info menu stays as it is.
    @Test func stopContainerShowsOnlyWhileADevcontainerIsRunning() throws {
        func workspace(_ type: String) throws -> Workspace {
            try #require(Workspace(json: runtimeWorkspaceJSON("w1", type: type)))
        }
        let dev = try workspace("devcontainer")
        let lifecycle = WorkspaceAction.groups(dev, unread: nil, runtimeStatus: "running").last ?? []
        #expect(lifecycle == [.fork, .stopRuntime, .archive, .delete])
        for status in ["stopped", "unknown", nil as String?] {
            #expect(!WorkspaceAction.groups(dev, unread: nil, runtimeStatus: status).contains { $0.contains(.stopRuntime) })
        }
        let local = try workspace("local")
        #expect(!WorkspaceAction.groups(local, unread: nil, runtimeStatus: "running").contains { $0.contains(.stopRuntime) })
        #expect(WorkspaceAction.groups(dev, surface: .info).flatMap { $0 } == [.copyName, .fork, .archive])
        #expect(!WorkspaceAction.groups(dev, surface: .info).contains { $0.contains(.stopRuntime) })
    }

    /// loadDiffStats already probes every devcontainer's runtime for the diff commands; the
    /// list keeps those answers so the menus can gate on them, and a stop re-probes one
    /// workspace (getRuntimeStatuses never wakes a container).
    @Test func theListStoreKeepsProbedRuntimeStatusesAndReprobesAfterAStop() async throws {
        let status = RuntimeStatusBackend()
        let transport = fakeNet { req in
            let path = req.url?.path() ?? ""
            switch path {
            case "/api/workspace/getRuntimeStatuses": return (200, status.statuses())
            case "/api/workspace/executeBash": return (200, #"{"success":true,"output":"0 0","exitCode":0}"#)
            default: return nil
            }
        }
        let client = APIClient(baseURL: URL(string: "https://runtimes.invalid/")!, credential: nil, transport: transport)
        let s = WorkspaceListStore(client: client, defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!,
                                   actions: WorkspaceActions(client: client))
        s.upsert(Workspace(json: runtimeWorkspaceJSON("w1", type: "devcontainer"))!)
        await s.refreshDiffStats()
        #expect(s.runtimeStatuses["w1"] == "running")
        // A stopped answer re-hides the item; an unknown one stays nil (never eligible).
        status.markStopped()
        await s.refreshRuntimeStatus("w1")
        #expect(s.runtimeStatuses["w1"] == "stopped")
        status.markUnknown()
        await s.refreshRuntimeStatus("w1")
        #expect(s.runtimeStatuses["w1"] == nil)
    }

    /// WorkspaceMenuBar.handleStopRuntime: the stop goes straight to the server (no
    /// confirmation), success re-probes the runtime status, and the server's refusal lands in
    /// a notice with its error.
    @Test func stoppingASuccessfulRuntimeReprobesAndARefusalShowsTheServersError() async throws {
        let backend = RuntimeStatusBackend()
        let transport = HTTPTransport { req in
            let path = req.url?.path() ?? ""
            let (code, body) = switch path {
            case "/api/workspace/getRuntimeStatuses": (200, backend.statuses())
            case "/api/workspace/stopRuntime": backend.stop(String(data: req.httpBody ?? Data(), encoding: .utf8) ?? "")
            case "/api/workspace/executeBash": (200, #"{"success":true,"output":"0 0","exitCode":0}"#)
            default: (404, "{}")
            }
            return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
        }
        let file = FileManager.default.temporaryDirectory.appending(path: "servers-\(UUID().uuidString).json")
        let servers = #"[{"id":"a","name":"A","baseURL":"http://a.test/","tokenLast4":"oken","addedAt":786000000}]"#
        try? Data(servers.utf8).write(to: file)
        let secrets = MemorySecrets()
        secrets.items["a"] = "token"
        let store = ServerStore(fileURL: file, secrets: secrets, defaults: UserDefaults(suiteName: "xum-tests-\(UUID().uuidString)")!,
                                transport: transport, routeClients: true)
        store.currentID = "a"
        let m = AppModel(servers: store)
        let w = try #require(Workspace(json: runtimeWorkspaceJSON("w1", type: "devcontainer")))
        m.list?.upsert(w)

        await m.stopRuntime(w)
        #expect(m.list?.runtimeStatuses["w1"] == "stopped")
        #expect(m.workspaceDialog == nil)

        await m.stopRuntime(w)
        guard case .notice(let title, let message) = m.workspaceDialog else {
            Issue.record("no notice dialog")
            return
        }
        #expect(title == "Couldn't stop container")
        #expect(message == "Cannot stop: workspace has an active AI stream")
        #expect(backend.recordedStops == [#"{"workspaceId":"w1"}"#, #"{"workspaceId":"w1"}"#])
    }
}

/// A devcontainer whose runtime starts "running"; the first stop succeeds, later ones refuse
/// like the backend's streaming check (workspaceService.stopRuntime). The transport closures
/// that call it are nonisolated, so its lock-guarded methods are too.
private final class RuntimeStatusBackend: @unchecked Sendable {
    private let lock = NSLock()
    nonisolated(unsafe) private var stopped = false
    nonisolated(unsafe) private var unknown = false
    nonisolated(unsafe) private var stopBodies: [String] = []

    nonisolated func markStopped() { lock.withLock { stopped = true } }
    nonisolated func markUnknown() { lock.withLock { unknown = true } }

    nonisolated func statuses() -> String {
        lock.withLock {
            if unknown { return #"{"data":{}}"# }
            return stopped ? #"{"data":{"w1":"stopped"}}"# : #"{"data":{"w1":"running"}}"#
        }
    }

    nonisolated func stop(_ body: String) -> (Int, String) {
        lock.withLock {
            stopBodies.append(body)
            if stopped { return (200, #"{"success":false,"error":"Cannot stop: workspace has an active AI stream"}"#) }
            stopped = true
            return (200, #"{"success":true}"#)
        }
    }

    nonisolated var recordedStops: [String] { lock.withLock { stopBodies } }
}