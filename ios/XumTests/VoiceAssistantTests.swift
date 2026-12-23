import AVFoundation
import Testing
@testable import Xum

@MainActor
struct VoiceAssistantTests {
    @Test func phrasesStartEarlyAndRespectTheWireLimitWithoutSplittingSurrogatePairs() {
        var phrases = SpeechPhrases()
        var sent: [String] = []
        phrases.append("  Ready! Star") { sent.append($0) }
        #expect(sent == ["Ready!"])
        phrases.flush(.deadline) { sent.append($0) }
        #expect(sent == ["Ready!"])
        phrases.append("ting work now") { sent.append($0) }
        phrases.flush(.deadline) { sent.append($0) }
        #expect(sent.last == "Starting work")
        let longWord = String(repeating: "🙂", count: 408)
        phrases.append(" " + longWord) { sent.append($0) }
        phrases.flush { sent.append($0) }
        #expect(sent[2...].joined() == "now" + longWord)
        #expect(sent.allSatisfy { !$0.isEmpty && $0.utf16.count <= 400 })
    }

    @Test func decimalsStayTogetherWithinAndAcrossDeltasUntilANumberEndsTheSentence() {
        var phrases = SpeechPhrases()
        var sent: [String] = []
        phrases.append("Coverage 93.75%. Was 81.") { sent.append($0) }
        #expect(sent == ["Coverage 93.75%."])
        phrases.append("5%. Passed 42. Failed 3.") { sent.append($0) }
        #expect(sent == ["Coverage 93.75%.", "Was 81.5%.", "Passed 42."])
        phrases.flush(.deadline) { sent.append($0) }
        #expect(sent.last == "Failed 3.")
    }

    @Test func splitLittleEndianSamplesArePlayableBeforeTheResponseEnds() throws {
        var pcm = SpeechPCM()
        #expect(try pcm.read(Data([0x00])) == nil)
        let initial = try pcm.read(Data([0x80, 0xff, 0x7f, 0x01]))
        let first = try #require(initial)
        #expect(first.format.sampleRate == 24_000 && first.format.channelCount == 1)
        try #require(first.frameLength == 2)
        #expect(first.floatChannelData?[0][0] == -1)
        #expect(first.floatChannelData?[0][1] == Float(32767) / 32768)
        #expect(throws: APIError.self) { try pcm.finish() }
        let trailing = try pcm.read(Data([0x00]))
        let last = try #require(trailing)
        #expect(last.floatChannelData?[0][0] == Float(1) / 32768)
        try pcm.finish()
    }

    private let streams = ChatStreams()
    private var requests: [String] {
        streams.requests.compactMap { $0.httpBody.flatMap(JSONValue.parse)?["text"]?.string }
    }

    private func chat() -> ChatStore {
        ChatStore(workspaceId: "w", client: APIClient(baseURL: URL(string: "https://example.invalid")!, credential: nil, transport: streams.transport))
    }

    @Test func onlyFreshVisibleProseIsSentAndAnAbortCancelsSpeechButNotListening() async {
        let store = chat()
        defer { store.stop() }
        store.receive(["type": "caught-up"])
        store.receive(["type": "stream-start", "messageId": "a"])
        store.receive(["type": "stream-delta", "messageId": "a", "delta": "Before tap."])
        store.toggleListening()
        store.receive(["type": "stream-start", "messageId": "hidden", "agentId": "compact"])
        store.receive(["type": "stream-delta", "messageId": "hidden", "delta": "Compaction."])
        store.receive(["type": "stream-start", "messageId": "b"])
        store.receive(["type": "stream-delta", "messageId": "b", "delta": "Replayed.", "replay": true])
        store.receive(["type": "stream-delta", "messageId": "b", "delta": "Other.", "workspaceId": "other"])
        store.receive(["type": "reasoning-delta", "messageId": "b", "delta": "Private."])
        store.receive(["type": "message", "id": "notice", "role": "user", "metadata": ["synthetic": true, "uiVisible": true],
                       "parts": [["type": "text", "text": "Background job finished"]]])
        store.receive(["type": "stream-delta", "messageId": "b", "delta": "Checking"])
        store.receive(["type": "tool-call-start", "messageId": "b", "toolCallId": "t", "args": ["input": "Sensitive"]])
        await eventually { streams.opened > 0 }
        #expect(requests == ["Checking"])
        #expect(streams.requests.first?.url?.path == "/api/voice/speak")
        store.receive(["type": "tool-call-end", "messageId": "b", "toolCallId": "t", "result": "Secret"])
        store.receive(["type": "stream-delta", "messageId": "b", "delta": "Queued."])
        store.receive(["type": "stream-abort", "messageId": "b"])
        await eventually { streams.closed == 1 }
        #expect(streams.closed == 1)
        store.receive(["type": "stream-start", "messageId": "c"])
        store.receive(["type": "stream-delta", "messageId": "c", "delta": "Follow up"])
        store.receive(["type": "stream-end", "messageId": "c", "parts": [["type": "text", "text": "Final snapshot"]]])
        await eventually { streams.opened > 1 }
        #expect(requests == ["Checking", "Follow up"])
    }

    @Test(arguments: [
        ["type": "message", "id": "u", "role": "user", "parts": [["type": "text", "text": "Next"]]],
        ["type": "stream-rewind", "messageId": "a", "fromTimestamp": 10, "timestamp": 20],
        ["type": "stream-lifecycle", "phase": "interrupted"],
        ["type": "stream-lifecycle", "phase": "failed"],
        ["type": "stream-error", "messageId": "a", "error": "Lost connection"],
        nil,
    ] as [JSONValue?])
    func staleRepliesReleaseTheSpeechRequestWithoutMuting(_ event: JSONValue?) async throws {
        let store = chat()
        defer { store.stop() }
        store.receive(["type": "caught-up"])
        store.toggleListening()
        store.receive(["type": "stream-start", "messageId": "a"])
        store.receive(["type": "stream-delta", "messageId": "a", "delta": "Working.", "timestamp": 12])
        await eventually { streams.opened == 1 }
        try #require(streams.opened == 1)
        if let event { store.receive(event) } else { store.beginReplay() }
        await eventually { streams.closed == 1 }
        #expect(streams.closed == 1)
        #expect(store.voice.listening)
    }

    @Test func unpunctuatedLiveSpeechSurvivesReplayAndCanRestartAfterAProviderError() async {
        let store = chat()
        defer { store.stop() }
        store.toggleListening()
        store.beginReplay()
        store.receive(["type": "stream-start", "messageId": "a"])
        store.receive(["type": "stream-delta", "messageId": "a", "delta": "History."])
        store.receive(["type": "caught-up"])
        store.receive(["type": "stream-delta", "messageId": "a", "delta": "Working now "])
        await eventually { streams.opened > 0 }
        #expect(requests == ["Working now"])
        streams.send(["type": "error", "message": "No OpenAI provider"])
        await eventually { store.voice.error != nil }
        #expect(store.voice.error?.contains("No OpenAI provider") == true)
        #expect(!store.voice.listening)
        store.toggleListening()
        store.receive(["type": "stream-delta", "messageId": "a", "delta": "Recovered."])
        await eventually { streams.opened > 1 }
        #expect(requests == ["Working now", "Recovered."])
        store.toggleListening()
        await eventually { streams.closed == 2 }
        #expect(streams.closed == 2)
    }
}
