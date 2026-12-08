import Foundation

/// The chat stream's time: its watchdog checks and reconnect waits. Tests drive it by hand.
struct StreamClock {
    var now: @MainActor () -> Date
    var sleep: @MainActor (Duration) async -> Void

    static let live = StreamClock(now: { Date() }, sleep: { try? await Task.sleep(for: $0) })
}

/// When a silent chat stream counts as dead. The server sends a `heartbeat` event on
/// `workspace.onChat` every 5 s (SUBSCRIPTION_HEARTBEAT_INTERVAL_MS), during a replay too, so a
/// connection that stops delivering without failing (a network change, a stalled proxy) shows as
/// silence. The web gives up after 10 s (subscriptionTransport.ts); a phone allows three missed
/// heartbeats, since a cellular radio waking up can hold a frame back for seconds and a wrong
/// call costs a full replay.
enum StreamWatchdog {
    static let timeout: TimeInterval = 15
    static let checkInterval: Duration = .seconds(5)
}
