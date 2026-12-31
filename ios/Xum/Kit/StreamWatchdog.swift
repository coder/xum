import Foundation
import Synchronization
import OSLog

/// Snapshot feeds reconnect on EOF as well as errors. A delivered event resets the delay;
/// simply opening the connection does not (a proxy can accept then immediately drop it).
@MainActor
func resilientSubscribe(_ procedure: String, retry: Duration = .seconds(1), limit: Duration = .seconds(15),
                        open: (String) -> AsyncThrowingStream<JSONValue, Error>?,
                        onError: (Error) -> Void = { _ in }, receive: (JSONValue) async -> Void) async {
    var delay = retry
    while !Task.isCancelled, let stream = open(procedure) {
        do {
            for try await event in stream {
                guard !Task.isCancelled else { return }
                delay = retry
                await receive(event)
            }
        } catch {
            guard !Task.isCancelled else { return }
            // No payloads, credentials or server addresses in the log.
            Logger(subsystem: "Xum", category: "SSE").debug("\(procedure, privacy: .public) disconnected: \(error.localizedDescription, privacy: .private)")
            onError(error)
        }
        guard !Task.isCancelled else { return }
        do { try await Task.sleep(for: delay) } catch { return }
        delay = min(delay * 2, limit)
    }
}

/// A long-lived stream's time: its watchdog checks and reconnect waits. Tests drive it by hand.
struct StreamClock {
    /// Read where events arrive too, off the main actor.
    var now: @Sendable () -> Date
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

    /// How long a request may go without any answer. Longer each time: a very slow link needs
    /// seconds to set a connection up.
    static func openTimeout(attempt: Int) -> Duration { .seconds(min(5 * (attempt + 1), 15)) }
}

/// One subscription attempt after another, each read through a relay this can end: a connection
/// that silently stops delivering never fails or ends on its own.
final class WatchedStream {
    private let clock: StreamClock
    private let liveness = Liveness()
    private var generation = 0
    private var current: AsyncThrowingStream<JSONValue, Error>.Continuation?

    init(clock: StreamClock) { self.clock = clock }

    /// Starts an attempt that reads `upstream`.
    func attach(_ upstream: AsyncThrowingStream<JSONValue, Error>) -> AsyncThrowingStream<JSONValue, Error> {
        let (events, relay) = AsyncThrowingStream<JSONValue, Error>.makeStream()
        let liveness = liveness, now = clock.now
        liveness.begin(at: now())
        generation = APIClient.connectionGeneration
        let pump = Task.detached {
            do {
                for try await ev in upstream {
                    liveness.record(ev, at: now())
                    relay.yield(ev)
                }
                relay.finish()
            } catch {
                relay.finish(throwing: error)
            }
        }
        relay.onTermination = { _ in pump.cancel() }
        current = relay
        return events
    }

    /// Bytes arrived for the current attempt, though maybe no whole event yet.
    var progress: @Sendable () -> Void {
        let liveness = liveness, now = clock.now
        return { liveness.record(nil, at: now()) }
    }

    /// The attempt is over: nothing to end until the next `attach`.
    func detach() { current = nil }

    /// The server answered the current attempt, maybe with no event yet.
    var hasReceived: Bool { liveness.seen.received }
    /// The current attempt carried an event.
    var hasEvent: Bool { liveness.seen.event }

    /// This server sends heartbeats: only then does silence mean anything.
    var hasHeartbeats: Bool { liveness.seen.heartbeats }

    /// Ends the attempt if it has been silent for longer than the server's heartbeats allow;
    /// true when it did. `expectingHeartbeats` covers a stream that never carried anything.
    @discardableResult
    func endIfSilent(expectingHeartbeats: Bool = false) -> Bool {
        let seen = liveness.seen
        guard seen.heartbeats || expectingHeartbeats, clock.now().timeIntervalSince(seen.last) >= StreamWatchdog.timeout else { return false }
        return leave()
    }

    /// Ends the attempt and the connections it was made on; false when none is running.
    @discardableResult
    func leave() -> Bool {
        APIClient.leaveConnections(of: generation)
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

/// When the stream last carried an event, written as it arrives rather than when its loop reads
/// it: that loop can be busy for longer than the timeout (the workspace list awaits the chat
/// replay of each finished turn) while healthy heartbeats wait in the relay.
nonisolated private final class Liveness: Sendable {
    private let state = Mutex((last: Date.distantPast, heartbeats: false, received: false, event: false))

    func begin(at date: Date) {
        state.withLock {
            $0.last = date
            $0.received = false
            $0.event = false
        }
    }

    /// `nil` marks bytes of an event that is not complete yet. Only a stream
    /// that has carried a heartbeat counts its silence (a server that sends none would otherwise
    /// be reconnected every `StreamWatchdog.timeout`).
    func record(_ ev: JSONValue?, at date: Date) {
        let beat = ev?["type"]?.string == "heartbeat"
        state.withLock {
            $0.last = date
            $0.received = true
            if ev != nil { $0.event = true }
            if beat { $0.heartbeats = true }
        }
    }

    var seen: (last: Date, heartbeats: Bool, received: Bool, event: Bool) { state.withLock { $0 } }
}
