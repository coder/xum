import Foundation

/// The newest steps of the chats the reader is likely to open next, fetched ahead and kept on the
/// phone: a chat opens on them at once, before the server has answered.
@MainActor
final class RecentSteps {
    struct Saved {
        var events: [JSONValue]
        var savedAt: Date
    }

    /// Chats kept ahead. Each costs a few tens of KB, and only when it has changed.
    static let aheadLimit = 12
    private static let savedLimit = 40
    /// A chat whose text alone is this large is not worth the wait to parse it as it opens.
    private static let maxBytes = 1 << 20

    private let client: APIClient
    private let directory: URL
    /// An open chat is loading: it gets the connection to itself.
    private let isBusy: () -> Bool
    private var wanted: [(id: String, recency: Double)] = []
    private var task: Task<Void, Never>?
    /// Chats that changed without new activity (a running turn that stopped to ask), each with the
    /// count of its last change. A mark stays until a replay asked for after it is saved.
    private var outdated: [String: Int] = [:]
    private var changes = 0
    private var current: WatchedStream?
    private var stoodAside = false
    /// False once this server answered without `recentSteps`: it is older than that.
    private var isSupported = true

    init(client: APIClient, serverID: String, root: URL = RecentSteps.root, isBusy: @escaping () -> Bool = { false }) {
        self.client = client
        self.isBusy = isBusy
        directory = Self.directory(serverID, root)
    }

    nonisolated static var root: URL { URL.cachesDirectory.appending(path: "RecentSteps") }

    nonisolated private static func directory(_ serverID: String, _ root: URL) -> URL { root.appending(path: name(serverID)) }

    /// IDs come from the server: one must not name a file elsewhere.
    nonisolated private static func name(_ id: String) -> String {
        Data(id.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_")
    }

    /// Forgets a server's chats (signed out or removed).
    nonisolated static func removeAll(serverID: String, root: URL = RecentSteps.root) {
        try? FileManager.default.removeItem(at: directory(serverID, root))
    }

    private func file(_ id: String) -> URL { directory.appending(path: Self.name(id)) }

    func saved(_ id: String) -> Saved? {
        let url = file(id)
        guard let data = try? Data(contentsOf: url), let events = JSONValue.parse(data)?.array,
              let savedAt = try? url.resourceValues(forKeys: [.creationDateKey]).creationDate else { return nil }
        return Saved(events: events, savedAt: savedAt)
    }

    /// The chat is gone: a reply still on its way must not bring its file back.
    func remove(_ id: String) {
        wanted.removeAll { $0.id == id }
        outdated[id] = nil
        try? FileManager.default.removeItem(at: file(id))
    }

    func stop() {
        wanted = []
        task?.cancel()
        task = nil
        current?.end()
    }

    /// A chat is being opened: the rest is asked for once that has loaded.
    func standAside() {
        guard let current else { return }
        stoodAside = true
        current.end()
    }

    /// Fetches those of `chats` (most likely first) that changed since they were saved, in place
    /// of what was still to fetch. `recency` is the chat's newest activity, in ms.
    func fetchAhead(_ chats: [(id: String, recency: Double)]) {
        guard isSupported else { return }
        wanted = chats.prefix(Self.aheadLimit).filter { !isCurrent($0.id, $0.recency) }
        guard task == nil, !wanted.isEmpty else { return }
        task = Task { [weak self] in
            while let self, !Task.isCancelled, !wanted.isEmpty {
                if stoodAside || isBusy() {
                    stoodAside = false
                    try? await Task.sleep(for: .milliseconds(300))
                    continue
                }
                // Unreachable: the next change or reconnect asks again.
                guard await fetchWanted() else { break }
            }
            if !Task.isCancelled { self?.task = nil }
        }
    }

    func outdate(_ id: String) {
        changes += 1
        outdated[id] = changes
    }

    /// The file's date is the activity it was saved at.
    private func isCurrent(_ id: String, _ recency: Double) -> Bool {
        guard outdated[id] == nil, let date = try? file(id).resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return false }
        return abs(date.timeIntervalSince1970 * 1000 - recency) < 1
    }

    /// Asks for all wanted chats at once and saves each as it arrives. False when the server
    /// cannot be reached or is too old.
    private func fetchWanted() async -> Bool {
        let asked = Dictionary(wanted.map { ($0.id, $0.recency) }, uniquingKeysWith: { first, _ in first })
        let marks = outdated
        let stream = WatchedStream(clock: .live)
        current = stream
        let events = stream.attach(client.subscribe("workspace/readWaits", [
            "workspaceIds": .array(wanted.map { .string($0.id) }), "recentSteps": true,
        ], progress: stream.progress))
        let watchdog = StreamClock.live.watchdog { stream.endIfSilent(expectingHeartbeats: true) }
        defer {
            watchdog.cancel()
            stream.end()
            current = nil
        }
        do {
            for try await ev in events where ev["type"]?.string == "replay" {
                guard ev["recentSteps"]?.bool == true else {
                    isSupported = false
                    return false
                }
                // Not wanted any more: removed, or the server changed.
                guard !Task.isCancelled, let id = ev["workspaceId"]?.string, let recency = asked[id], wanted.contains(where: { $0.id == id }) else { continue }
                let isSaved = save(id, ev["events"]?.array ?? [], recency)
                // It can have changed again since it was asked for.
                guard outdated[id] == marks[id] else { continue }
                if isSaved { outdated[id] = nil }
                wanted.removeAll { $0.id == id && $0.recency == recency }
            }
        } catch { return false }
        if stoodAside { return true }
        // The server is done: what it left out it cannot read now.
        wanted.removeAll { asked[$0.id] == $0.recency && outdated[$0.id] == marks[$0.id] }
        return !Task.isCancelled && stream.hasEvent
    }

    private func save(_ id: String, _ events: [JSONValue], _ recency: Double) -> Bool {
        guard events.last?["historyReplayStatus"]?.string == "complete", var data = try? JSONEncoder().encode(events) else { return false }
        // Saved as nothing to show, so it is not downloaded again until it changes.
        if data.count > Self.maxBytes { data = Data("[]".utf8) }
        let files = FileManager.default
        var url = file(id)
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: true)
            try? files.removeItem(at: url)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.contentModificationDate = Date(timeIntervalSince1970: recency / 1000)
            try url.setResourceValues(values)
            // After it: a modification date before the creation date moves that one back too.
            values = URLResourceValues()
            values.creationDate = Date()
            try url.setResourceValues(values)
        } catch { return false }
        prune()
        return true
    }

    private func prune() {
        guard let urls = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]),
              urls.count > Self.savedLimit else { return }
        let dated = urls.map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
        for (url, _) in dated.sorted(by: { $0.1 > $1.1 }).dropFirst(Self.savedLimit) { try? FileManager.default.removeItem(at: url) }
    }
}
