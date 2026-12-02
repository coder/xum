import Foundation

/// The chat operations of the web's workspace menus, as the same oRPC calls with the same
/// inputs (src/browser/contexts/WorkspaceContext.tsx, src/browser/utils/chatCommands.ts).
struct WorkspaceActions {
    let call: (String, JSONValue?) async throws -> JSONValue

    init(call: @escaping (String, JSONValue?) async throws -> JSONValue) { self.call = call }
    init(client: APIClient) { call = { try await client.call($0, $1) } }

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
}
