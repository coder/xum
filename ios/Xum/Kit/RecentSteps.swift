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
    private static let timeout: Duration = .seconds(20)

    private let client: APIClient
    private let directory: URL
    /// An open chat is loading: it gets the connection to itself.
    private let isBusy: () -> Bool
    private var wanted: [(id: String, recency: Double)] = []
    private var task: Task<Void, Never>?
    /// Chats that changed without new activity: a running turn that stopped to ask.
    private var outdated: Set<String> = []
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

    func remove(_ id: String) { try? FileManager.default.removeItem(at: file(id)) }

    func stop() {
        wanted = []
        task?.cancel()
        task = nil
    }

    /// Fetches those of `chats` (most likely first) that changed since they were saved, in place
    /// of what was still to fetch. `recency` is the chat's newest activity, in ms.
    func fetchAhead(_ chats: [(id: String, recency: Double)]) {
        guard isSupported else { return }
        wanted = chats.prefix(Self.aheadLimit).filter { !isCurrent($0.id, $0.recency) }
        guard task == nil, !wanted.isEmpty else { return }
        task = Task { [weak self] in
            // One at a time, so a chat that is opened meanwhile waits for one at most.
            while let self, !Task.isCancelled, let next = wanted.first {
                if isBusy() {
                    try? await Task.sleep(for: .milliseconds(300))
                    continue
                }
                wanted.removeFirst()
                outdated.remove(next.id)
                // Unreachable: the next change or reconnect asks again.
                guard await fetch(next.id, next.recency) else { break }
            }
            if !Task.isCancelled { self?.task = nil }
        }
    }

    func outdate(_ id: String) { outdated.insert(id) }

    /// The file's date is the activity it was saved at.
    private func isCurrent(_ id: String, _ recency: Double) -> Bool {
        guard !outdated.contains(id), let date = try? file(id).resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return false }
        return abs(date.timeIntervalSince1970 * 1000 - recency) < 1
    }

    private func fetch(_ id: String, _ recency: Double) async -> Bool {
        let stream = WatchedStream(clock: .live)
        let events = stream.attach(client.subscribe("workspace/readWaits", ["workspaceIds": [.string(id)], "recentSteps": true], progress: stream.progress))
        let limit = Task {
            try? await Task.sleep(for: Self.timeout)
            if !Task.isCancelled { stream.end() }
        }
        defer {
            limit.cancel()
            stream.end()
        }
        do {
            for try await ev in events where ev["type"]?.string == "replay" {
                guard ev["recentSteps"]?.bool == true else {
                    isSupported = false
                    return false
                }
                guard !Task.isCancelled else { return false }
                save(id, ev["events"]?.array ?? [], recency)
                return true
            }
            // The chat is gone from the server.
            return !Task.isCancelled && stream.hasReceived
        } catch { return false }
    }

    private func save(_ id: String, _ events: [JSONValue], _ recency: Double) {
        guard events.last?["historyReplayStatus"]?.string == "complete", let data = try? JSONEncoder().encode(events), data.count <= Self.maxBytes else { return }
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
        } catch { return }
        prune()
    }

    private func prune() {
        guard let urls = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]),
              urls.count > Self.savedLimit else { return }
        let dated = urls.map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
        for (url, _) in dated.sorted(by: { $0.1 > $1.1 }).dropFirst(Self.savedLimit) { try? FileManager.default.removeItem(at: url) }
    }
}
