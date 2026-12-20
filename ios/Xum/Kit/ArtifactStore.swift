import Foundation
import Observation
import UniformTypeIdentifiers

/// A file the Artifacts tab lists: a workspace artifact, a pinned checkout file, or a read-only
/// shelf copy (the web's selection scopes "artifact", "pinned" and "shelf").
struct ArtifactEntry: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case workspace
        case pinned
        case shelf(scope: String, name: String, pinnedAtMs: Double, pinnedByAgent: Bool)
    }

    var id: String {
        switch source {
        case .workspace: "a\u{0}" + path
        case .pinned: "p\u{0}" + path
        case .shelf(let scope, let name, _, _): "s\u{0}\(scope)\u{0}\(name)"
        }
    }
    var filename: String { (path as NSString).lastPathComponent }
    var path: String
    var kind: String
    /// nil for a pinned file that is missing right now.
    var size: Int?
    var modified: Date?
    var source: Source = .workspace
}

enum ArtifactContent: Sendable {
    case text(String)
    case image(Data)
    case tooLarge(Int)
    case binary
}

/// Shared by the app's previews, including ones reopened in another workspace store.
/// Each server/workspace/path keeps one in-flight write and only the latest pending one.
final class ArtifactStateWrites {
    fileprivate struct Key: Hashable { let server: URL; let workspaceId: String; let path: String }
    private var pending: [Key: @MainActor () async -> Void] = [:]
    private var running: [Key: Task<Void, Never>] = [:]

    fileprivate func enqueue(_ key: Key, write: @escaping @MainActor () async -> Void) {
        pending[key] = write
        guard running[key] == nil else { return }
        running[key] = Task {
            while let next = pending.removeValue(forKey: key) { await next() }
            running[key] = nil
        }
    }

    fileprivate func flush(_ key: Key) async { await running[key]?.value }
}

@Observable
final class ArtifactStore {
    private let workspaceId: String
    private let client: APIClient
    private let writes: ArtifactStateWrites
    private var ws: JSONValue { ["workspaceId": .string(workspaceId)] }

    init(workspaceId: String, client: APIClient, writes: ArtifactStateWrites) {
        self.workspaceId = workspaceId
        self.client = client
        self.writes = writes
    }

    private(set) var entries: [ArtifactEntry] = []
    /// Set when the server cannot list artifacts (experiment off, runtime without a scratch dir).
    private(set) var unavailable: String?
    private(set) var loaded = false
    private(set) var pinnedFiles: [ArtifactEntry] = []
    /// The project shelf, then the global shelf.
    private(set) var shelfEntries: [ArtifactEntry] = []
    /// False in multi-project workspaces, which have no project shelf.
    private(set) var projectShelfAvailable = false

    func load() async {
        async let list = client.call("artifacts/list", ws)
        async let pinned: Void = loadPinned()
        async let shelf: Void = loadShelf()
        // Apply the list result last so late parallel reads cannot restore disabled artifacts.
        _ = await (pinned, shelf)
        do {
            let r = try await list
            if r["data"]?["available"]?.bool == false {
                unavailable = r["data"]?["reason"]?.string ?? "Artifacts are not available"
            } else {
                unavailable = nil
                entries = (r["data"]?["entries"]?.array ?? []).compactMap { e in
                    guard let p = e["path"]?.string else { return nil }
                    return ArtifactEntry(path: p, kind: e["kind"]?.string ?? "text", size: e["size"]?.int ?? 0,
                                         modified: Date(timeIntervalSince1970: (e["modifiedMs"]?.double ?? 0) / 1000))
                }
            }
        } catch {
            let message = APIError.plainMessage(error) ?? error.localizedDescription
            if message == WorkspaceInfoStore.artifactsDisabled {
                unavailable = "Artifacts are turned off on this server. Turn on the Artifacts experiment in Xum's Settings → Experiments."
                entries = []
                shelfEntries = []
                pinnedFiles = []
                projectShelfAvailable = false
            } else {
                unavailable = message
            }
        }
        loaded = true
    }

