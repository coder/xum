import BackgroundTasks
import UIKit

/// The server's name for an alert kind (`workspace.notifications.poll`).
extension AlertKind {
    var serverKind: String {
        switch self {
        case .needsYou: "needs_you"
        case .finished: "finished"
        case .failed: "failed"
        }
    }

    init?(serverKind: String) {
        guard let kind = Self.allCases.first(where: { $0.serverKind == serverKind }) else { return nil }
        self = kind
    }
}

/// The background check: iOS wakes the app now and then, and one small request per saved server
/// asks what the user should hear about since the last one. There is no push service.
@MainActor
final class BackgroundCheck {
    static let taskIdentifier = "com.coder.xum.ios.check"
    static let enabledKey = "xum.notifications.background"
    static let minutesKey = "xum.notifications.background.minutes"
    static let lastCheckKey = "xum.notifications.background.last"
    static let defaultMinutes = 30
    static let minuteChoices = [15, 30, 60, 120, 240]
    /// iOS gives a check about 30 seconds in all.
    static let requestTimeout: TimeInterval = 8

    static let shared = BackgroundCheck(servers: .shared)

    private let servers: ServerStore
    private let defaults: UserDefaults
    private let post: (LocalAlert, String) -> Void

    init(servers: ServerStore, defaults: UserDefaults = .standard, post: @escaping (LocalAlert, String) -> Void = { LocalNotifications.shared.post($0, serverId: $1) }) {
        self.servers = servers
        self.defaults = defaults
        self.post = post
    }

    private var minutes: Int { defaults.object(forKey: Self.minutesKey) as? Int ?? Self.defaultMinutes }
    private var isOn: Bool {
        defaults.object(forKey: Self.enabledKey) as? Bool ?? true && !AlertKind.enabled(in: defaults).isEmpty
    }

    // MARK: Scheduling

    /// Must run before launch finishes, as BGTaskScheduler demands.
    func activate() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.taskIdentifier, using: .main) { task in
            MainActor.assumeIsolated { BackgroundCheck.shared.handle(task) }
        }
        NotificationCenter.default.addObserver(self, selector: #selector(leftTheApp), name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    /// Asks iOS for the next check, or withdraws it: also when no notification could show. iOS runs it at this time at the earliest.
    func schedule() {
        guard isOn, LocalNotifications.shared.isAllowed else { return BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskIdentifier) }
        let request = BGAppRefreshTaskRequest(identifier: Self.taskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: TimeInterval(minutes * 60))
        // Refused in the simulator and with Background App Refresh off: Settings says so.
        try? BGTaskScheduler.shared.submit(request)
    }

    private func handle(_ task: BGTask) {
        let work = Task {
            await LocalNotifications.shared.refreshAuthorization()
            // Before the check, so one that iOS cuts short does not end the chain.
            schedule()
            await run()
            task.setTaskCompleted(success: !Task.isCancelled)
        }
        task.expirationHandler = { work.cancel() }
    }

    @objc private func leftTheApp() {
        schedule()
        guard isOn else { return }
        let work = Task { await setStartingPoints() }
        let id = UIApplication.shared.beginBackgroundTask { work.cancel() }
        Task {
            await work.value
            UIApplication.shared.endBackgroundTask(id)
        }
    }

    /// The app switched away from this server, whose news its live alerts covered until now.
    func leftServer(_ id: String) async {
        guard isOn, let server = servers.server(id), !server.isDemo else { return }
        await check(server, announce: false)
    }

    // MARK: Checking

    /// One check of every saved server.
    func run() async {
        guard isOn else { return }
        await withTaskGroup(of: Void.self) { group in
            for server in servers.servers where !server.isDemo {
                group.addTask { await self.check(server, announce: true) }
            }
        }
        if !Task.isCancelled { defaults.set(Date().timeIntervalSince1970, forKey: Self.lastCheckKey) }
    }

    /// Where the next check starts, set as the app is left. Live alerts covered the current server
    /// until now. The others were not watched: they keep their cursor. One without a cursor
    /// gets its first now: a check without one only sets it, and would lose the news until then.
    func setStartingPoints() async {
        await withTaskGroup(of: Void.self) { group in
            for server in servers.servers where !server.isDemo {
                guard server.id == servers.currentID || defaults.string(forKey: Self.cursorKey(server.id)) == nil else { continue }
                group.addTask { await self.check(server, announce: false) }
            }
        }
    }

    private func check(_ server: ServerRecord, announce: Bool) async {
        let key = Self.cursorKey(server.id)
        let kinds = AlertKind.enabled(in: defaults).map { JSONValue.string($0.serverKind) }
        var body: [String: JSONValue] = ["kinds": .array(kinds)]
        if announce, let cursor = defaults.string(forKey: key) { body["after"] = .string(cursor) }
        // An older server has no such route: it answers 404 and nothing changes.
        guard let reply = await poll(server, .object(body)), let cursor = reply["cursor"]?.string, !Task.isCancelled else { return }
        if announce {
            for alert in reply["items"]?.array?.compactMap(Self.alert) ?? [] { post(alert, server.id) }
        }
        defaults.set(cursor, forKey: key)
    }

    /// Asks at the address that last answered, then at the others: away from home the first one is
    /// out of reach. No address probe, whose requests cost more than this one.
    private func poll(_ server: ServerRecord, _ body: JSONValue) async -> JSONValue? {
        let first = servers.url(for: server)
        for url in [first] + server.addresses.filter({ $0.mayCarryCredentials && $0.url != first }).map(\.url) {
            var client = servers.client(for: server, at: url)
            client.timeout = Self.requestTimeout
            client.onTransportFailure = nil
            do {
                return try await client.call("workspace/notifications/poll", body)
            } catch APIError.transport {
                if Task.isCancelled { return nil }
            } catch {
                return nil
            }
        }
        return nil
    }

    static func cursorKey(_ serverId: String) -> String { "xum.notifications.cursor.\(serverId)" }

    static func alert(_ item: JSONValue) -> LocalAlert? {
        guard let id = item["workspaceId"]?.string, let kind = item["kind"]?.string.flatMap(AlertKind.init(serverKind:)),
              let title = item["title"]?.string else { return nil }
        return LocalAlert(workspaceId: id, kind: kind, title: title, body: item["body"]?.string ?? "")
    }
}
