import Foundation

/// The chat operations of the web's workspace menus, as the same oRPC calls with the same
/// inputs (src/browser/contexts/WorkspaceContext.tsx, src/browser/utils/chatCommands.ts).
struct WorkspaceActions: RPCClient {
    private let send: RPCCall

    init(callRaw: @escaping RPCCall) { send = callRaw }
    init(client: APIClient) { send = client.callRaw }

    func callRaw(_ procedure: String, _ body: JSONValue?) async throws -> JSONValue {
        try await send(procedure, body)
    }

    static func runtimeStatuses(_ ids: [String], call: RPCCall) async throws -> [String: JSONValue] {
        let result = try await call("workspace/getRuntimeStatuses", ["workspaceIds": .array(ids.map(JSONValue.string))])
        return result["data"]?.object ?? result.object ?? [:]
    }

    static func plan(_ id: String, call: RPCCall) async throws -> (content: String, path: String) {
        let result = try await call("workspace/getPlanContent", ["workspaceId": .string(id)])
        let plan = result["data"] ?? result
        guard let content = plan["content"]?.string else { throw APIError.decoding }
        return (content, plan["path"]?.string ?? "")
    }

    enum TitleEdit: Equatable { case unchanged, empty, title(String) }

    /// WorkspaceTitleEditContext.confirmEdit: the trimmed title is sent; an unchanged one is not.
    static func titleEdit(_ input: String, current: String) -> TitleEdit {
        let t = input.trimmed
        if t == current.trimmed { return .unchanged }
        return t.isEmpty ? .empty : .title(t)
    }

    func updateTitle(_ workspaceId: String, _ title: String) async throws {
        _ = try await call("workspace/updateTitle", ["workspaceId": .string(workspaceId), "title": .string(title)])
    }

    func setPinned(_ workspaceId: String, _ pinned: Bool) async throws {
        _ = try await call("workspace/setPinned", ["workspaceId": .string(workspaceId), "pinned": .bool(pinned)])
    }

    /// The server permutes only the requested slots, preserving pins hidden by a list filter.
    func reorderPinned(_ workspaceIds: [String]) async throws {
        _ = try await call("workspace/reorderPinned", ["workspaceIds": .array(workspaceIds.map(JSONValue.string))])
    }

    @discardableResult
    func regenerateTitle(_ workspaceId: String) async throws -> String? {
        try await call("workspace/regenerateTitle", ["workspaceId": .string(workspaceId)])["data"]?["title"]?.string
    }

    struct ProcessRecord: Equatable {
        var recordPath: String
        var state: String
        var reason: String

        static func records(_ result: JSONValue) -> [Self] {
            (result["backgroundProcesses"]?.array ?? []).compactMap { p in
                p["recordPath"]?.string.map { Self(recordPath: $0, state: p["state"]?.string ?? "", reason: p["reason"]?.string ?? "") }
            }
        }

        static func reviewable(_ records: [Self]) -> [Self] {
            records.allSatisfy { $0.state == "unknown" } ? records : []
        }
    }

    enum ArchiveResult { case archived, needsConfirmation(JSONValue), unknownProcesses([ProcessRecord]) }