    /// A failed listing keeps the files already listed, as the web does, so an open one stays.
    private func loadPinned() async {
        guard let d = try? await client.call("artifacts/listPinned", ws)["data"] else { return }
        pinnedFiles = (d["files"]?.array ?? []).compactMap { f in
            guard let p = f["path"]?.string else { return nil }
            return ArtifactEntry(path: p, kind: f["kind"]?.string ?? "text", size: f["size"]?.int,
                                 modified: f["modifiedMs"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) }, source: .pinned)
        }
    }

    private func loadShelf() async {
        guard let d = try? await client.call("artifacts/listShelf", ws)["data"] else { return }
        let project = d["project"]
        projectShelfAvailable = project?["available"]?.bool == true
        shelfEntries = ((project?["entries"]?.array ?? []) + (d["global"]?.array ?? [])).compactMap { e in
            guard let scope = e["scope"]?.string, let name = e["name"]?.string, let file = e["file"]?.string,
                  let pinnedAt = e["pinnedAtMs"]?.double else { return nil }
            return ArtifactEntry(path: file, kind: e["kind"]?.string ?? "text", size: e["size"]?.int,
                                 modified: Date(timeIntervalSince1970: pinnedAt / 1000),
                                 source: .shelf(scope: scope, name: name, pinnedAtMs: pinnedAt, pinnedByAgent: e["pinnedBy"]?.string == "agent"))
        }
    }

    /// The header can switch entries before the next preview finishes reading.
    private(set) var shareable: (entry: ArtifactEntry, text: String)?

    /// The artifact as a real named file for the share sheet (#8555): the entry's own name with
    /// its extension's type, over the text the preview read. nil while there is no text to share.
    func shareFile(for entry: ArtifactEntry) -> URL? {
        guard let shareable, shareable.entry == entry else { return nil }
        let type = UTType(filenameExtension: (entry.filename as NSString).pathExtension) ?? .plainText
        return ShareFile.make(data: Data(shareable.text.utf8), name: entry.filename, type: type)
    }

    func read(_ entry: ArtifactEntry) async throws -> ArtifactContent {
        shareable = nil
        let r: JSONValue
        switch entry.source {
        case .workspace, .pinned:
            let route = entry.source == .workspace ? "artifacts/read" : "artifacts/readPinned"
            r = try await client.call(route, ["workspaceId": .string(workspaceId), "path": .string(entry.path)])
        case .shelf(let scope, let name, _, _):
            r = try await client.call("artifacts/readShelf", ["workspaceId": .string(workspaceId), "scope": .string(scope), "name": .string(name)])
        }
        guard let d = r["data"] else { throw APIError.decoding }
        switch d["status"]?.string {
        case "too_large": return .tooLarge(d["size"]?.int ?? 0)
        case "binary": return .binary
        default:
            let content = d["content"]?.string ?? ""
            if d["encoding"]?.string == "base64" { return .image(Data(base64Encoded: content) ?? Data()) }
            if !Task.isCancelled { shareable = (entry, content) }
            return .text(content)
        }
    }

    /// Copies the artifact's current bytes to the project or global shelf.
    func pinToShelf(_ path: String, scope: String) async throws {
        _ = try await client.call("artifacts/pinToShelf", ["workspaceId": .string(workspaceId), "path": .string(path), "scope": .string(scope)])
        await loadShelf()
    }

    /// `expectedPinnedAtMs` keeps an entry that was pinned again since it was listed.
    func unpinShelf(_ entry: ArtifactEntry) async throws {
        guard case .shelf(let scope, let name, let pinnedAt, _) = entry.source else { return }
        _ = try await client.call("artifacts/unpinShelf", ["workspaceId": .string(workspaceId), "scope": .string(scope),
                                                            "name": .string(name), "expectedPinnedAtMs": .number(pinnedAt)])
        await loadShelf()
    }

    private func stateKey(_ path: String) -> ArtifactStateWrites.Key {
        .init(server: client.baseURL, workspaceId: workspaceId, path: path)
    }

    func setArtifactState(_ path: String, _ state: JSONValue) {
        writes.enqueue(stateKey(path)) { [client, workspaceId] in
            _ = try? await client.call("artifacts/setState", ["workspaceId": .string(workspaceId), "path": .string(path), "state": state])
        }
    }

    func artifactState(_ path: String) async -> JSONValue? {
        await writes.flush(stateKey(path))
        let state = try? await client.call("artifacts/getState", ["workspaceId": .string(workspaceId), "path": .string(path)])["data"]?["state"]
        return state?.isNull == true ? nil : state
    }

    func sendInteraction(_ path: String, text: String, data: JSONValue?) async throws {
        var body: [String: JSONValue] = ["workspaceId": .string(workspaceId), "path": .string(path), "text": .string(text)]
        if let data { body["data"] = data }
        _ = try await client.call("artifacts/sendInteraction", .object(body))
    }
}
