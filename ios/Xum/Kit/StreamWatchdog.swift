import Foundation

/// A long-lived stream's time: its watchdog checks and reconnect waits. Tests drive it by hand.
struct StreamClock {
    var now: @MainActor () -> Date
    var sleep: @MainActor (Duration) async -> Void

    static let live = StreamClock(now: { Date() }, sleep: { try? await Task.sleep(for: $0) })

    /// Runs `check` every `StreamWatchdog.checkInterval` until the task is cancelled.
    func watchdog(_ check: @escaping @MainActor () -> Void) -> Task<Void, Never> {
        Task { [self] in
            while !Task.isCancelled {
                await sleep(StreamWatchdog.checkInterval)
                guard !Task.isCancelled else { return }
                check()
            }
        }
    }
}

/// When a silent stream counts as dead. The server sends a `heartbeat` event on
/// `workspace.onChat` and `workspace.activity.subscribe` every 5 s
/// (SUBSCRIPTION_HEARTBEAT_INTERVAL_MS), during a replay too, so a connection that stops
/// delivering without failing (a network change, a stalled proxy) shows as silence. The web gives
/// up after 10 s (subscriptionTransport.ts); a phone allows three missed heartbeats, since a
/// cellular radio waking up can hold a frame back for seconds and a wrong call costs a full replay.
enum StreamWatchdog {
    static let timeout: TimeInterval = 15
    static let checkInterval: Duration = .seconds(5)
}

/// One subscription attempt after another, each read through a relay this can end: a connection
/// that silently stops delivering never fails or ends on its own.
final class WatchedStream {
    private let clock: StreamClock
    /// The stream has carried a heartbeat: only then does silence mean it is dead (a server that
    /// sends none would otherwise be reconnected every `StreamWatchdog.timeout`).
    private var heartbeats = false
    private var lastEvent: Date?
    private var current: AsyncThrowingStream<JSONValue, Error>.Continuation?

    init(clock: StreamClock) { self.clock = clock }

    /// Starts an attempt that reads `upstream`; call `saw` with each of its events.
    func attach(_ upstream: AsyncThrowingStream<JSONValue, Error>) -> AsyncThrowingStream<JSONValue, Error> {
        let (events, relay) = AsyncThrowingStream<JSONValue, Error>.makeStream()
        let pump = Task.detached {
            do {
                for try await ev in upstream { relay.yield(ev) }
                relay.finish()
            } catch {
                relay.finish(throwing: error)
            }
        }
        relay.onTermination = { _ in pump.cancel() }
        current = relay
        lastEvent = clock.now()
        return events
    }

    func saw(_ ev: JSONValue) {
        lastEvent = clock.now()
        if !heartbeats, ev["type"]?.string == "heartbeat" { heartbeats = true }
    }

    /// The attempt is over: nothing to end until the next `attach`.
    func detach() { current = nil }

    /// Ends the attempt if it has been silent for longer than the server's heartbeats allow;
    /// true when it did.
    @discardableResult
    func endIfSilent() -> Bool {
        guard heartbeats, let last = lastEvent, clock.now().timeIntervalSince(last) >= StreamWatchdog.timeout else { return false }
        return end()
    }

    /// Ends the attempt now, so its loop reconnects; false when none is running.
    @discardableResult
    func end() -> Bool {
        guard let attempt = current else { return false }
        current = nil
        attempt.finish()
        return true
    }
}
