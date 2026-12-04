import Foundation

/// When the next scheduled probe runs (docs/01 §5): an Offline current server backs off 2, 4, 8,
/// 15, 30 s and then stays at 30 s; with a server screen open every server is checked every 30 s.
enum ProbeSchedule {
    static let offlineBackoff: [TimeInterval] = [2, 4, 8, 15, 30]
    static let screenInterval: TimeInterval = 30

    enum Target: Equatable { case current, all }

    struct Next: Equatable {
        var delay: TimeInterval
        var target: Target
    }

    /// `offlineAttempts`: probes already made since the current server went Offline.
    /// `sinceAllChecked`: seconds since every server was last checked.
    static func next(currentOffline: Bool, offlineAttempts: Int, serverScreensOpen: Bool,
                     sinceAllChecked: TimeInterval) -> Next? {
        let allDue = max(screenInterval - sinceAllChecked, 0)
        if currentOffline {
            let backoff = offlineBackoff[min(offlineAttempts, offlineBackoff.count - 1)]
            if serverScreensOpen, allDue <= backoff { return Next(delay: allDue, target: .all) }
            return Next(delay: backoff, target: .current)
        }
        return serverScreensOpen ? Next(delay: allDue, target: .all) : nil
    }
}
