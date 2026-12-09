import Foundation
@testable import Xum

/// Time that moves only when a test says so. `advance` wakes the sleepers it passes; `jump` does
/// not, like an app that iOS suspended while time went on.
@MainActor
final class ManualClock {
    private(set) var now = Date(timeIntervalSince1970: 1_000_000)
    private var sleepers: [(id: UUID, until: Date, wake: CheckedContinuation<Void, Never>)] = []

    var clock: StreamClock { StreamClock(now: { self.now }, sleep: { await self.sleep($0) }) }

    func advance(_ seconds: TimeInterval) {
        now += seconds
        let due = sleepers.filter { $0.until <= now }
        sleepers.removeAll { $0.until <= now }
        due.forEach { $0.wake.resume() }
    }

    func jump(_ seconds: TimeInterval) { now += seconds }

    private func sleep(_ d: Duration) async {
        let id = UUID()
        let until = now.addingTimeInterval(TimeInterval(d.components.seconds) + TimeInterval(d.components.attoseconds) / 1e18)
        await withTaskCancellationHandler {
            await withCheckedContinuation { c in
                if Task.isCancelled { c.resume() } else { sleepers.append((id, until, c)) }
            }
        } onCancel: {
            Task { @MainActor in self.wake(id) }
        }
    }

    private func wake(_ id: UUID) {
        guard let i = sleepers.firstIndex(where: { $0.id == id }) else { return }
        sleepers.remove(at: i).wake.resume()
    }
}