    /// `confirmation` is the server's `confirm-lossy-untracked-files` reply the user accepted.
    func archive(_ workspaceId: String, acknowledging confirmation: JSONValue? = nil, processRecords: [String]? = nil) async throws -> ArchiveResult {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId)]
        if let confirmation {
            body["acknowledgedUntrackedPaths"] = confirmation["paths"] ?? []
            var bySubagent: [String: JSONValue] = [:]
            for sub in confirmation["subagents"]?.array ?? [] {
                if let id = sub["workspaceId"]?.string { bySubagent[id] = sub["paths"] ?? [] }
            }
            if !bySubagent.isEmpty { body["acknowledgedSubagentUntrackedPaths"] = .object(bySubagent) }
        }
        if let processRecords { body["acknowledgedUnknownProcessRecords"] = .array(processRecords.map(JSONValue.string)) }
        let r = try await callRaw("workspace/archive", .object(body))
        if r["success"]?.bool == false {
            let records = ProcessRecord.reviewable(ProcessRecord.records(r))
            if processRecords == nil, !records.isEmpty { return .unknownProcesses(records) }
            throw APIError.rejected(APIClient.resultError(r["error"]))
        }
        if r["data"]?["kind"]?.string == "confirm-lossy-untracked-files", let data = r["data"] { return .needsConfirmation(data) }
        return .archived
    }

    /// What to confirm before an archive.
    struct Preflight: Equatable {
        /// The server's `confirm-lossy-untracked-files` reply, without its running sub-agents: a
        /// retry compares it with the files the user accepted.
        var lossy: JSONValue?
        /// The titles of the sub-agents that still run, which the archive stops first.
        var runningSubagents: [String] = []

        static let ready = Preflight()
    }

    /// WorkspaceContext.preflightArchiveWorkspace: asks before anything is archived.
    func preflightArchive(_ workspaceId: String) async throws -> Preflight {
        let r = try await call("workspace/preflightArchive", ["workspaceId": .string(workspaceId)])
        guard var data = r["data"]?.object else { return .ready }
        let running = data.removeValue(forKey: "runningSubagents")?.array ?? []
        return Preflight(lossy: data["kind"]?.string == "confirm-lossy-untracked-files" ? .object(data) : nil,
                         runningSubagents: running.compactMap { $0["title"]?.string })
    }

    struct RemoveResult: Equatable {
        struct Descendant: Equatable { var workspaceId: String; var title: String; var active: Bool }
        var success: Bool
        var error: String?
        var descendants: [Descendant]
        var backgroundProcesses: [ProcessRecord]
        var warnings: [String]

        init(json r: JSONValue) {
            success = r["success"]?.bool == true
            error = r["error"]?.string
            descendants = (r["descendants"]?.array ?? []).compactMap { d in
                d["workspaceId"]?.string.map { Descendant(workspaceId: $0, title: d["title"]?.string ?? $0, active: d["active"]?.bool == true) }
            }
            backgroundProcesses = ProcessRecord.records(r)
            warnings = (r["warnings"]?.array ?? []).compactMap { $0["description"]?.string }
        }

        var unknownProcesses: [ProcessRecord] { ProcessRecord.reviewable(backgroundProcesses) }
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
        return RemoveResult(json: try await callRaw("workspace/remove", .object(body)))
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
        StopResult(json: try await callRaw("workspace/stopRuntime", ["workspaceId": .string(workspaceId)]))
    }

    enum CleanupResult { case ran, skipped }

    func runCleanup(_ workspaceId: String) async throws -> CleanupResult {
        let reply = try await call("workspace/runCleanup", ["workspaceId": .string(workspaceId)])
        guard reply["success"]?.bool == true, let ran = reply["data"]?["ran"]?.bool else { throw APIError.decoding }
        return ran ? .ran : .skipped
    }

    enum Storage: Equatable {
        case measured(allocated: Int64?, apparent: Int64?, privateBytes: Int64?, shared: Int64?, reclaimableEstimate: Int64?)
        case missing, unsupported, unknown(String?)

        init(_ value: JSONValue?) {
            func bytes(_ key: String) -> Int64? {
                guard let n = value?[key]?.double, n >= 0 else { return nil }
                return Int64(exactly: n)
            }
            switch value?["status"]?.string {
            case "ok":
                self = .measured(allocated: bytes("allocatedBytes"), apparent: bytes("apparentBytes"), privateBytes: bytes("privateBytes"),
                                 shared: bytes("sharedBytes"), reclaimableEstimate: bytes("reclaimableEstimateBytes"))
            case "missing": self = .missing
            case "unsupported": self = .unsupported
            default: self = .unknown(value?["error"]?.string)
            }
        }
    }

    func storageStatuses(_ workspaces: [Workspace]) async throws -> [String: Storage] {
        let ids = workspaces.filter(\.hasKeptWorktree).map(\.id)
        guard !ids.isEmpty else { return [:] }
        try Task.checkCancellation()
        let reply = try await call("workspace/getStorageStatuses", ["workspaceIds": .array(ids.map(JSONValue.string))])
        try Task.checkCancellation()
        guard let results = reply.object else { throw APIError.decoding }
        var statuses: [String: Storage] = [:]
        for id in ids { statuses[id] = Storage(results[id]) }
        return statuses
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
