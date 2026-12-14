import Foundation

/// The chat operations of the web's workspace menus, as the same oRPC calls with the same
/// inputs (src/browser/contexts/WorkspaceContext.tsx, src/browser/utils/chatCommands.ts).
struct WorkspaceActions {
    let call: (String, JSONValue?) async throws -> JSONValue
    /// The same call, but a `{success: false}` body comes back instead of throwing:
    /// `workspace.remove` puts what to acknowledge next to its error.
    let callResult: (String, JSONValue?) async throws -> JSONValue

    init(call: @escaping (String, JSONValue?) async throws -> JSONValue,
         callResult: ((String, JSONValue?) async throws -> JSONValue)? = nil) {
        self.call = call
        self.callResult = callResult ?? call
    }

    init(client: APIClient) {
        call = { try await client.call($0, $1) }
        callResult = { try await Self.unwrappedCall(client, $0, $1) }
    }

    private static let resultSession = URLSession(configuration: {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        return c
    }())

    private static func unwrappedCall(_ client: APIClient, _ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        let (data, response): (Data, URLResponse)
        do {
            let send = client.sender(client.transport?.send ?? APIClient.live(resultSession, followRedirects: client.coder == nil))
            (data, response) = try await send(client.request(procedure, body: body))
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 {
            client.onUnauthorized?()
            throw APIError.unauthorized
        }
        guard (200..<300).contains(code) else { throw APIError.http(code, String(decoding: data, as: UTF8.self)) }
        guard let v = JSONValue.parse(data) else { throw APIError.decoding }
        return v
    }

    enum TitleEdit: Equatable { case unchanged, empty, title(String) }

    /// WorkspaceTitleEditContext.confirmEdit: the trimmed title is sent; an unchanged one is not.
    static func titleEdit(_ input: String, current: String) -> TitleEdit {
        let t = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if t == current.trimmingCharacters(in: .whitespacesAndNewlines) { return .unchanged }
        return t.isEmpty ? .empty : .title(t)
    }

    func updateTitle(_ workspaceId: String, _ title: String) async throws {
        _ = try await call("workspace/updateTitle", ["workspaceId": .string(workspaceId), "title": .string(title)])
    }

    func setPinned(_ workspaceId: String, _ pinned: Bool) async throws {
        _ = try await call("workspace/setPinned", ["workspaceId": .string(workspaceId), "pinned": .bool(pinned)])
    }

    @discardableResult
    func regenerateTitle(_ workspaceId: String) async throws -> String? {
        try await call("workspace/regenerateTitle", ["workspaceId": .string(workspaceId)])["data"]?["title"]?.string
    }

    enum ArchiveResult { case archived, needsConfirmation(JSONValue) }

    /// `confirmation` is the server's `confirm-lossy-untracked-files` reply the user accepted.
    func archive(_ workspaceId: String, acknowledging confirmation: JSONValue? = nil) async throws -> ArchiveResult {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if let confirmation {
            body["acknowledgedUntrackedPaths"] = confirmation["paths"] ?? []
            var bySubagent: [String: JSONValue] = [:]
            for sub in confirmation["subagents"]?.array ?? [] {
                if let id = sub["workspaceId"]?.string { bySubagent[id] = sub["paths"] ?? [] }
            }
            if !bySubagent.isEmpty { body["acknowledgedSubagentUntrackedPaths"] = .object(bySubagent) }
        }
        let r = try await call("workspace/archive", .object(body))
        if r["data"]?["kind"]?.string == "confirm-lossy-untracked-files", let data = r["data"] { return .needsConfirmation(data) }
        return .archived
    }

    enum Preflight: Equatable { case ready, lossy(JSONValue) }

    /// WorkspaceContext.preflightArchiveWorkspace: asks before anything is archived.
    func preflightArchive(_ workspaceId: String) async throws -> Preflight {
        let r = try await call("workspace/preflightArchive", ["workspaceId": .string(workspaceId)])
        if r["data"]?["kind"]?.string == "confirm-lossy-untracked-files", let data = r["data"] { return .lossy(data) }
        return .ready
    }

    struct RemoveResult: Equatable {
        struct Descendant: Equatable { var workspaceId: String; var title: String; var active: Bool }
        struct Process: Equatable { var recordPath: String; var state: String; var reason: String }
        var success: Bool
        var error: String?
        var descendants: [Descendant]
        var backgroundProcesses: [Process]
        var warnings: [String]

        init(json r: JSONValue) {
            success = r["success"]?.bool == true
            error = r["error"]?.string
            descendants = (r["descendants"]?.array ?? []).compactMap { d in
                d["workspaceId"]?.string.map { Descendant(workspaceId: $0, title: d["title"]?.string ?? $0, active: d["active"]?.bool == true) }
            }
            backgroundProcesses = (r["backgroundProcesses"]?.array ?? []).compactMap { p in
                p["recordPath"]?.string.map { Process(recordPath: $0, state: p["state"]?.string ?? "", reason: p["reason"]?.string ?? "") }
            }
            warnings = (r["warnings"]?.array ?? []).compactMap { $0["description"]?.string }
        }

        /// confirmAndRemoveWorkspace: only records whose state is unknown can be acknowledged, and
        /// not while any command is known to run.
        var unknownProcesses: [Process] {
            if backgroundProcesses.contains(where: { $0.state == "running" }) { return [] }
            return backgroundProcesses.filter { $0.state == "unknown" }
        }
    }

    struct RemoveOptions: Equatable {
        var force = false
        var acknowledgedDescendantIds: [String]?
        var acknowledgedUnknownProcessRecords: [String]?

        var json: JSONValue? {
            var o: [String: JSONValue] = [:]
            if force { o["force"] = true }
            if let ids = acknowledgedDescendantIds { o["acknowledgedDescendantIds"] = .array(ids.map(JSONValue.string)) }
            if let paths = acknowledgedUnknownProcessRecords { o["acknowledgedUnknownProcessRecords"] = .array(paths.map(JSONValue.string)) }
            return o.isEmpty ? nil : .object(o)
        }
    }

    /// WorkspaceContext.removeWorkspace: `workspace.remove {workspaceId, options}`.
    func remove(_ workspaceId: String, _ options: RemoveOptions = RemoveOptions()) async throws -> RemoveResult {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if let o = options.json { body["options"] = o }
        return RemoveResult(json: try await callResult("workspace/remove", .object(body)))
    }

    /// A `Result<void>` body: `{success: true}` or `{success: false, error}`.
    struct StopResult: Equatable {
        var success: Bool
        var error: String?

        init(json r: JSONValue) {
            success = r["success"]?.bool == true
            error = r["error"]?.string
        }
    }

    /// WorkspaceMenuBar.handleStopRuntime: `workspace.stopRuntime {workspaceId}`.
    func stopRuntime(_ workspaceId: String) async throws -> StopResult {
        StopResult(json: try await callResult("workspace/stopRuntime", ["workspaceId": .string(workspaceId)]))
    }

    /// WorkspaceContext.handleRunCleanup: `workspace.runCleanup {workspaceId}` runs the archived
    /// workspace's `.xum/cleanup` hooks. `skipped` means no project in it has such a hook.
    struct CleanupResult: Equatable {
        var ran: Bool
        var skipped: Bool
        var error: String?

        init(json r: JSONValue) {
            ran = r["data"]?["ran"]?.bool == true
            skipped = r["data"]?["skipped"]?.bool == true
            error = r["error"]?.string
        }
    }

    func runCleanup(_ workspaceId: String) async throws -> CleanupResult {
        CleanupResult(json: try await callResult("workspace/runCleanup", ["workspaceId": .string(workspaceId)]))
    }

    func unarchive(_ workspaceId: String) async throws {
        _ = try await call("workspace/unarchive", ["workspaceId": .string(workspaceId)])
    }

    func listArchived() async throws -> [Workspace] {
        try await call("workspace/list", ["archived": true]).array?.compactMap(Workspace.init(json:)) ?? []
    }

    /// The web's forkWorkspace without a start message: `pendingAutoTitle` is false and `newName`
    /// is left out. `sourceMessageId` is the assistant row's history id for "Fork" on a response.
    func fork(_ sourceWorkspaceId: String, sourceMessageId: String? = nil) async throws -> Workspace {
        var body: [String: JSONValue] = ["sourceWorkspaceId": .string(sourceWorkspaceId), "pendingAutoTitle": false]
        if let sourceMessageId { body["sourceMessageId"] = .string(sourceMessageId) }
        let r = try await call("workspace/fork", .object(body))
        guard let m = r["metadata"], let w = Workspace(json: m) else {
            throw APIError.rejected(r["error"]?.string ?? "Failed to fork workspace")
        }
        return w
    }

    /// chatCommands.openSideChat: the server copies the chat's history and settings into a
    /// hidden chat that shares its checkout.
    func createSideChat(_ parentWorkspaceId: String) async throws -> Workspace {
        let r = try await call("workspace/createSideChat", ["parentWorkspaceId": .string(parentWorkspaceId)])
        guard let m = r["metadata"], let w = Workspace(json: m) else {
            throw APIError.rejected(r["error"]?.string ?? "Failed to start side chat")
        }
        return w
    }
}
