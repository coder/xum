import AVFoundation
import Observation

enum SpeechModel: String, CaseIterable {
    case mini = "gpt-4o-mini-tts", tts = "tts-1"
    static let key = "xum.speechModel"
}

enum SpeechVoice: String, CaseIterable {
    case alloy, nova, echo
    static let key = "xum.speechVoice"
}

struct SpeechPhrases {
    enum FlushReason { case deadline, limit, boundary }

    static let limit = 400
    private(set) var pending = ""

    mutating func append(_ delta: String, emit: (String) -> Void) {
        // The server's limit counts JavaScript UTF-16 code units, not graphemes.
        for scalar in delta.unicodeScalars {
            // Only a period after a digit waits for the next scalar, possibly in another delta.
            if pending.unicodeScalars.last == ".", scalar.properties.numericType != .decimal {
                flush(emit: emit)
            }
            if pending.utf16.count + scalar.utf16.count > Self.limit {
                flush(.limit, emit: emit)
            }
            let possibleDecimal = scalar == "." && pending.unicodeScalars.last?.properties.numericType == .decimal
            pending.unicodeScalars.append(scalar)
            if possibleDecimal { continue }
            if ".!?。！？\n".unicodeScalars.contains(scalar) ||
                (pending.utf16.count >= 32 && ",;:，；：".unicodeScalars.contains(scalar)) {
                flush(emit: emit)
            }
        }
    }

    mutating func flush(_ reason: FlushReason = .boundary, emit: (String) -> Void) {
        let text = pending.trimmingCharacters(in: .whitespacesAndNewlines)
        let sentenceEnd = reason == .deadline && pending.last == "."
        if reason != .boundary, !sentenceEnd, pending.last?.isWhitespace == false {
            if let space = text.lastIndex(where: \.isWhitespace) {
                pending = String(text[text.index(after: space)...])
                emit(String(text[..<space]).trimmingCharacters(in: .whitespacesAndNewlines))
                return
            }
            if reason == .deadline { return }
        }
        pending = ""
        if !text.isEmpty { emit(text) }
    }
}

@Observable
final class VoiceAssistant {
    private(set) var listening = false
    private(set) var error: String?
    private let client: APIClient
    @ObservationIgnored private var phrases = SpeechPhrases()
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var queue: [String] = []
    @ObservationIgnored private var playback: SpeechPlayback?

    init(client: APIClient) {
        self.client = client
    }

    func listen() {
        error = nil
        listening = true
    }

    func mute() {
        interrupt()
        listening = false
        error = nil
    }

    func interrupt() {
        timer?.cancel()
        timer = nil
        worker?.cancel()
        worker = nil
        queue.removeAll()
        phrases = SpeechPhrases()
        playback?.stop()
        playback = nil
    }

    func append(_ text: String) {
        guard listening else { return }
        phrases.append(text, emit: enqueue)
        if listening { scheduleFlush() } else { interrupt() }
    }

    private func scheduleFlush() {
        // Start once per pending phrase. Resetting on every token can postpone speech indefinitely.
        guard !phrases.pending.isEmpty, timer == nil else { return }
        timer = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            self?.flush(.deadline)
        }
    }

    func flush(_ reason: SpeechPhrases.FlushReason = .boundary) {
        guard listening else { return }
        timer?.cancel()
        timer = nil
        phrases.flush(reason, emit: enqueue)
        if !listening { interrupt() }
    }

    private func enqueue(_ text: String) {
        guard listening else { return }
        // Leave the first ready phrase short. Combine later phrases when speech lags behind text.
        if queue.count > 1, let last = queue.last, last.utf16.count + 1 + text.utf16.count <= SpeechPhrases.limit {
            queue[queue.count - 1] = last + " " + text
        } else if queue.count < 32 {
            queue.append(text)
        } else {
            error = "Too much text to read aloud. Tap Listen to restart."
            listening = false
            return
        }
        guard worker == nil else { return }
        worker = Task {
            do {
                while !queue.isEmpty {
                    try Task.checkCancellation()
                    try await speak(queue.removeFirst())
                }
                try Task.checkCancellation()
                worker = nil
                playback?.finishIfIdle()
            } catch {
                guard !Task.isCancelled else { return }
                mute()
                self.error = "Speech stopped: \(error.localizedDescription) Tap Listen to retry."
            }
        }
    }

    private func speak(_ text: String) async throws {
        let defaults = UserDefaults.standard
        let model = SpeechModel(rawValue: defaults.string(forKey: SpeechModel.key) ?? "") ?? .mini
        let voice = SpeechVoice(rawValue: defaults.string(forKey: SpeechVoice.key) ?? "") ?? .alloy
        let body: JSONValue = ["text": .string(text), "model": .string(model.rawValue), "voice": .string(voice.rawValue)]
        var decoder = SpeechPCM()
        let events = client.subscribe(APIClient.speechProcedure, body, buffering: .bufferingOldest(1024))
        for try await event in events {
            try Task.checkCancellation()
            if event["type"]?.string == "error" {
                throw APIError.rejected(event["message"]?.string ?? "Check your OpenAI provider.")
            }
            guard event["type"]?.string == "audio", let encoded = event["audioBase64"]?.string,
                  let data = Data(base64Encoded: encoded) else { throw APIError.decoding }
            guard let buffer = try decoder.read(data) else { continue }
            if playback == nil { playback = SpeechPlayback() }
            try await playback?.schedule(buffer)
        }
        try decoder.finish()
    }
}

struct SpeechPCM {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    private var remainder: UInt8?
    private var received = false

    mutating func read(_ data: Data) throws -> AVAudioPCMBuffer? {
        var bytes = Data()
        if let remainder { bytes.append(remainder) }
        bytes.append(data)
        remainder = bytes.count.isMultiple(of: 2) ? nil : bytes.last
        let count = bytes.count / 2
        guard count > 0 else { return nil }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.floatChannelData?[0] else { throw APIError.decoding }
        buffer.frameLength = buffer.frameCapacity
        bytes.withUnsafeBytes { raw in
            for i in 0..<count {
                let sample = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                samples[i] = Float(Int16(littleEndian: sample)) / 32768
            }
        }
        received = true
        return buffer
    }

    func finish() throws {
        guard received, remainder == nil else { throw APIError.rejected("Incomplete speech audio.") }
    }
}

private final class SpeechPlayback {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var frames = 0
    private var buffers = 0
    private var capacity: CheckedContinuation<Void, Never>?
    private var finishing = false

    init() {
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: SpeechPCM.format)
    }

    func schedule(_ buffer: AVAudioPCMBuffer) async throws {
        // Buffer ahead of the speaker, not the entire response. The next phrase can start
        // downloading while prior buffers are still playing on this same node.
        while frames >= 96_000 || buffers >= 128 {
            await withCheckedContinuation { capacity = $0 }
            try Task.checkCancellation()
        }
        finishing = false
        if !engine.isRunning {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio)
            try session.setActive(true)
            try engine.start()
            player.play()
        }
        let count = Int(buffer.frameLength)
        frames += count
        buffers += 1
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            Task { @MainActor in self?.played(count) }
        }
    }

    private func played(_ count: Int) {
        frames -= count
        buffers -= 1
        capacity?.resume()
        capacity = nil
        if finishing { finishIfIdle() }
    }

    func finishIfIdle() {
        finishing = true
        if buffers == 0 { stop() }
    }

    func stop() {
        finishing = false
        capacity?.resume()
        capacity = nil
        player.stop()
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
