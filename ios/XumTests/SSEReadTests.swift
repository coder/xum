import Foundation
import Testing
@testable import Xum

struct SSEReadTests {
    private func events(_ body: String) async throws -> [JSONValue] {
        let bytes = AsyncStream<UInt8> { c in
            for b in Array(body.utf8) { c.yield(b) }
            c.finish()
        }
        var out: [JSONValue] = []
        try await APIClient.readEvents(bytes) { out.append($0) }
        return out
    }

    @Test(arguments: ["\u{2028}", "\u{2029}", "\u{0085}"])
    func aLineSeparatorInsideAPayloadDoesNotStopLaterEvents(_ separator: String) async throws {
        let body = "event: message\ndata: {\"a\":\"x\(separator)y\"}\n\nevent: message\ndata: {\"b\":1}\n\n"
        let got = try await events(body)
        #expect(got == [["a": .string("x\(separator)y")], ["b": 1]])
    }

    @Test func eventsEndOnCRLFAndCR() async throws {
        let got = try await events("data: {\"a\":1}\r\n\r\ndata: {\"b\":2}\r\rdata: 3\n\n")
        #expect(got == [["a": 1], ["b": 2], 3])
    }

    @Test func aPayloadSplitOverDataLinesIsJoined() async throws {
        let got = try await events(": ping\ndata: {\"a\":\ndata: 1}\nid: 7\n\n")
        #expect(got == [["a": 1]])
    }

    /// The server's bytes for a `config.onConfigChanged` notification.
    @Test func aVoidStreamsMessagesArriveWithoutData() async throws {
        let got = try await events(": \n\nevent: message\n\nevent: message\n\nevent: done\n\n")
        #expect(got == [.null, .null])
    }

    @Test func aPayloadThatDoesNotParseCostsOnlyItsOwnEvent() async throws {
        let got = try await events("data: {\"a\":\n\ndata: {\"b\":1}\n\n")
        #expect(got == [["b": 1]])
    }
}
