import SwiftUI

/// The web's SmoothTextEngine, counting Swift Characters so frames never split a grapheme.
/// Only the leaf observes the presentation clock. ChatStore can still batch transcript updates.
@Observable
final class StreamingTextReveal {
    private(set) var visible: String
    private var target: String
    private var pending: Substring = ""
    private var backlog = 0
    private var budget = 0.0
    private var sampleStart: TimeInterval
    private var received = 0
    private var liveRate = 0.0
    private var link: CADisplayLink?
    private var lastFrame: TimeInterval = 0

    init(_ text: String, now: TimeInterval) {
        visible = text
        target = text
        sampleStart = now
    }

    func update(_ text: String, now: TimeInterval) {
        defer { target = text }
        // A single unfinished Markdown block can require parsing the entire part on each frame.
        // For large parts, show ChatStore's batches directly instead of multiplying that work.
        guard text.utf8.count <= 8 * 1024, text.utf8.starts(with: target.utf8),
              let start = String.Index(text.utf8.index(text.startIndex, offsetBy: visible.utf8.count), within: text) else {
            visible = text
            pending = ""
            backlog = 0
            budget = 0
            sampleStart = now
            received = 0
            liveRate = 0
            return
        }
        pending = text[start...]
        let count = pending.count
        // iOS has the actual growth of this part rather than the web's tokens/sec estimate.
        received += count - backlog
        let elapsed = now - sampleStart
        if elapsed >= 0.5 {
            liveRate = Double(received) / elapsed
            received = 0
            sampleStart = now
        }
        backlog = count
        let maxLag = 1024
        if backlog > maxLag {
            pending = pending.suffix(maxLag)
            visible = String(text[..<pending.startIndex])
            backlog = maxLag
            budget = 0
        }
    }

    var caughtUp: Bool { backlog == 0 }

    func advance(by seconds: TimeInterval) {
        guard seconds > 0, !caughtUp else { return }
        // Match STREAM_SMOOTHING's steady-state floor and soft catch-up ramps.
        let base = 72.0, ceiling = 420.0
        let pressure = base + (ceiling - base) * Double(backlog) / 180
        let catchup = max(base, liveRate) + Double(max(0, backlog - 60)) / 0.25
        budget += min(ceiling, max(pressure, catchup)) * seconds
        guard budget >= Double(min(2, backlog)) else { return }
        let count = min(Int(budget), 48, backlog)
        visible.append(contentsOf: pending.prefix(count))
        pending.removeFirst(count)
        backlog -= count
        budget = caughtUp ? 0 : budget - Double(count)
    }

    func display(_ text: String) {
        let now = CACurrentMediaTime()
        update(text, now: now)
        guard !caughtUp else { return stop() }
        guard link == nil else { return }
        lastFrame = now
        let link = CADisplayLink(target: self, selector: #selector(frame))
        link.preferredFramesPerSecond = 60
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func frame(_ link: CADisplayLink) {
        advance(by: link.targetTimestamp - lastFrame)
        lastFrame = link.targetTimestamp
        if caughtUp { stop() }
    }

    func stop() {
        link?.invalidate()
        link = nil
    }
}

struct StreamingText<Content: View>: View {
    let text: String
    /// Nil once the part is complete. A new replay can reuse the same message and part IDs.
    let liveReplayVersion: Int?
    @ViewBuilder let content: (String) -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @State private var reveal: StreamingTextReveal?

    var body: some View {
        let version = reduceMotion || phase != .active ? nil : liveReplayVersion
        // Keep the same Markdown view (and horizontal code scroll positions) when the stream ends.
        content(version == nil ? text : reveal?.visible ?? text)
            .onChange(of: version, initial: true) {
                // A remounted cell already has text. Only animate subsequent growth.
                reveal?.stop()
                reveal = version.map { _ in StreamingTextReveal(text, now: CACurrentMediaTime()) }
            }
            .onChange(of: text) { reveal?.display(text) }
            .onDisappear {
                reveal?.stop()
                reveal = nil
            }
    }
}
